// Non-streaming response conversion: decode one protocol's response body
// into the bridge response and encode it for another protocol.
import { asArray, asObject, asString, firstNonZero, firstString, numberAt, stringAt } from '../util.mjs';
import { ANTHROPIC, CHAT, RESPONSES, StreamFailure, asPrefix, block, bridgeBlocksText, emptyUsage, isToolStop, mergeUsage, usableToolBlocks } from './bridge.mjs';
import {
  bridgeArgumentsJson, bridgeReasoningSignature, bridgeReasoningText, decodeAnthropicBlocks, decodeChatReasoning, decodeOpenAIBlocks,
  decodeResponsesReasoning, encodeAnthropicBlocks, encodeResponsesReasoning, parseJsonOrString,
} from './content.mjs';
import { nowSeconds, randomId } from '../util.mjs';

export function decodeOpenAIUsage(usage) {
  const input = firstNonZero(numberAt(usage, 'prompt_tokens'), numberAt(usage, 'input_tokens'));
  const output = firstNonZero(numberAt(usage, 'completion_tokens'), numberAt(usage, 'output_tokens'));
  let total = numberAt(usage, 'total_tokens');
  if (!total) total = input + output;
  return {
    input,
    output,
    total,
    cached: firstNonZero(numberAt(usage, 'prompt_tokens_details', 'cached_tokens'), numberAt(usage, 'input_tokens_details', 'cached_tokens')),
    cacheCreation: firstNonZero(numberAt(usage, 'cache_creation_input_tokens'), numberAt(usage, 'prompt_tokens_details', 'cache_creation_input_tokens'), numberAt(usage, 'prompt_tokens_details', 'cache_write_tokens'), numberAt(usage, 'input_tokens_details', 'cache_creation_input_tokens')),
    reasoning: firstNonZero(numberAt(usage, 'completion_tokens_details', 'reasoning_tokens'), numberAt(usage, 'output_tokens_details', 'reasoning_tokens')),
  };
}

export function decodeAnthropicUsage(usage) {
  const cached = numberAt(usage, 'cache_read_input_tokens');
  const cacheCreation = numberAt(usage, 'cache_creation_input_tokens');
  const output = numberAt(usage, 'output_tokens');
  const input = numberAt(usage, 'input_tokens') + cached + cacheCreation;
  return { input, output, total: input + output, cached, cacheCreation, reasoning: 0 };
}

export function openAIUsage(usage) {
  return {
    prompt_tokens: usage.input,
    completion_tokens: usage.output,
    total_tokens: usage.total,
    prompt_tokens_details: { cached_tokens: usage.cached },
    completion_tokens_details: { reasoning_tokens: usage.reasoning },
  };
}

export function anthropicUsage(usage) {
  return {
    input_tokens: Math.max(usage.input - usage.cached - usage.cacheCreation, 0),
    output_tokens: usage.output,
    cache_creation_input_tokens: usage.cacheCreation,
    cache_read_input_tokens: usage.cached,
  };
}

export function chatStop(stop) {
  switch (stop) {
    case 'tool_use':
    case 'tool_calls':
      return 'tool_calls';
    case 'max_tokens':
    case 'length':
      return 'length';
    case 'content_filter':
    case 'error':
      return stop;
    default:
      return 'stop';
  }
}

export function anthropicStop(stop) {
  switch (stop) {
    case 'tool_use':
    case 'tool_calls':
      return 'tool_use';
    case 'max_tokens':
    case 'length':
      return 'max_tokens';
    case 'stop_sequence':
    case 'pause_turn':
    case 'refusal':
      return stop;
    default:
      return 'end_turn';
  }
}

function canonicalChatStop(stop) {
  switch (stop) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'length':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    case 'error':
    case 'network_error':
    case 'server_error':
      return 'error';
    default:
      return 'stop';
  }
}

