// Request conversion between Chat Completions, Responses and Anthropic
// Messages through the bridge model. Same-protocol bodies are cloned so
// provider-specific fields survive; cross-protocol bodies are decoded and
// re-encoded, carrying only fields with a supported equivalent.
import { asArray, asObject, asString, clone, firstAny, firstString, numberAt, put, stringAt } from '../util.mjs';
import {
  ANTHROPIC, CHAT, ConversionError, REDACTED_THINKING_PLACEHOLDER, RESPONSES, TOOL_REASONING_PLACEHOLDER,
  block, bridgeBlocksText, isReasoningVendor, reasoningBudget, reasoningDisabled, reasoningEffort, responsesReasoning,
  anthropicThinking, withReasoningBudget, budgetForEffort, schemaOrDefault,
} from './bridge.mjs';
import {
  bridgeArgumentsJson, bridgeReasoningText, decodeAnthropicBlocks, decodeAnthropicToolChoice, decodeChatReasoning, decodeChatToolChoice,
  decodeOpenAIBlocks, decodeResponsesReasoning, decodeResponsesToolChoice, decodeToolImages, encodeAnthropicBlocks,
  encodeAnthropicToolChoice, encodeChatBlocks, encodeChatToolChoice, encodeResponsesReasoningInput, encodeResponsesToolChoice,
  parseJsonOrString, toolResultTextAndImages,
} from './content.mjs';
import { randomId } from '../identity.mjs';

export function floorResponsesMaxTokens(value) {
  return typeof value === 'number' && value > 0 && value < 16 ? 16 : value;
}

function decodeChat(input) {
  const request = baseRequest(input);
  request.maxTokens = firstAny(input.max_completion_tokens, input.max_tokens);
  request.stop = input.stop;
  request.reasoning = firstAny(input.reasoning_effort, input.reasoning);
  if (reasoningDisabled(input.thinking)) request.reasoning = 'none';
  request.responseFormat = input.response_format;
  request.parallelToolCalls = input.parallel_tool_calls;
  request.frequencyPenalty = input.frequency_penalty;
  request.presencePenalty = input.presence_penalty;
  request.seed = input.seed;
  request.promptCacheKey = input.prompt_cache_key;
  request.safetyIdentifier = input.safety_identifier;
  request.serviceTier = input.service_tier;
  request.store = input.store;
  const messages = asArray(input.messages);
  messages.forEach((raw, i) => {
    if (!isPlain(raw)) throw new ConversionError(`messages[${i}] must be an object`);
    const role = asString(raw.role);
    const blocks = decodeOpenAIBlocks(raw.content, `messages[${i}].content`);
    if (role === 'assistant') {
      blocks.unshift(...decodeChatReasoning(raw));
      const budget = numberAt(raw, 'reasoning_budget_tokens');
      if (budget > 0) request.reasoning = withReasoningBudget(request.reasoning, budget);
    }
    asArray(raw.tool_calls).forEach((rawCall, j) => {
      if (!isPlain(rawCall)) throw new ConversionError(`messages[${i}].tool_calls[${j}] must be an object`);
      const fn = asObject(rawCall.function);
      blocks.push(block('tool_call', { id: asString(rawCall.id), name: asString(fn.name), argumentsJson: asString(fn.arguments) }));
    });
    switch (role) {
      case 'system':
        request.system.push(...blocks);
        break;
      case 'developer':
        request.developer.push(...blocks);
        break;
      case 'tool':
        request.messages.push({ role: 'user', blocks: [block('tool_result', { callId: asString(raw.tool_call_id), result: raw.content })] });
        break;
      case 'user':
      case 'assistant':
        request.messages.push({ role, blocks });
        break;
      default:
        throw new ConversionError(`messages[${i}] has unsupported role "${role}"`);
    }
  });
  asArray(input.tools).forEach((raw, i) => {
    if (!isPlain(raw) || asString(raw.type) !== 'function') throw new ConversionError(`tools[${i}] must be a function tool`);
    const fn = asObject(raw.function);
    request.tools.push({ name: asString(fn.name), description: asString(fn.description), schema: fn.parameters, strict: fn.strict === true });
  });
  request.toolChoice = decodeChatToolChoice(input.tool_choice);
  return request;
}

