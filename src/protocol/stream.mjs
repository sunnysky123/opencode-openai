// Streaming conversion: parse one protocol's SSE events into bridge stream
// events, encode bridge events for another protocol, collapse a complete
// stream into a single JSON response, and relay same-protocol frames.
import { asArray, asObject, asString, firstString, numberAt, stringAt } from '../util.mjs';
import { ANTHROPIC, CHAT, REDACTED_THINKING_PLACEHOLDER, RESPONSES, StreamFailure, asPrefix, block, emptyUsage, isToolStop, mergeUsage } from './bridge.mjs';
import { decodeAnthropicBlocks, decodeChatReasoning, decodeResponsesReasoning } from './content.mjs';
import { anthropicStop, anthropicUsage, canonicalResponsesIncomplete, chatStop, decodeAnthropicUsage, decodeOpenAIUsage, encodeBridgeResponse, openAIUsage } from './response.mjs';
import { randomId } from '../identity.mjs';

export const MAX_SSE_FRAME_BYTES = 16 << 20;
export const ERR_STREAM_UPSTREAM_FAILURE = new Error('upstream stream failure delivered');
export const ERR_STREAM_NORMAL = new Error('upstream stream terminated normally');
export const ERR_SSE_EOF = new Error('unexpected end of SSE stream');
ERR_STREAM_UPSTREAM_FAILURE.streamMarker = 'upstream_failure';
ERR_STREAM_NORMAL.streamMarker = 'normal';
ERR_SSE_EOF.streamMarker = 'eof';

export function isClientCanceled(signal, error) {
  return error?.name === 'AbortError' || signal?.aborted === true;
}

// readSSE splits a byte stream into SSE records and calls handler per record
// with (eventName, data). A handler may throw ERR_STREAM_NORMAL to stop.
export async function readSSE(stream, handler) {
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName = '';
  let dataLines = [];
  let frameBytes = 0;
  const flush = async () => {
    if (!dataLines.length) {
      eventName = '';
      return;
    }
    const data = dataLines.join('\n');
    dataLines = [];
    const name = eventName;
    eventName = '';
    await handler(name, data);
  };
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const rawLine = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      frameBytes += line.length + 1;
      if (frameBytes > MAX_SSE_FRAME_BYTES) throw new Error('upstream SSE event exceeds 16 MiB');
      if (line === '') {
        await flush();
        frameBytes = 0;
        continue;
      }
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
        continue;
      }
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
  }
  if (buffer.length) {
    const line = buffer.replace(/\r$/, '');
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  // An unterminated final record is not a complete SSE event.
  if (dataLines.length) return;
  await flush();
}

export class StreamParser {
  constructor(protocol) {
    this.protocol = protocol;
    this.started = false;
    this.tools = new Map();
    this.toolIds = new Map();
    this.toolNames = new Map();
    this.toolOrder = [];
    this.responseArgs = new Set();
    this.responseReasoning = new Set();
  }

  parse(eventName, data) {
    if (data === '[DONE]') {
      if (this.protocol !== CHAT) throw new Error(`unexpected [DONE] terminator for ${this.protocol} stream`);
      return [{ kind: 'done' }];
    }
    let value;
    try {
      value = JSON.parse(data);
    } catch (error) {
      throw new Error(`invalid upstream SSE JSON: ${error.message}`);
    }
    switch (this.protocol) {
      case CHAT:
        return this.parseChat(eventName, value);
      case ANTHROPIC:
        return this.parseAnthropic(eventName, value);
      case RESPONSES:
        return this.parseResponses(eventName, value);
      default:
        throw new Error(`unsupported stream protocol "${this.protocol}"`);
    }
  }

  rememberTool(key, id, name) {
    if (!this.tools.has(key)) {
      this.tools.set(key, false);
      this.toolOrder.push(key);
    }
    if (id) this.toolIds.set(key, id);
    if (name) this.toolNames.set(key, name);
  }

  startToolEvents() {
    const events = [];
    for (const key of this.toolOrder) {
      if (!this.tools.get(key) && this.toolNames.get(key)) {
        this.tools.set(key, true);
        events.push({ kind: 'tool_start', toolKey: key, toolId: this.toolIds.get(key) ?? '', toolName: this.toolNames.get(key) });
      }
    }
    return events;
  }