function canonicalAnthropicStop(stop) {
  switch (stop) {
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
      return 'length';
    case 'stop_sequence':
    case 'pause_turn':
    case 'refusal':
      return stop;
    case 'error':
    case 'network_error':
    case 'server_error':
      return 'error';
    default:
      return 'stop';
  }
}

export function canonicalResponsesIncomplete(reason) {
  return reason === 'content_filter' ? 'content_filter' : 'length';
}

function responsesIncompleteReason(stop) {
  return stop === 'content_filter' ? 'content_filter' : 'max_output_tokens';
}

function responseTextBlocks(blocks, protocol) {
  for (const item of blocks) {
    if (item.kind !== 'text') throw new Error(`${protocol} response contains unsupported ${item.kind} content block`);
  }
  return bridgeBlocksText(blocks);
}

export function decodeBridgeResponse(protocol, input) {
  const response = { id: asString(input.id), model: asString(input.model), text: '', reasoning: [], tools: [], stop: '', error: '', usage: emptyUsage(), created: numberAt(input, 'created') || numberAt(input, 'created_at') || nowSeconds() };
  switch (protocol) {
    case CHAT: {
      const message = stringAt(input, 'error', 'message');
      if (message) {
        response.error = message;
        return response;
      }
      const choices = asArray(input.choices);
      if (!choices.length) throw new Error('chat response contains no choices');
      const choice = asObject(choices[0]);
      const decoded = asObject(choice.message);
      response.reasoning = decodeChatReasoning(decoded);
      const blocks = decodeOpenAIBlocks(decoded.content, 'chat response content');
      response.text = responseTextBlocks(blocks, 'Chat');
      for (const raw of asArray(decoded.tool_calls)) {
        const call = asObject(raw);
        response.tools.push(block('tool_call', { id: asString(call.id), name: asString(asObject(call.function).name), argumentsJson: asString(asObject(call.function).arguments) }));
      }
      response.stop = canonicalChatStop(asString(choice.finish_reason));
      response.usage = decodeOpenAIUsage(asObject(input.usage));
      break;
    }
    case RESPONSES:
      for (const raw of asArray(input.output)) {
        const item = asObject(raw);
        switch (asString(item.type)) {
          case 'reasoning':
            response.reasoning.push(...decodeResponsesReasoning(item));
            break;
          case 'message':
            response.text += responseTextBlocks(decodeOpenAIBlocks(item.content, 'Responses response content'), 'Responses');
            break;
          case 'function_call':
            response.tools.push(block('tool_call', { id: firstString(asString(item.call_id), asString(item.id)), name: asString(item.name), argumentsJson: asString(item.arguments) }));
            break;
          default:
            throw new Error(`Responses response has unsupported output item type "${asString(item.type)}"`);
        }
      }
      response.stop = response.tools.length ? 'tool_calls' : 'stop';
      if (asString(input.status) === 'incomplete') response.stop = canonicalResponsesIncomplete(stringAt(input, 'incomplete_details', 'reason'));
      else if (asString(input.status) === 'failed') {
        response.stop = 'error';
        response.error = firstString(stringAt(input, 'error', 'message'), 'upstream Responses request failed');
      }
      response.usage = decodeOpenAIUsage(asObject(input.usage));
      break;
    case ANTHROPIC:
      if (asString(input.type) === 'error') response.error = firstString(stringAt(input, 'error', 'message'), 'upstream Anthropic request failed');
      for (const item of decodeAnthropicBlocks(input.content, 'Anthropic response content')) {
        if (item.kind === 'reasoning') response.reasoning.push(item);
        else if (item.kind === 'text') response.text += item.text;
        else if (item.kind === 'tool_call') response.tools.push(item);
        else throw new Error(`Anthropic response contains unsupported ${item.kind} content block`);
      }
      response.stop = canonicalAnthropicStop(asString(input.stop_reason));
      response.usage = decodeAnthropicUsage(asObject(input.usage));
      break;
    default:
      throw new Error(`unsupported response protocol "${protocol}"`);
  }
  return response;
}