function decodeResponses(input) {
  const request = baseRequest(input);
  request.maxTokens = input.max_output_tokens;
  request.stop = input.stop;
  request.reasoning = firstAny(input.reasoning, input.reasoning_effort);
  request.system.push(...decodeOpenAIBlocks(input.instructions, 'instructions'));
  const append = (role, ...blocks) => appendBridgeBlock(request.messages, role, blocks);
  if (typeof input.input === 'string') {
    request.messages.push({ role: 'user', blocks: [block('text', { text: input.input })] });
  } else if (Array.isArray(input.input)) {
    input.input.forEach((raw, i) => {
      if (!isPlain(raw)) throw new ConversionError(`input[${i}] must be an object`);
      switch (asString(raw.type)) {
        case 'reasoning':
          for (const item of decodeResponsesReasoning(raw)) append('assistant', item);
          break;
        case 'function_call':
          append('assistant', block('tool_call', { id: firstString(asString(raw.call_id), asString(raw.id)), name: asString(raw.name), argumentsJson: asString(raw.arguments) }));
          break;
        case 'function_call_output':
          append('user', block('tool_result', { callId: asString(raw.call_id), result: raw.output }));
          break;
        case 'message':
        case '': {
          const role = asString(raw.role);
          const blocks = decodeOpenAIBlocks(raw.content, `input[${i}].content`);
          if (role === 'system') request.system.push(...blocks);
          else if (role === 'developer') request.developer.push(...blocks);
          else if (role === 'assistant') append('assistant', ...blocks);
          else if (role === 'user') request.messages.push({ role: 'user', blocks });
          break;
        }
        default:
          throw new ConversionError(`input[${i}] has unsupported Responses item type "${asString(raw.type)}"`);
      }
    });
  } else if (input.input !== undefined && input.input !== null) {
    throw new ConversionError('input must be a string or array');
  }
  asArray(input.tools).forEach((raw, i) => {
    if (!isPlain(raw)) throw new ConversionError(`tools[${i}] must be an object`);
    if (asString(raw.type) !== 'function') return;
    request.tools.push({ name: asString(raw.name), description: asString(raw.description), schema: raw.parameters, strict: raw.strict === true });
  });
  request.toolChoice = decodeResponsesToolChoice(input.tool_choice);
  request.responseFormat = asObject(input.text).format;
  request.parallelToolCalls = input.parallel_tool_calls;
  request.promptCacheKey = input.prompt_cache_key;
  request.safetyIdentifier = input.safety_identifier;
  request.serviceTier = input.service_tier;
  request.store = input.store;
  return request;
}

function anthropicReasoning(input) {
  if (reasoningDisabled(input.thinking)) return 'none';
  const stated = firstAny(asObject(input.output_config).effort, input.effort);
  const effort = typeof stated === 'string' ? normalizeStatedEffort(stated) : undefined;
  if (effort !== undefined) {
    if (effort === 'none') return 'none';
    if (isPlain(input.thinking)) return { ...input.thinking, effort };
    return effort;
  }
  return input.thinking;
}

function normalizeStatedEffort(value) {
  const lower = value.trim().toLowerCase();
  if (lower === 'none' || lower === 'disabled') return 'none';
  if (lower === '') return undefined;
  return value;
}