  parseChat(eventName, value) {
    const events = [];
    if (eventName === 'error' || value.error) {
      return [{ kind: 'error', error: streamErrorMessage(value, 'upstream Chat stream error'), errorType: streamErrorType(value) }];
    }
    if (!this.started && asString(value.id)) {
      this.started = true;
      events.push({ kind: 'start', responseId: asString(value.id), model: asString(value.model) });
    }
    if (Object.keys(asObject(value.usage)).length) events.push({ kind: 'usage', usage: decodeOpenAIUsage(asObject(value.usage)) });
    for (const raw of asArray(value.choices)) {
      const choice = asObject(raw);
      const delta = asObject(choice.delta);
      let reasoning = asString(delta.reasoning_content) || asString(delta.reasoning);
      if (reasoning) events.push({ kind: 'reasoning', text: reasoning });
      const text = asString(delta.content);
      if (text) events.push({ kind: 'text', text });
      for (const rawCall of asArray(delta.tool_calls)) {
        const call = asObject(rawCall);
        const key = String(call.index ?? asString(call.id));
        const fn = asObject(call.function);
        const id = asString(call.id);
        if (!this.tools.has(key)) {
          this.tools.set(key, false);
          this.toolOrder.push(key);
        }
        if (id) this.toolIds.set(key, id);
        const name = asString(fn.name);
        if (name) this.toolNames.set(key, mergeToolName(this.toolNames.get(key) ?? '', name));
        const args = asString(fn.arguments);
        if (args) {
          if (!this.tools.get(key) && this.toolNames.get(key)) {
            this.tools.set(key, true);
            events.push({ kind: 'tool_start', toolKey: key, toolId: this.toolIds.get(key) ?? '', toolName: this.toolNames.get(key) });
          }
          events.push({ kind: 'tool_delta', toolKey: key, toolId: this.toolIds.get(key) ?? '', toolName: this.toolNames.get(key), text: args });
        }
      }
      const stop = asString(choice.finish_reason);
      if (stop) {
        if (isStreamErrorFinish(stop)) {
          events.push({ kind: 'error', error: firstString(stringAt(choice, 'error', 'message'), 'upstream Chat stream failed'), errorType: 'upstream_error' });
          continue;
        }
        events.push(...this.startToolEvents());
        events.push({ kind: 'finish', stop });
      }
    }
    return events;
  }

  parseAnthropic(eventName, value) {
    const type = asString(value.type) || eventName;
    switch (type) {
      case 'message_start': {
        const message = asObject(value.message);
        const events = [{ kind: 'start', responseId: asString(message.id), model: asString(message.model) }];
        if (Object.keys(asObject(message.usage)).length) events.push({ kind: 'usage', usage: decodeAnthropicUsage(asObject(message.usage)) });
        return events;
      }
      case 'content_block_start': {
        const content = asObject(value.content_block);
        const key = String(value.index);
        switch (asString(content.type)) {
          case 'thinking': {
            const events = [];
            if (asString(content.thinking)) events.push({ kind: 'reasoning', text: asString(content.thinking) });
            if (asString(content.signature)) events.push({ kind: 'reasoning_signature', signature: asString(content.signature) });
            return events;
          }
          case 'redacted_thinking':
            return [{ kind: 'reasoning', encrypted: asString(content.data) }];
          case 'tool_use':
            this.tools.set(key, true);
            return [{ kind: 'tool_start', toolKey: key, toolId: asString(content.id), toolName: asString(content.name) }];
          case 'text':
            return asString(content.text) ? [{ kind: 'text', text: asString(content.text) }] : [];
          default:
            return [];
        }
      }
      case 'content_block_delta': {
        const delta = asObject(value.delta);
        const key = String(value.index);
        switch (asString(delta.type)) {
          case 'thinking_delta':
            return [{ kind: 'reasoning', text: asString(delta.thinking) }];
          case 'signature_delta':
            return [{ kind: 'reasoning_signature', signature: asString(delta.signature) }];
          case 'text_delta':
            return [{ kind: 'text', text: asString(delta.text) }];
          case 'input_json_delta':
            return [{ kind: 'tool_delta', toolKey: key, text: asString(delta.partial_json) }];
          default:
            return [];
        }
      }
      case 'message_delta': {
        const events = [];
        if (Object.keys(asObject(value.usage)).length) events.push({ kind: 'usage', usage: decodeAnthropicUsage(asObject(value.usage)) });
        const stop = stringAt(value, 'delta', 'stop_reason');
        if (stop) {
          if (isStreamErrorFinish(stop)) {
            events.push({ kind: 'error', error: 'upstream Anthropic stream failed', errorType: 'upstream_error' });
            return events;
          }
          events.push({ kind: 'finish', stop });
        }
        return events;
      }
      case 'message_stop':
        return [{ kind: 'done' }];
      case 'error':
        return [{ kind: 'error', error: firstString(stringAt(value, 'error', 'message'), 'upstream Anthropic stream error'), errorType: firstString(stringAt(value, 'error', 'type'), 'upstream_error') }];
      default:
        return [];
    }
  }

