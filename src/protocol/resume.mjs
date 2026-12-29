// Best-effort continuation of interrupted anonymous Chat-to-Chat text
// streams. When a segment ends without a terminal event, a new request is
// sent containing the delivered partial answer plus a continuation
// instruction; downstream response IDs stay stable, a small exact text
// overlap is trimmed, and usage is summed across segments. Tool calls,
// upstream error events, multi-choice and non-text streams are never resumed.
import { asArray, asObject, asString } from '../util.mjs';
import { CHAT, emptyUsage } from './bridge.mjs';
import { StreamParser, StreamEncoder, forwardStream, ERR_SSE_EOF, isClientCanceled, nextFrameBoundary } from './stream.mjs';
import { openAIUsage } from './response.mjs';

const MAX_PARTIAL_BYTES = 512 << 10;
const MAX_OVERLAP_RUNES = 200;
const MIN_OVERLAP_RUNES = 4;

export const CONTINUATION_INSTRUCTION = 'Continue exactly where you stopped. Do not repeat anything already written.';
export const REASONING_CONTINUATION_INSTRUCTION = 'The previous response was interrupted after the following reasoning. Continue the task without repeating this reasoning and provide the final answer:\n\n';

// buildContinuationBody appends the delivered partial answer and the
// continuation instruction to the original shaped Chat body.
export function buildContinuationBody(originalBody, partial, reasoning) {
  if (!partial && !reasoning) throw new Error('stream continuation requires delivered output');
  if (partial.length > MAX_PARTIAL_BYTES || reasoning.length > MAX_PARTIAL_BYTES) throw new Error('stream continuation output exceeds its limit');
  let payload;
  try {
    payload = JSON.parse(originalBody);
  } catch {
    throw new Error('stream continuation base is not a Chat request');
  }
  if (payload.n !== undefined && payload.n !== 1) throw new Error('stream continuation requires a single Chat choice');
  if (payload.input !== undefined) throw new Error('stream continuation cannot replay a non-Chat request');
  if (!Array.isArray(payload.messages) || !payload.messages.length) throw new Error('stream continuation base has no Chat messages');
  const messages = [...payload.messages];
  if (partial) {
    messages.push({ role: 'assistant', content: partial });
    messages.push({ role: 'user', content: CONTINUATION_INSTRUCTION });
  } else {
    messages.push({ role: 'user', content: REASONING_CONTINUATION_INSTRUCTION + reasoning });
  }
  return JSON.stringify({ ...payload, messages, stream: true });
}

export function textTail(text) {
  const runes = [...text];
  return runes.slice(-MAX_OVERLAP_RUNES).join('');
}

// overlapRunes finds the longest exact overlap (>= 4 runes) between the new
// segment's prefix and the previous segment's tail.
export function overlapRunes(text, tail) {
  const prefix = [...text];
  const suffix = [...tail];
  for (let length = Math.min(prefix.length, suffix.length, MAX_OVERLAP_RUNES); length >= MIN_OVERLAP_RUNES; length--) {
    if (prefix.slice(0, length).join('') === suffix.slice(suffix.length - length).join('')) return length;
  }
  return 0;
}

function addUsage(previous, segment) {
  const out = emptyUsage();
  for (const key of Object.keys(out)) out[key] = (previous[key] ?? 0) + (segment[key] ?? 0);
  return out;
}