function decodeAnthropic(input) {
  const request = baseRequest(input);
  request.maxTokens = input.max_tokens;
  request.stop = input.stop_sequences;
  request.reasoning = anthropicReasoning(input);
  request.system.push(...decodeAnthropicBlocks(input.system, 'system'));
  asArray(input.messages).forEach((raw, i) => {
    if (!isPlain(raw)) throw new ConversionError(`messages[${i}] must be an object`);
    const role = asString(raw.role);
    if (role === 'system' || role === 'developer') {
      const blocks = decodeAnthropicBlocks(raw.content, `messages[${i}].content`);
      (role === 'system' ? request.system : request.developer).push(...blocks);
      return;
    }
    if (role !== 'user' && role !== 'assistant') throw new ConversionError(`messages[${i}] has unsupported role "${role}"`);
    request.messages.push({ role, blocks: decodeAnthropicBlocks(raw.content, `messages[${i}].content`) });
  });
  asArray(input.tools).forEach((raw, i) => {
    if (!isPlain(raw)) throw new ConversionError(`tools[${i}] must be an object`);
    request.tools.push({ name: asString(raw.name), description: asString(raw.description), schema: raw.input_schema });
  });
  request.toolChoice = decodeAnthropicToolChoice(input.tool_choice);
  return request;
}

function baseRequest(input) {
  return {
    model: asString(input.model),
    system: [],
    developer: [],
    messages: [],
    tools: [],
    toolChoice: { mode: '', name: '' },
    stream: input.stream === true,
    temperature: input.temperature,
    topP: input.top_p,
    maxTokens: undefined,
    stop: undefined,
    reasoning: undefined,
    metadata: input.metadata,
    responseFormat: undefined,
    parallelToolCalls: undefined,
    frequencyPenalty: undefined,
    presencePenalty: undefined,
    seed: undefined,
    promptCacheKey: undefined,
    safetyIdentifier: undefined,
    serviceTier: undefined,
    store: undefined,
  };
}

function isPlain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function decodeBridgeRequest(protocol, input) {
  let request;
  switch (protocol) {
    case CHAT:
      request = decodeChat(input);
      break;
    case RESPONSES:
      request = decodeResponses(input);
      break;
    case ANTHROPIC:
      request = decodeAnthropic(input);
      break;
    default:
      throw new ConversionError(`unsupported input protocol "${protocol}"`);
  }
  if (reasoningDisabled(request.reasoning)) request.reasoning = 'none';
  request.messages.forEach((message, i) => {
    message.blocks = message.blocks.map((item, j) => {
      if (item.kind !== 'tool_result' || protocol === CHAT) return item;
      const result = decodeToolImages(protocol, item.result);
      if (Array.isArray(result) && result.some((entry) => entry?.kind === 'image') && !item.callId) {
        throw new ConversionError(`messages[${i}]: tool image result requires a call ID`);
      }
      return { ...item, result };
    });
  });
  return request;
}

function onlyTools(blocks) {
  return blocks.length > 0 && blocks.every((item) => item.kind === 'tool_call' || item.kind === 'tool_result');
}

function appendBridgeBlock(messages, role, blocks) {
  if (messages.length) {
    const last = messages[messages.length - 1];
    if (last.role === role && (role === 'assistant' || onlyTools(last.blocks))) {
      last.blocks.push(...blocks);
      return;
    }
  }
  messages.push({ role, blocks });
}

function chatResponseFormat(format) {
  if (!isPlain(format)) return undefined;
  switch (asString(format.type)) {
    case 'json_object':
      return { type: 'json_object' };
    case 'json_schema': {
      if (isPlain(format.json_schema)) return { type: 'json_schema', json_schema: format.json_schema };
      const nested = {};
      for (const key of ['name', 'description', 'schema', 'strict']) if (key in format) nested[key] = format[key];
      return Object.keys(nested).length ? { type: 'json_schema', json_schema: nested } : undefined;
    }
    default:
      return undefined;
  }
}

function responsesTextFormat(format) {
  if (!isPlain(format)) return undefined;
  switch (asString(format.type)) {
    case 'text':
    case 'json_object':
      return format;
    case 'json_schema':
      return isPlain(format.json_schema) ? { ...format.json_schema, type: 'json_schema' } : format;
    default:
      return undefined;
  }
}

function validate(protocol, request) {
  if (protocol === RESPONSES) {
    for (const item of request.system) {
      if (item.kind === 'file') throw new ConversionError('file content is not valid inside Responses instructions; send it as a message input item');
    }
  }
  const all = [...request.system, ...request.developer, ...request.messages.flatMap((message) => message.blocks)];
  for (const item of all) {
    if (item.kind === 'file' && protocol === ANTHROPIC && item.fileId && !item.data && !item.url) {
      throw new ConversionError(`file "${item.fileId}" cannot be represented by Anthropic Messages without file data or a URL`);
    }
  }
}