  parseResponses(eventName, value) {
    const type = asString(value.type) || eventName;
    switch (type) {
      case 'error':
        return [{ kind: 'error', error: streamErrorMessage(value, 'upstream Responses stream error'), errorType: streamErrorType(value) }];
      case 'response.created': {
        const response = asObject(value.response);
        return [{ kind: 'start', responseId: asString(response.id), model: asString(response.model) }];
      }
      case 'response.output_text.delta':
        return [{ kind: 'text', text: asString(value.delta) }];
      case 'response.reasoning_summary_text.delta': {
        const key = responseToolKey(value, null);
        this.responseReasoning.add(key);
        return [{ kind: 'reasoning', text: asString(value.delta) }];
      }
      case 'response.output_item.added': {
        const item = asObject(value.item);
        if (asString(item.type) !== 'function_call') return [];
        const key = responseToolKey(value, item);
        this.rememberTool(key, asString(item.call_id), asString(item.name));
        if (this.toolNames.get(key)) {
          this.tools.set(key, true);
          return [{ kind: 'tool_start', toolKey: key, toolId: this.toolIds.get(key) ?? '', toolName: this.toolNames.get(key) }];
        }
        return [];
      }
      case 'response.function_call_arguments.delta': {
        const key = responseToolKey(value, null);
        this.responseArgs.add(key);
        return [{ kind: 'tool_delta', toolKey: key, toolId: this.toolIds.get(key) ?? '', toolName: this.toolNames.get(key), text: asString(value.delta) }];
      }
      case 'response.function_call_arguments.done': {
        const key = responseToolKey(value, null);
        if (this.responseArgs.has(key)) return [];
        this.responseArgs.add(key);
        return [{ kind: 'tool_delta', toolKey: key, toolId: this.toolIds.get(key) ?? '', toolName: this.toolNames.get(key), text: asString(value.arguments) }];
      }
      case 'response.output_item.done': {
        const item = asObject(value.item);
        const itemType = asString(item.type);
        if (itemType === 'reasoning') {
          const key = responseToolKey(value, item);
          if (this.responseReasoning.has(key)) return [];
          const blocks = decodeResponsesReasoning(item);
          return blocks.length ? [{ kind: 'reasoning', text: blocks[0].text, encrypted: blocks[0].encrypted }] : [];
        }
        if (itemType === 'function_call') {
          const key = responseToolKey(value, item);
          this.rememberTool(key, asString(item.call_id), asString(item.name));
          const events = [];
          if (!this.tools.get(key)) {
            this.tools.set(key, true);
            events.push({ kind: 'tool_start', toolKey: key, toolId: this.toolIds.get(key) ?? '', toolName: this.toolNames.get(key) });
          }
          if (!this.responseArgs.has(key) && asString(item.arguments)) events.push({ kind: 'tool_delta', toolKey: key, text: asString(item.arguments) });
          return events;
        }
        return [];
      }
      case 'response.completed':
      case 'response.incomplete':
      case 'response.failed':
      case 'response.done': {
        const response = asObject(value.response);
        const usageMap = asObject(response.usage);
        if (type === 'response.failed' || asString(response.status) === 'failed') {
          const events = [{ kind: 'error', error: firstString(stringAt(response, 'error', 'message'), stringAt(value, 'error', 'message'), 'upstream Responses request failed'), errorType: firstString(stringAt(response, 'error', 'code'), 'upstream_error') }];
          if (Object.keys(usageMap).length) events.unshift({ kind: 'usage', usage: decodeOpenAIUsage(usageMap) });
          return events;
        }
        const stop = type === 'response.incomplete' ? canonicalResponsesIncomplete(stringAt(response, 'incomplete_details', 'reason')) : this.responsesCompletedStop(response);
        const events = [];
        if (Object.keys(usageMap).length) events.push({ kind: 'usage', usage: decodeOpenAIUsage(usageMap) });
        events.push({ kind: 'finish', stop }, { kind: 'done' });
        return events;
      }
      default:
        return [];
    }
  }

  responsesCompletedStop(response) {
    if (asArray(response.output).some((raw) => asString(asObject(raw).type) === 'function_call')) return 'tool_calls';
    return this.toolOrder.length ? 'tool_calls' : 'stop';
  }
}

function mergeToolName(current, fragment) {
  if (!current || fragment === current) return fragment;
  if (fragment.startsWith(current)) return fragment;
  return current + fragment;
}

function responseToolKey(event, item) {
  if (item && asString(item.id)) return asString(item.id);
  if (asString(event.item_id)) return asString(event.item_id);
  return String(event.output_index);
}

export function streamErrorMessage(value, fallback) {
  return firstString(stringAt(value, 'error', 'message'), asString(value.message), typeof value.error === 'string' ? value.error : '', fallback);
}

export function streamErrorType(value) {
  return firstString(stringAt(value, 'error', 'type'), stringAt(value, 'error', 'code'), 'upstream_error');
}

export function isStreamErrorFinish(stop) {
  const lower = (stop ?? '').trim().toLowerCase();
  return lower === 'error' || lower === 'network_error' || lower === 'server_error';
}