// forwardStreamResumable relays a Chat SSE stream, continuing interrupted
// text-only segments through resumeSegment(partial, reasoning) which must
// return a fresh Response (or throw). Returns { usage, reported, error }.
export async function forwardStreamResumable(stream, model, sink, signal, resumeSegment, maxResumes) {
  if (!resumeSegment || maxResumes <= 0) {
    return forwardStream(stream, CHAT, sink, signal);
  }
  const state = {
    model,
    responseId: '',
    created: undefined,
    committed: false,
    text: '',
    reasoning: '',
    toolSeen: false,
    partialTooLarge: false,
    segmentDelivered: false,
    resumable: true,
  };
  let total = emptyUsage();
  let reported = false;
  let current = stream;
  const decoder = new TextDecoder();
  const write = (frame) => {
    sink(frame);
    state.committed = true;
  };

  for (let resumes = 0; ; resumes++) {
    const resumed = resumes > 0;
    const parser = new StreamParser(CHAT);
    let segmentUsage = emptyUsage();
    let segmentReported = false;
    let normal = false;
    let upstreamError = null;
    let parseError = null;
    state.segmentDelivered = false;
    state.resumable = true;
    const overlapTail = textTail(state.text);
    let trimPending = resumed && state.text.length > 0;
    let pending = [];
    let pendingText = '';

    const record = (delta) => {
      const text = asString(delta?.content);
      let reasoning = asString(delta?.reasoning_content) || asString(delta?.reasoning);
      if (text || reasoning) state.segmentDelivered = true;
      if (state.text.length + text.length > MAX_PARTIAL_BYTES || state.reasoning.length + reasoning.length > MAX_PARTIAL_BYTES) {
        state.partialTooLarge = true;
        return;
      }
      state.text += text;
      state.reasoning += reasoning;
    };

    const deliver = (payload) => {
      write(`data: ${JSON.stringify(payload)}\n\n`);
      const choices = asArray(payload.choices);
      if (choices.length === 1) record(asObject(choices[0].delta));
    };

    const flushPending = () => {
      trimPending = false;
      let overlap = overlapRunes(pendingText, overlapTail);
      for (const payload of pending) {
        const choices = asArray(payload.choices);
        if (choices.length === 1 && overlap > 0) {
          const delta = asObject(choices[0].delta);
          if (typeof delta.content === 'string') {
            let runes = [...delta.content];
            const cut = Math.min(overlap, runes.length);
            runes = runes.slice(cut);
            overlap -= cut;
            delta.content = runes.join('');
          }
        }
        deliver(payload);
      }
      pending = [];
      pendingText = '';
    };

    const handleFrame = (frame) => {
      const lines = frame.split('\n');
      let eventName = '';
      const dataLines = [];
      for (let line of lines) {
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      const data = dataLines.join('\n');
      if (!data) {
        write(frame);
        return;
      }
      if (data === '[DONE]') {
        if (trimPending) flushPending();
        normal = true;
        write(frame);
        return;
      }
      let events;
      try {
        events = parser.parse(eventName, data);
      } catch (error) {
        parseError = error;
        return;
      }
      for (const event of events) {
        if (event.kind === 'error') upstreamError = event;
        if (event.usage) {
          segmentReported = true;
          // Merge like the parser observer: non-zero replaces, total max.
          for (const key of ['input', 'output', 'cached', 'cacheCreation', 'reasoning']) {
            if (event.usage[key]) segmentUsage[key] = event.usage[key];
          }
          if (event.usage.total) segmentUsage.total = Math.max(segmentUsage.total, event.usage.total);
          segmentUsage.total = Math.max(segmentUsage.total, segmentUsage.input + segmentUsage.output);
        }
      }
      if (upstreamError) return;
      let payload;
      try {
        payload = JSON.parse(data);
      } catch (error) {
        parseError = error;
        return;
      }
      if (eventName && eventName !== 'message') state.resumable = false;
      const choices = asArray(payload.choices);
      const object = asString(payload.object);
      if (choices.length > 1 || (choices.length === 0 && !Object.keys(asObject(payload.usage)).length) || asString(payload.type) || (object && object !== 'chat.completion.chunk')) {
        state.resumable = false;
      }
      let delta = {};
      let finished = false;
      if (choices.length === 1) {
        const choice = asObject(choices[0]);
        if (choice.index !== undefined && choice.index !== 0) state.resumable = false;
        delta = asObject(choice.delta);
        finished = asString(choice.finish_reason) !== '';
        if (finished) state.resumable = false;
        for (const [key, value] of Object.entries(delta)) {
          if (['role', 'content', 'reasoning', 'reasoning_content', 'reasoning_signature', 'signature'].includes(key)) {
            if (value !== null && typeof value !== 'string') state.resumable = false;
          } else if (key === 'tool_calls') {
            if (value !== null && !Array.isArray(value)) state.resumable = false;
            if (asArray(value).length) state.toolSeen = true;
          } else if (key === 'function_call') {
            if (value !== null && typeof value !== 'object') state.resumable = false;
            if (Object.keys(asObject(value)).length) state.toolSeen = true;
          } else {
            state.resumable = false;
          }
        }
      }
      if (!resumed) {
        if (!state.responseId) state.responseId = asString(payload.id);
        if (asString(payload.model)) state.model = asString(payload.model);
        if (state.created === undefined) state.created = payload.created;
        write(frame);
        record(delta);
        return;
      }
      if (state.responseId) payload.id = state.responseId;
      if (state.model) payload.model = state.model;
      if (state.created !== undefined) payload.created = state.created;
      for (const key of ['role', 'reasoning', 'reasoning_content', 'reasoning_signature', 'signature']) delete delta[key];
      if (Object.keys(asObject(payload.usage)).length) {
        payload.usage = openAIUsage(addUsage(total, segmentUsage));
      }
      if (choices.length === 1 && !finished && !Object.keys(delta).length && !Object.keys(asObject(payload.usage)).length) return;
      if (!trimPending) {
        deliver(payload);
        return;
      }
      pending.push(payload);
      pendingText += asString(delta.content);
      if ([...pendingText].length >= MAX_OVERLAP_RUNES || [...pendingText].length >= [...overlapTail].length || pending.length >= 64 || state.toolSeen || finished) {
        flushPending();
      }
    };

    let readError = null;
    let buffer = '';
    try {
      for await (const chunk of current) {
        if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
        buffer += decoder.decode(chunk, { stream: true });
        let boundary;
        while ((boundary = nextFrameBoundary(buffer)) >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary);
          handleFrame(frame);
          if (normal || upstreamError || parseError) break;
        }
        if (normal || upstreamError || parseError) break;
      }
    } catch (error) {
      readError = error;
    }
    if (!normal && !upstreamError && !parseError && !readError && trimPending) flushPending();
    total = addUsage(total, segmentUsage);
    reported = reported || segmentReported;

    if (normal) return { usage: total, reported, error: null };
    if (isClientCanceled(signal, readError)) return { usage: total, reported, error: readError ?? new DOMException('aborted', 'AbortError'), canceled: true };

    let reason = 'resume_limit';
    if (parseError) reason = 'invalid_stream';
    else if (upstreamError) reason = 'upstream_error';
    else if (!state.resumable) reason = 'unsupported_stream';
    else if (state.toolSeen) reason = 'tool_seen';
    else if (state.partialTooLarge) reason = 'partial_too_large';
    else if (!state.segmentDelivered) reason = 'no_new_output';
    else if (resumes < maxResumes) {
      let next = null;
      try {
        next = await resumeSegment(state.text, state.reasoning);
      } catch {
        reason = 'resume_failed';
      }
      if (next) {
        current = next;
        continue;
      }
      if (reason !== 'resume_failed') reason = 'resume_failed';
    }
    // Not resumed: report the failure like ForwardStream does.
    if (!state.committed) {
      return { usage: total, reported, error: readError ?? ERR_SSE_EOF, committed: false, reason };
    }
    const encoder = new StreamEncoder(CHAT, state.model, sink);
    try {
      encoder.emit({ kind: 'error', error: 'upstream SSE stream ended before a terminal event', errorType: 'upstream_error' });
    } catch {
      // delivered in-band
    }
    return { usage: total, reported, error: readError ?? ERR_SSE_EOF, committed: true, reason };
  }
}