function encodeChat(request) {
  const output = { model: request.model, stream: request.stream };
  put(output, 'temperature', request.temperature);
  put(output, 'top_p', request.topP);
  put(output, 'max_tokens', request.maxTokens);
  put(output, 'stop', request.stop);
  const effort = reasoningEffort(request.reasoning);
  if (effort !== undefined && effort !== null) output.reasoning_effort = effort;
  put(output, 'response_format', chatResponseFormat(request.responseFormat));
  put(output, 'parallel_tool_calls', request.parallelToolCalls);
  put(output, 'frequency_penalty', request.frequencyPenalty);
  put(output, 'presence_penalty', request.presencePenalty);
  put(output, 'seed', request.seed);
  put(output, 'prompt_cache_key', request.promptCacheKey);
  put(output, 'safety_identifier', request.safetyIdentifier);
  put(output, 'service_tier', request.serviceTier);
  put(output, 'store', request.store);
  if (request.stream) output.stream_options = { include_usage: true };

  const messages = [];
  if (request.system.length) messages.push({ role: 'system', content: encodeChatBlocks(request.system) });
  if (request.developer.length) messages.push({ role: 'developer', content: encodeChatBlocks(request.developer) });
  const pending = new Set();
  const pendingOrder = [];
  const pendingResults = new Map();
  let deferred = [];
  let budgetCarried = false;
  const carryBudget = (encoded) => {
    if (budgetCarried) return;
    const budget = reasoningBudget(request.reasoning);
    if (budget > 0) {
      encoded.reasoning_budget_tokens = budget;
      budgetCarried = true;
    }
  };
  const flushDeferred = () => {
    for (const blocks of deferred) if (blocks.length) messages.push({ role: 'user', content: encodeChatBlocks(blocks) });
    deferred = [];
  };

  request.messages.forEach((message, i) => {
    const content = [];
    const reasoning = [];
    const calls = [];
    const results = [];
    for (const item of message.blocks) {
      if (item.kind === 'reasoning') reasoning.push(item);
      else if (item.kind === 'tool_call') calls.push(item);
      else if (item.kind === 'tool_result') results.push(item);
      else content.push(item);
    }
    if (message.role === 'assistant') {
      if (pending.size) throw new ConversionError(`messages[${i}]: assistant message appears before tool results for ${[...pending].join(', ')}`);
      if (results.length) throw new ConversionError(`messages[${i}]: assistant message contains tool results`);
      const encoded = { role: 'assistant', content: null };
      carryBudget(encoded);
      const reasoningText = bridgeReasoningText(reasoning);
      if (reasoningText !== undefined) encoded.reasoning_content = reasoningText;
      if (content.length) encoded.content = encodeChatBlocks(content);
      if (calls.length) {
        const toolCalls = [];
        for (const call of calls) {
          if (!call.id || !call.name) throw new ConversionError(`messages[${i}]: tool call must contain id and name`);
          if (pending.has(call.id)) throw new ConversionError(`messages[${i}]: duplicate tool call id "${call.id}"`);
          pending.add(call.id);
          pendingOrder.push(call.id);
          toolCalls.push({ id: call.id, type: 'function', function: { name: call.name, arguments: bridgeArgumentsJson(call) } });
        }
        encoded.tool_calls = toolCalls;
      }
      if (content.length || reasoning.length || calls.length) {
        messages.push(encoded);
        budgetCarried = true;
      }
      return;
    }
    if (calls.length) throw new ConversionError(`messages[${i}]: user message contains tool calls`);
    for (const result of results) {
      if (pendingResults.has(result.callId)) throw new ConversionError(`messages[${i}]: duplicate tool result "${result.callId}"`);
      if (!pending.has(result.callId)) throw new ConversionError(`messages[${i}]: tool result "${result.callId}" has no pending tool call`);
      pendingResults.set(result.callId, result);
      pending.delete(result.callId);
    }
    if (content.length) {
      if (pendingOrder.length || deferred.length) deferred.push(content);
      else messages.push({ role: 'user', content: encodeChatBlocks(content) });
    }
    if (!pending.size && pendingOrder.length) {
      const attachments = [];
      for (const id of pendingOrder) {
        const [text, images] = toolResultTextAndImages(pendingResults.get(id).result);
        if (images.length) attachments.push({ role: 'user', content: encodeChatBlocks(images) });
        messages.push({ role: 'tool', tool_call_id: id, content: text });
      }
      messages.push(...attachments);
      flushDeferred();
      pendingOrder.length = 0;
      pendingResults.clear();
    }
  });
  if (pending.size) throw new ConversionError(`tool calls are missing results for ${[...pending].join(', ')}`);
  flushDeferred();
  if (!budgetCarried) {
    const budget = reasoningBudget(request.reasoning);
    if (budget > 0) messages.push({ role: 'assistant', content: null, reasoning_budget_tokens: budget });
  }
  output.messages = messages;
  if (request.tools.length) {
    output.tools = request.tools.map((tool) => {
      const fn = { name: tool.name, description: tool.description, parameters: schemaOrDefault(tool.schema) };
      if (tool.strict) fn.strict = true;
      return { type: 'function', function: fn };
    });
    const choice = encodeChatToolChoice(request.toolChoice);
    if (choice !== undefined) output.tool_choice = choice;
  }
  return output;
}