// StreamEncoder turns bridge stream events into one protocol's SSE frames
// written through a sink function: (frame: string) => void.
export class StreamEncoder {
  constructor(target, model, sink) {
    this.target = target;
    this.model = model ?? '';
    this.sink = sink;
    this.id = '';
    this.created = Math.floor(Date.now() / 1000);
    this.started = false;
    this.done = false;
    this.stop = '';
    this.usage = emptyUsage();
    this.usageReported = false;
    this.reasoningEncrypted = '';
    this.text = '';
    this.reasoning = '';
    this.reasoningSignature = '';
    this.tools = new Map();
    this.order = [];
    this.sequence = 0;
    this.nextOutput = 0;
    this.textOpen = false;
    this.reasoningOpen = false;
    this.reasoningClosed = false;
    this.reasoningItemId = '';
    this.reasoningOutput = 0;
    this.reasoningIndex = 0;
    this.textIndex = 0;
    this.nextAnthropic = 0;
    this.textItemId = '';
    this.textOutput = 0;
  }

  rawSSE(eventName, data) {
    const frame = `${eventName ? `event: ${eventName}\n` : ''}data: ${data}\n\n`;
    this.sink(frame);
  }

  sse(eventName, value) {
    this.rawSSE(eventName, JSON.stringify(value));
  }

  nextSequence() {
    return this.sequence++;
  }

  tool(key) {
    if (!key) key = `tool-${this.order.length}`;
    let tool = this.tools.get(key);
    if (tool) return tool;
    tool = { key, id: randomId('call', 12), itemId: randomId('fc', 12), name: '', arguments: '', index: this.order.length, anthropicIndex: 0, started: false, emitted: 0 };
    this.tools.set(key, tool);
    this.order.push(key);
    return tool;
  }

  anyToolStarted() {
    return [...this.tools.values()].some((tool) => tool.started);
  }