export function encodeBridgeResponse(protocol, response) {
  let id = response.id || randomId('resp', 12);
  let stop = response.stop;
  let tools = response.tools;
  if (isToolStop(stop)) {
    tools = usableToolBlocks(tools);
    if (!tools.length) stop = 'stop';
  }
  switch (protocol) {
    case CHAT: {
      const message = { role: 'assistant', content: response.text };
      const reasoning = bridgeReasoningText(response.reasoning);
      if (reasoning !== undefined) message.reasoning_content = reasoning;
      const signature = bridgeReasoningSignature(response.reasoning);
      if (signature) message.reasoning_signature = signature;
      if (tools.length) {
        message.tool_calls = tools.map((tool) => ({ id: tool.id, type: 'function', function: { name: tool.name, arguments: bridgeArgumentsJson(tool) } }));
      }
      return {
        id: asPrefix(id, 'chatcmpl'),
        object: 'chat.completion',
        created: response.created,
        model: response.model,
        choices: [{ index: 0, message, finish_reason: chatStop(stop) }],
        usage: openAIUsage(response.usage),
      };
    }
    case RESPONSES: {
      const output = [];
      for (const item of response.reasoning) output.push(encodeResponsesReasoning(item, true));
      if (response.text) output.push({ id: randomId('msg', 12), type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: response.text, annotations: [] }] });
      for (const tool of tools) output.push({ id: randomId('fc', 12), type: 'function_call', status: 'completed', call_id: tool.id, name: tool.name, arguments: bridgeArgumentsJson(tool) });
      let status = 'completed';
      let incomplete;
      if (stop === 'length' || stop === 'content_filter') {
        status = 'incomplete';
        incomplete = { reason: responsesIncompleteReason(stop) };
      } else if (stop === 'error') {
        status = 'failed';
      }
      return {
        id: asPrefix(id, 'resp'),
        object: 'response',
        created_at: response.created,
        status,
        model: response.model,
        output,
        error: null,
        incomplete_details: incomplete ?? null,
        usage: {
          input_tokens: response.usage.input,
          output_tokens: response.usage.output,
          total_tokens: response.usage.total,
          input_tokens_details: { cached_tokens: response.usage.cached },
          output_tokens_details: { reasoning_tokens: response.usage.reasoning },
        },
      };
    }
    case ANTHROPIC: {
      const content = encodeAnthropicBlocks(response.reasoning);
      if (response.text) content.push({ type: 'text', text: response.text });
      for (const tool of tools) {
        content.push({ type: 'tool_use', id: tool.id, name: tool.name, input: tool.arguments ?? parseJsonOrString(tool.argumentsJson) });
      }
      return {
        id: asPrefix(id, 'msg'),
        type: 'message',
        role: 'assistant',
        model: response.model,
        content,
        stop_reason: anthropicStop(stop),
        stop_sequence: null,
        usage: anthropicUsage(response.usage),
      };
    }
    default:
      return {};
  }
}

export function convertResponse(from, to, body) {
  if (from === to) return body;
  const input = JSON.parse(body);
  const response = decodeBridgeResponse(from, input);
  if (response.error || response.stop === 'error') throw new StreamFailure(response.error || 'upstream error', 'upstream_error');
  return JSON.stringify(encodeBridgeResponse(to, response));
}

export function responseUsage(protocol, body) {
  try {
    const payload = JSON.parse(body);
    const usage = asObject(payload.usage);
    if (!Object.keys(usage).length) return [emptyUsage(), false];
    return [protocol === ANTHROPIC ? decodeAnthropicUsage(usage) : decodeOpenAIUsage(usage), true];
  } catch {
    return [emptyUsage(), false];
  }
}

export { mergeUsage, canonicalChatStop, canonicalAnthropicStop };