function encodeResponses(request) {
  const output = { model: request.model, stream: request.stream };
  put(output, 'temperature', request.temperature);
  put(output, 'top_p', request.topP);
  put(output, 'max_output_tokens', floorResponsesMaxTokens(request.maxTokens));
  put(output, 'stop', request.stop);
  put(output, 'metadata', request.metadata);
  if (request.system.length) output.instructions = bridgeBlocksText(request.system);
  if (request.reasoning !== undefined && request.reasoning !== null) {
    const reasoning = responsesReasoning(request.reasoning);
    if (reasoning !== undefined && reasoning !== null) output.reasoning = reasoning;
  }
  const format = responsesTextFormat(request.responseFormat);
  if (format) output.text = { format };
  put(output, 'parallel_tool_calls', request.parallelToolCalls);
  put(output, 'prompt_cache_key', request.promptCacheKey);
  put(output, 'safety_identifier', request.safetyIdentifier);
  put(output, 'service_tier', request.serviceTier);
  put(output, 'store', request.store);

  const items = [];
  if (request.developer.length) {
    items.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: bridgeBlocksText(request.developer) }] });
  }
  for (const message of request.messages) {
    let content = [];
    const flush = () => {
      if (!content.length) return;
      items.push({ type: 'message', role: message.role === 'assistant' ? 'assistant' : 'user', content });
      content = [];
    };
    for (const item of message.blocks) {
      switch (item.kind) {
        case 'reasoning':
          flush();
          if (item.id || item.encrypted) items.push(encodeResponsesReasoningInput(item));
          break;
        case 'text':
          content.push({ type: message.role === 'assistant' ? 'output_text' : 'input_text', text: item.text });
          break;
        case 'image': {
          const url = item.url || (item.data ? `data:${item.mediaType};base64,${item.data}` : '');
          content.push({ type: 'input_image', image_url: url });
          break;
        }
        case 'file': {
          const part = { type: 'input_file' };
          put(part, 'file_id', item.fileId);
          put(part, 'file_data', item.data);
          put(part, 'filename', item.filename);
          content.push(part);
          break;
        }
        case 'tool_call':
          flush();
          items.push({ type: 'function_call', call_id: item.id, name: item.name, arguments: bridgeArgumentsJson(item) });
          break;
        case 'tool_result':
          flush();
          items.push({ type: 'function_call_output', call_id: item.callId, output: responsesToolContent(item.result) });
          break;
        default:
          break;
      }
    }
    flush();
  }
  output.input = items;
  if (request.tools.length) {
    output.tools = request.tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: schemaOrDefault(tool.schema), strict: tool.strict }));
    const choice = encodeResponsesToolChoice(request.toolChoice);
    if (choice !== undefined) output.tool_choice = choice;
  }
  return output;
}