  start() {
    if (this.started) return;
    this.started = true;
    if (!this.id) this.id = randomId('resp', 12);
    switch (this.target) {
      case CHAT:
        this.sse('', { id: asPrefix(this.id, 'chatcmpl'), object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
        return;
      case ANTHROPIC:
        this.sse('message_start', { type: 'message_start', message: { id: asPrefix(this.id, 'msg'), type: 'message', role: 'assistant', model: this.model, content: [], stop_reason: null, stop_sequence: null, usage: anthropicUsage(emptyUsage()) } });
        return;
      case RESPONSES: {
        const response = this.responsesBase('in_progress', []);
        this.sse('response.created', { type: 'response.created', response, sequence_number: this.nextSequence() });
        this.sse('response.in_progress', { type: 'response.in_progress', response, sequence_number: this.nextSequence() });
        return;
      }
      default:
        throw new Error(`unsupported stream target "${this.target}"`);
    }
  }

  chatChunk(delta, finish) {
    this.sse('', { id: asPrefix(this.id, 'chatcmpl'), object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [{ index: 0, delta, finish_reason: finish ?? null }] });
  }

  responsesBase(status, output) {
    return { id: asPrefix(this.id, 'resp'), object: 'response', created_at: this.created, status, model: this.model, output, error: null };
  }

  emitError(message, errorType) {
    switch (this.target) {
      case ANTHROPIC:
        return this.sse('error', { type: 'error', error: { type: errorType, message } });
      case RESPONSES: {
        const response = this.responsesBase('failed', []);
        response.error = { code: errorType, message };
        return this.sse('response.failed', { type: 'response.failed', response, sequence_number: this.nextSequence() });
      }
      default:
        this.sse('', { error: { message, type: errorType, param: null, code: null } });
        return this.rawSSE('', '[DONE]');
    }
  }

  startReasoning() {
    if (this.reasoningOpen || this.reasoningClosed) return;
    this.reasoningOpen = true;
    switch (this.target) {
      case ANTHROPIC:
        this.reasoningIndex = this.nextAnthropic++;
        this.sse('content_block_start', { type: 'content_block_start', index: this.reasoningIndex, content_block: { type: 'thinking', thinking: '', signature: '' } });
        return;
      case RESPONSES: {
        this.reasoningItemId = randomId('rs', 12);
        this.reasoningOutput = this.nextOutput++;
        this.sse('response.output_item.added', { type: 'response.output_item.added', output_index: this.reasoningOutput, item: { id: this.reasoningItemId, type: 'reasoning', status: 'in_progress', summary: [] }, sequence_number: this.nextSequence() });
        this.sse('response.reasoning_summary_part.added', { type: 'response.reasoning_summary_part.added', item_id: this.reasoningItemId, output_index: this.reasoningOutput, summary_index: 0, part: { type: 'summary_text', text: '' }, sequence_number: this.nextSequence() });
        return;
      }
      default:
    }
  }

  finishReasoning() {
    if (!this.reasoningOpen || this.reasoningClosed) return;
    this.reasoningClosed = true;
    switch (this.target) {
      case ANTHROPIC:
        this.sse('content_block_stop', { type: 'content_block_stop', index: this.reasoningIndex });
        return;
      case RESPONSES: {
        const text = this.reasoning;
        this.sse('response.reasoning_summary_text.done', { type: 'response.reasoning_summary_text.done', text, item_id: this.reasoningItemId, output_index: this.reasoningOutput, summary_index: 0, sequence_number: this.nextSequence() });
        const part = { type: 'summary_text', text };
        this.sse('response.reasoning_summary_part.done', { type: 'response.reasoning_summary_part.done', item_id: this.reasoningItemId, output_index: this.reasoningOutput, summary_index: 0, part, sequence_number: this.nextSequence() });
        const item = { id: this.reasoningItemId, type: 'reasoning', status: 'completed', summary: [part] };
        if (this.reasoningEncrypted) item.encrypted_content = this.reasoningEncrypted;
        this.sse('response.output_item.done', { type: 'response.output_item.done', output_index: this.reasoningOutput, item, sequence_number: this.nextSequence() });
        return;
      }
      default:
    }
  }

  emitText(delta) {
    if (this.target === ANTHROPIC || this.target === RESPONSES) this.finishReasoning();
    switch (this.target) {
      case CHAT:
        this.chatChunk({ content: delta });
        return;
      case ANTHROPIC:
        if (!this.textOpen) {
          this.textOpen = true;
          this.textIndex = this.nextAnthropic++;
          this.sse('content_block_start', { type: 'content_block_start', index: this.textIndex, content_block: { type: 'text', text: '' } });
        }
        this.sse('content_block_delta', { type: 'content_block_delta', index: this.textIndex, delta: { type: 'text_delta', text: delta } });
        return;
      case RESPONSES:
        if (!this.textOpen) {
          this.textOpen = true;
          this.textItemId = randomId('msg', 12);
          this.textOutput = this.nextOutput++;
          this.sse('response.output_item.added', { type: 'response.output_item.added', output_index: this.textOutput, item: { id: this.textItemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] }, sequence_number: this.nextSequence() });
          this.sse('response.content_part.added', { type: 'response.content_part.added', item_id: this.textItemId, output_index: this.textOutput, content_index: 0, part: { type: 'output_text', text: '', annotations: [] }, sequence_number: this.nextSequence() });
        }
        this.sse('response.output_text.delta', { type: 'response.output_text.delta', delta, item_id: this.textItemId, output_index: this.textOutput, content_index: 0, sequence_number: this.nextSequence() });
        return;
      default:
    }
  }

  emitReasoning(delta) {
    this.startReasoning();
    switch (this.target) {
      case CHAT:
        this.chatChunk({ reasoning_content: delta });
        return;
      case ANTHROPIC:
        this.sse('content_block_delta', { type: 'content_block_delta', index: this.reasoningIndex, delta: { type: 'thinking_delta', thinking: delta } });
        return;
      case RESPONSES:
        this.sse('response.reasoning_summary_text.delta', { type: 'response.reasoning_summary_text.delta', delta, item_id: this.reasoningItemId, output_index: this.reasoningOutput, summary_index: 0, sequence_number: this.nextSequence() });
        return;
      default:
    }
  }

  emitReasoningSignature(signature) {
    this.startReasoning();
    switch (this.target) {
      case CHAT:
        this.chatChunk({ reasoning_signature: signature });
        return;
      case ANTHROPIC:
        this.sse('content_block_delta', { type: 'content_block_delta', index: this.reasoningIndex, delta: { type: 'signature_delta', signature } });
        return;
      default:
    }
  }

  startTool(tool) {
    if (tool.started || !tool.name) return;
    if (this.target === RESPONSES || this.target === ANTHROPIC) this.finishReasoning();
    if (this.target === ANTHROPIC && this.textOpen) {
      this.sse('content_block_stop', { type: 'content_block_stop', index: this.textIndex });
      this.textOpen = false;
    }
    tool.started = true;
    switch (this.target) {
      case CHAT:
        this.chatChunk({ tool_calls: [{ index: tool.index, id: tool.id, type: 'function', function: { name: tool.name, arguments: '' } }] });
        return;
      case RESPONSES:
        tool.index = this.nextOutput++;
        this.sse('response.output_item.added', { type: 'response.output_item.added', output_index: tool.index, item: { id: tool.itemId, type: 'function_call', status: 'in_progress', arguments: '', call_id: tool.id, name: tool.name }, sequence_number: this.nextSequence() });
        return;
      case ANTHROPIC:
        tool.anthropicIndex = this.nextAnthropic++;
        this.sse('content_block_start', { type: 'content_block_start', index: tool.anthropicIndex, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} } });
        return;
      default:
    }
  }

  emitToolDelta(tool, delta) {
    if (!delta) return;
    switch (this.target) {
      case CHAT:
        this.chatChunk({ tool_calls: [{ index: tool.index, function: { arguments: delta } }] });
        return;
      case RESPONSES:
        this.sse('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', delta, item_id: tool.itemId, output_index: tool.index, sequence_number: this.nextSequence() });
        return;
      case ANTHROPIC:
        this.sse('content_block_delta', { type: 'content_block_delta', index: tool.anthropicIndex, delta: { type: 'input_json_delta', partial_json: delta } });
        return;
      default:
    }
  }

  emitPendingToolArguments(tool) {
    if (!tool.started) return;
    if (tool.emitted >= tool.arguments.length) return;
    const delta = tool.arguments.slice(tool.emitted);
    tool.emitted = tool.arguments.length;
    this.emitToolDelta(tool, delta);
  }

  emit(event) {
    if (event.responseId && !this.id) this.id = event.responseId;
    if (event.model) this.model = event.model;
    if (!this.started && ['start', 'reasoning', 'reasoning_signature', 'text', 'tool_start', 'tool_delta'].includes(event.kind)) this.start();
    switch (event.kind) {
      case 'reasoning':
        if (event.encrypted) {
          this.reasoningEncrypted = event.encrypted;
          if (this.target !== RESPONSES && !event.text) event.text = REDACTED_THINKING_PLACEHOLDER;
          if (this.target === RESPONSES && !event.text) {
            this.startReasoning();
            return;
          }
        }
        if (!event.text) return;
        this.reasoning += event.text;
        this.emitReasoning(event.text);
        return;
      case 'reasoning_signature':
        if (!event.signature) return;
        this.reasoningSignature += event.signature;
        this.emitReasoningSignature(event.signature);
        return;
      case 'text':
        if (!event.text) return;
        this.text += event.text;
        this.emitText(event.text);
        return;
      case 'tool_start': {
        const tool = this.tool(event.toolKey);
        if (event.toolId) tool.id = event.toolId;
        if (event.toolName) tool.name = event.toolName;
        this.startTool(tool);
        this.emitPendingToolArguments(tool);
        return;
      }
      case 'tool_delta': {
        const tool = this.tool(event.toolKey);
        if (event.toolId) tool.id = event.toolId;
        if (event.toolName) tool.name = event.toolName;
        tool.arguments += event.text ?? '';
        this.startTool(tool);
        this.emitPendingToolArguments(tool);
        return;
      }
      case 'usage':
        if (event.usage) {
          this.usageReported = true;
          mergeUsage(this.usage, event.usage);
        }
        return;
      case 'finish':
        this.stop = event.stop;
        return;
      case 'error':
        this.done = true;
        this.emitError(firstString(event.error, 'upstream stream failed'), firstString(event.errorType, 'upstream_error'));
        throw ERR_STREAM_UPSTREAM_FAILURE;
      case 'done':
        this.finish();
        return;
      default:
    }
  }

  finish() {
    if (this.done) return;
    this.done = true;
    if (!this.started) this.start();
    if (!this.stop) this.stop = this.order.length ? 'tool_calls' : 'stop';
    if (isToolStop(this.stop) && !this.anyToolStarted()) this.stop = 'stop';
    this.finishReasoning();
    switch (this.target) {
      case CHAT:
        this.chatChunk({}, chatStop(this.stop));
        this.sse('', { id: asPrefix(this.id, 'chatcmpl'), object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [], usage: openAIUsage(this.usage) });
        this.rawSSE('', '[DONE]');
        return;
      case ANTHROPIC:
        if (this.textOpen) this.sse('content_block_stop', { type: 'content_block_stop', index: this.textIndex });
        for (const key of this.order) {
          const tool = this.tools.get(key);
          this.startTool(tool);
          this.emitPendingToolArguments(tool);
          if (tool.started) this.sse('content_block_stop', { type: 'content_block_stop', index: tool.anthropicIndex });
        }
        this.sse('message_delta', { type: 'message_delta', delta: { stop_reason: anthropicStop(this.stop), stop_sequence: null }, usage: anthropicUsage(this.usage) });
        this.sse('message_stop', { type: 'message_stop' });
        return;
      case RESPONSES: {
        this.finishResponsesItems();
        const response = {
          id: this.id,
          model: this.model,
          text: this.text,
          reasoning: this.reasoning || this.reasoningSignature ? [{ kind: 'reasoning', id: this.reasoningItemId, text: this.reasoning, signature: this.reasoningSignature }] : [],
          tools: this.order.map((key) => ({ kind: 'tool_call', id: this.tools.get(key).id, name: this.tools.get(key).name, argumentsJson: this.tools.get(key).arguments })),
          stop: this.stop,
          usage: this.usage,
          created: this.created,
        };
        this.sse('response.completed', { type: 'response.completed', response: encodeBridgeResponse(RESPONSES, response), sequence_number: this.nextSequence() });
        return;
      }
      default:
    }
  }

  finishResponsesItems() {
    if (this.textOpen) {
      const text = this.text;
      this.sse('response.output_text.done', { type: 'response.output_text.done', text, item_id: this.textItemId, output_index: this.textOutput, content_index: 0, sequence_number: this.nextSequence() });
      const part = { type: 'output_text', text, annotations: [] };
      this.sse('response.content_part.done', { type: 'response.content_part.done', item_id: this.textItemId, output_index: this.textOutput, content_index: 0, part, sequence_number: this.nextSequence() });
      this.sse('response.output_item.done', { type: 'response.output_item.done', output_index: this.textOutput, item: { id: this.textItemId, type: 'message', status: 'completed', role: 'assistant', content: [part] }, sequence_number: this.nextSequence() });
    }
    for (const key of this.order) {
      const tool = this.tools.get(key);
      const arguments_ = tool.arguments || '{}';
      this.startTool(tool);
      this.emitPendingToolArguments(tool);
      this.sse('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', arguments: arguments_, item_id: tool.itemId, output_index: tool.index, sequence_number: this.nextSequence() });
      this.sse('response.output_item.done', { type: 'response.output_item.done', output_index: tool.index, item: { id: tool.itemId, type: 'function_call', status: 'completed', arguments: arguments_, call_id: tool.id, name: tool.name }, sequence_number: this.nextSequence() });
    }
  }
}

// collapseStream consumes an upstream SSE stream of one protocol and returns
// the equivalent single JSON response in the same protocol.
export async function collapseStream(stream, protocol, model) {
  const parser = new StreamParser(protocol);
  const response = { id: '', model: model ?? '', text: '', reasoning: [], tools: [], stop: '', error: '', usage: emptyUsage(), created: Math.floor(Date.now() / 1000) };
  const tools = new Map();
  let reason = null;
  let terminated = false;
  let streamError = null;
  const toolBlock = (key, id, name) => {
    let index = tools.get(key);
    if (index === undefined) {
      response.tools.push(block('tool_call', { id, name, argumentsJson: '' }));
      index = response.tools.length - 1;
      tools.set(key, index);
    }
    const item = response.tools[index];
    if (!item.id) item.id = id;
    if (!item.name) item.name = name;
    return item;
  };
  const reasoningBlock = () => {
    if (!reason) {
      response.reasoning.push(block('reasoning', {}));
      reason = response.reasoning[response.reasoning.length - 1];
    }
    return reason;
  };
  try {
    await readSSE(stream, async (eventName, data) => {
      const events = parser.parse(eventName, data);
      for (const event of events) {
        if (event.kind === 'done') {
          terminated = true;
          throw ERR_STREAM_NORMAL;
        }
        if (event.kind === 'error') {
          streamError = new StreamFailure(event.error, event.errorType);
          throw ERR_STREAM_UPSTREAM_FAILURE;
        }
        switch (event.kind) {
          case 'start':
            if (event.responseId) response.id = event.responseId;
            if (event.model) response.model = event.model;
            break;
          case 'text':
            response.text += event.text;
            break;
          case 'reasoning':
            if (!event.text && !event.encrypted && !event.signature) break;
            reasoningBlock().text += event.text ?? '';
            if (event.encrypted) {
              reasoningBlock().encrypted += event.encrypted;
              reason = null;
            }
            break;
          case 'reasoning_signature':
            reasoningBlock().signature += event.signature;
            break;
          case 'tool_start':
            toolBlock(event.toolKey, event.toolId, event.toolName);
            break;
          case 'tool_delta':
            toolBlock(event.toolKey, event.toolId, event.toolName).argumentsJson += event.text ?? '';
            break;
          case 'usage':
            if (event.usage) mergeUsage(response.usage, event.usage);
            break;
          case 'finish':
            response.stop = event.stop;
            break;
          default:
            break;
        }
      }
    });
  } catch (error) {
    if (error === ERR_STREAM_NORMAL) {
      // handled below
    } else if (error === ERR_STREAM_UPSTREAM_FAILURE) {
      throw streamError ?? new StreamFailure('upstream stream failed');
    } else {
      throw error;
    }
  }
  if (!terminated) {
    if (streamError) throw streamError;
    throw ERR_SSE_EOF;
  }
  return JSON.stringify(encodeBridgeResponse(protocol, response));
}