function responsesToolContent(result) {
  const [text, images] = toolResultTextAndImages(result);
  if (!images.length) return text;
  const parts = images.map((image) => ({ type: 'input_image', image_url: image.url || `data:${image.mediaType};base64,${image.data}` }));
  if (text) parts.push({ type: 'input_text', text });
  return parts;
}

function encodeAnthropic(request) {
  const output = { model: request.model, stream: request.stream };
  put(output, 'temperature', request.temperature);
  put(output, 'top_p', request.topP);
  put(output, 'stop_sequences', request.stop);
  output.max_tokens = request.maxTokens === undefined || request.maxTokens === null ? 4096 : request.maxTokens;
  const [thinking, outputConfig] = anthropicThinking(request.reasoning);
  if (thinking) {
    output.thinking = thinking;
    if (outputConfig) output.output_config = outputConfig;
  }
  if (request.system.length || request.developer.length) output.system = encodeAnthropicBlocks([...request.system, ...request.developer]);
  const messages = [];
  for (const message of request.messages) {
    const content = encodeAnthropicBlocks(message.blocks);
    if (!content.length) continue;
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const last = messages[messages.length - 1];
    if (last && last.role === role) {
      last.content.push(...content);
      continue;
    }
    messages.push({ role, content });
  }
  output.messages = messages;
  if (request.tools.length && request.toolChoice.mode !== 'none') {
    output.tools = request.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: schemaOrDefault(tool.schema) }));
    const choice = encodeAnthropicToolChoice(request.toolChoice);
    if (choice !== undefined) output.tool_choice = choice;
  }
  return output;
}

export function convertRequest(from, to, input) {
  if (from === to) return clone(input);
  const request = decodeBridgeRequest(from, input);
  validate(to, request);
  switch (to) {
    case CHAT:
      return encodeChat(request);
    case RESPONSES:
      return encodeResponses(request);
    case ANTHROPIC:
      return encodeAnthropic(request);
    default:
      throw new ConversionError(`unsupported output protocol "${to}"`);
  }
}

function requestEnablesReasoning(input) {
  for (const key of ['reasoning_effort', 'reasoning', 'thinking', 'effort']) {
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      const mode = value.trim().toLowerCase();
      if (mode && mode !== 'none' && mode !== 'disabled') return true;
    } else if (typeof value === 'boolean') {
      if (value) return true;
    } else if (isPlain(value)) {
      const mode = firstString(asString(value.type), asString(value.effort)).trim().toLowerCase();
      if (mode !== 'none' && mode !== 'disabled') return true;
    } else {
      return true;
    }
  }
  return false;
}

function normalizeChatToolReasoning(input) {
  const messages = asArray(input.messages);
  let changed = false;
  for (const raw of messages) {
    const message = asObject(raw);
    if (message.role !== 'assistant' || !asArray(message.tool_calls).length) continue;
    if (typeof message.reasoning_content === 'string' && message.reasoning_content.trim()) continue;
    let reasoning = typeof message.reasoning === 'string' ? message.reasoning : '';
    if (!reasoning.trim()) reasoning = TOOL_REASONING_PLACEHOLDER;
    message.reasoning_content = reasoning;
    changed = true;
  }
  return changed;
}