// transcodeStream parses an upstream stream of one protocol and re-encodes it
// for another, writing each downstream frame as it arrives.
export async function transcodeStream(stream, from, to, model, sink, signal) {
  const parser = new StreamParser(from);
  const encoder = new StreamEncoder(to, model, sink);
  let termination = 'open';
  try {
    await readSSE(stream, async (eventName, data) => {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      let events;
      try {
        events = parser.parse(eventName, data);
      } catch {
        termination = 'error';
        encoder.emit({ kind: 'error', error: 'upstream SSE event could not be decoded', errorType: 'upstream_error' });
        return;
      }
      for (const event of events) {
        if (event.kind === 'done') termination = 'normal';
        if (event.kind === 'error') {
          termination = 'error';
          event.error = 'upstream stream failed';
          event.errorType = 'upstream_error';
        }
        encoder.emit(event);
        if (event.kind === 'done') return;
      }
    });
  } catch (error) {
    if (isClientCanceled(signal, error)) return { usage: encoder.usage, usageReported: encoder.usageReported, error, canceled: true };
    if (error === ERR_STREAM_UPSTREAM_FAILURE) return { usage: encoder.usage, usageReported: encoder.usageReported, error, canceled: false };
    if (termination === 'open') {
      try {
        encoder.emit({ kind: 'error', error: 'upstream SSE stream failed', errorType: 'upstream_error' });
      } catch {
        // the error event was delivered in-band
      }
    }
    return { usage: encoder.usage, usageReported: encoder.usageReported, error, canceled: false };
  }
  if (termination === 'normal') return { usage: encoder.usage, usageReported: encoder.usageReported, error: null, canceled: false };
  if (termination === 'error') return { usage: encoder.usage, usageReported: encoder.usageReported, error: ERR_STREAM_UPSTREAM_FAILURE, canceled: false };
  if (signal?.aborted) return { usage: encoder.usage, usageReported: encoder.usageReported, error: new DOMException('aborted', 'AbortError'), canceled: true };
  try {
    encoder.emit({ kind: 'error', error: 'upstream SSE stream ended before a terminal event', errorType: 'upstream_error' });
  } catch {
    // delivered in-band
  }
  return { usage: encoder.usage, usageReported: encoder.usageReported, error: ERR_SSE_EOF, canceled: false };
}

// forwardStream relays same-protocol SSE frames unchanged while tracking usage
// and reporting upstream error frames as failures. Error frames are not
// relayed: upstream errors may echo credentials.
export async function forwardStream(stream, protocol, sink, signal) {
  const parser = new StreamParser(protocol);
  let usage = emptyUsage();
  let reported = false;
  let normal = false;
  let upstreamError = null;
  let committed = false;
  let parseError = null;
  const decoder = new TextDecoder();
  let buffer = '';
  const frames = [];
  const consume = async (frame) => {
    const lines = frame.split('\n');
    let eventName = '';
    const dataLines = [];
    for (let line of lines) {
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    let events;
    try {
      events = parser.parse(eventName, dataLines.join('\n'));
    } catch (error) {
      parseError = error;
      return;
    }
    for (const event of events) {
      if (event.kind === 'done') normal = true;
      if (event.kind === 'error') upstreamError = new StreamFailure(event.error, event.errorType);
      if (event.usage) {
        reported = true;
        mergeUsage(usage, event.usage);
      }
    }
  };
  const flushFrames = () => {
    for (let boundary = nextBoundary(buffer); boundary; boundary = nextBoundary(buffer)) {
      frames.push(buffer.slice(0, boundary.end));
      buffer = buffer.slice(boundary.end);
    }
  };
  try {
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      if (buffer.length > MAX_SSE_FRAME_BYTES) throw new Error('upstream SSE event exceeds 16 MiB');
      flushFrames();
      for (const frame of frames.splice(0)) {
        await consume(frame);
        if (parseError) throw parseError;
        if (upstreamError) throw ERR_STREAM_UPSTREAM_FAILURE;
        if (normal) {
          sink(frame);
          committed = true;
          return { usage, reported, error: null, normal: true, committed };
        }
        sink(frame);
        committed = true;
      }
    }
  } catch (error) {
    if (isClientCanceled(signal, error)) return { usage, reported, error, canceled: true, committed };
    if (error === ERR_STREAM_UPSTREAM_FAILURE) return { usage, reported, error: upstreamError ?? ERR_STREAM_UPSTREAM_FAILURE, canceled: false, committed };
    return { usage, reported, error, canceled: false, committed };
  }
  if (!normal) return { usage, reported, error: ERR_SSE_EOF, canceled: false, committed };
  return { usage, reported, error: null, normal: true, committed };
}

function nextBoundary(buffer) {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf < 0 && crlf < 0) return null;
  if (crlf >= 0 && crlf < lf) return { end: crlf + 4 };
  return { end: lf + 2 };
}

// nextFrameBoundary returns the end index of the first complete SSE frame in
// buffer, or -1 when none is complete yet.
export function nextFrameBoundary(buffer) {
  const boundary = nextBoundary(buffer);
  return boundary ? boundary.end : -1;
}