function normalizeAnthropicToolThinking(input) {
  const messages = asArray(input.messages);
  let changed = false;
  for (const raw of messages) {
    const message = asObject(raw);
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    if (!message.content.some((entry) => asString(asObject(entry).type) === 'tool_use')) continue;
    let hasThinking = false;
    message.content = message.content.map((entry) => {
      const item = asObject(entry);
      switch (asString(item.type)) {
        case 'thinking':
          hasThinking = true;
          if ('signature' in item) changed = true;
          const thinking = typeof item.thinking === 'string' ? item.thinking : '';
          if (!thinking.trim()) changed = true;
          return { ...item, thinking: thinking.trim() ? thinking : TOOL_REASONING_PLACEHOLDER, signature: undefined };
        case 'redacted_thinking':
          hasThinking = true;
          changed = true;
          return { type: 'thinking', thinking: REDACTED_THINKING_PLACEHOLDER };
        default:
          return entry;
      }
    });
    if (!hasThinking) {
      message.content = [{ type: 'thinking', thinking: TOOL_REASONING_PLACEHOLDER }, ...message.content];
      changed = true;
    }
  }
  return changed;
}

export function normalizeToolReasoningHistory(protocol, model, upstreamUrl, input) {
  const vendor = isReasoningVendor(model) || isReasoningVendor(upstreamUrl);
  if (protocol === CHAT) {
    if (!vendor && !requestEnablesReasoning(input)) return false;
    return normalizeChatToolReasoning(input);
  }
  if (protocol === ANTHROPIC) {
    if (!vendor) return false;
    return normalizeAnthropicToolThinking(input);
  }
  return false;
}

// prepareRequest is the single request preparation path for passthrough and
// transcoded requests alike.
export function prepareRequest(from, to, input, upstreamUrl) {
  const output = convertRequest(from, to, input);
  if (to === RESPONSES) output.max_output_tokens = floorResponsesMaxTokens(output.max_output_tokens);
  normalizeToolReasoningHistory(to, asString(output.model), upstreamUrl, output);
  return output;
}

function clientEffortExplicit(protocol, body) {
  switch (protocol) {
    case CHAT: {
      const effort = body.reasoning_effort;
      return typeof effort === 'string' && effort.trim() !== '';
    }
    case ANTHROPIC: {
      const nested = asObject(body.output_config).effort;
      if (typeof nested === 'string' && nested.trim()) return true;
      const effort = body.effort;
      return typeof effort === 'string' && effort.trim() !== '';
    }
    case RESPONSES: {
      const effort = asObject(body.reasoning).effort;
      return typeof effort === 'string' && effort.trim() !== '';
    }
    default:
      return false;
  }
}

function requestDisablesReasoning(protocol, body) {
  switch (protocol) {
    case CHAT:
      return reasoningDisabled(body.reasoning_effort) || reasoningDisabled(body.reasoning) || reasoningDisabled(body.thinking);
    case RESPONSES:
      return reasoningDisabled(asObject(body.reasoning).effort) || reasoningDisabled(body.reasoning_effort);
    case ANTHROPIC:
      return reasoningDisabled(body.thinking) || reasoningDisabled(asObject(body.output_config).effort) || reasoningDisabled(body.effort);
    default:
      return false;
  }
}

function applyAnthropicForcedEffort(body, effort, disable) {
  if (disable) {
    delete body.thinking;
    delete body.output_config;
    return;
  }
  body.output_config = { ...asObject(body.output_config), effort };
  const budget = budgetForEffort(effort);
  body.thinking = { ...asObject(body.thinking), type: 'enabled', budget_tokens: budget };
  const current = numberAt(body, 'max_tokens');
  if (current > 0 && current <= budget) body.max_tokens = budget + 4096;
}

// forcedEffort applies an operator-configured level to a prepared upstream body
// without replacing a level the client stated explicitly.
export function applyForcedEffort(protocol, body, effortValue) {
  if (!body) return;
  if (requestDisablesReasoning(protocol, body)) return;
  const effort = (effortValue ?? '').trim().toLowerCase();
  if (!['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'none'].includes(effort)) return;
  if (clientEffortExplicit(protocol, body)) return;
  const disable = effort === 'none';
  switch (protocol) {
    case CHAT:
      if (disable) delete body.reasoning_effort;
      else body.reasoning_effort = effort;
      break;
    case ANTHROPIC:
      applyAnthropicForcedEffort(body, effort, disable);
      break;
    case RESPONSES:
      if (disable) delete body.reasoning;
      else body.reasoning = { ...asObject(body.reasoning), effort };
      break;
    default:
      break;
  }
}
