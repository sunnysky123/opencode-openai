// Decoding of Chat/Responses and Anthropic content into bridge blocks, and
// encoding of bridge blocks back into each protocol's content shape.
import { asArray, asObject, asString, firstString, put } from '../util.mjs';
import { ConversionError, REDACTED_THINKING_PLACEHOLDER, asPrefix, block, schemaOrDefault } from './bridge.mjs';
import { randomId } from '../identity.mjs';

function decodeOpenAIBlocks(value, label = 'OpenAI content') {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return value ? [block('text', { text: value })] : [];
  const parts = Array.isArray(value) ? value : [value];
  const blocks = [];
  for (const raw of parts) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new ConversionError(`${label} block must be an object`);
    const part = raw;
    switch (asString(part.type)) {
      case 'text':
      case 'input_text':
      case 'output_text':
        blocks.push(block('text', { text: asString(part.text) }));
        break;
      case 'image_url': {
        const imageUrl = part.image_url;
        const url = typeof imageUrl === 'string' ? imageUrl : asString(asObject(imageUrl).url);
        blocks.push(block('image', { url }));
        break;
      }
      case 'input_image':
        blocks.push(block('image', { url: asString(part.image_url) }));
        break;
      case 'file':
      case 'input_file': {
        const file = asObject(part.file);
        blocks.push(block('file', {
          fileId: firstString(asString(part.file_id), asString(file.file_id)),
          filename: firstString(asString(part.filename), asString(file.filename)),
          mediaType: firstString(asString(part.media_type), asString(file.media_type)),
          data: firstString(asString(part.file_data), asString(file.file_data)),
        }));
        break;
      }
      default:
        throw new ConversionError(`unsupported OpenAI content block type "${asString(part.type)}"`);
    }
  }
  return blocks;
}

function decodeAnthropicBlocks(value, label = 'Anthropic content') {
  if (typeof value === 'string') return value ? [block('text', { text: value })] : [];
  if (value === undefined || value === null) return [];
  const parts = Array.isArray(value) ? value : [value];
  const blocks = [];
  for (const raw of parts) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new ConversionError(`${label} block must be an object`);
    const part = raw;
    switch (asString(part.type)) {
      case 'thinking':
        blocks.push(block('reasoning', { text: asString(part.thinking), signature: asString(part.signature) }));
        break;
      case 'redacted_thinking':
        blocks.push(block('reasoning', { encrypted: asString(part.data) }));
        break;
      case 'text':
        blocks.push(block('text', { text: asString(part.text) }));
        break;
      case 'image': {
        const source = asObject(part.source);
        if (asString(source.type) === 'url') blocks.push(block('image', { url: asString(source.url) }));
        else blocks.push(block('image', { mediaType: asString(source.media_type), data: asString(source.data) }));
        break;
      }
      case 'document': {
        const source = asObject(part.source);
        if (asString(source.type) === 'text') {
          blocks.push(block('text', { text: firstString(asString(source.data), asString(source.text)) }));
          break;
        }
        blocks.push(block('file', {
          url: asString(source.url),
          mediaType: asString(source.media_type),
          data: firstString(asString(source.data), asString(source.text)),
          filename: asString(part.title),
        }));
        break;
      }
      case 'tool_use':
        blocks.push(block('tool_call', { id: asString(part.id), name: asString(part.name), arguments: part.input ?? {} }));
        break;
      case 'tool_result':
        blocks.push(block('tool_result', { callId: asString(part.tool_use_id), result: part.content, isError: part.is_error === true }));
        break;
      default:
        throw new ConversionError(`unsupported Anthropic content block type "${asString(part.type)}"`);
    }
  }
  return blocks;
}

export function decodeChatReasoning(message) {
  let value = message.reasoning_content;
  if (value === undefined) value = message.reasoning;
  if (typeof value !== 'string') return [];
  return [block('reasoning', { text: value, signature: asString(message.reasoning_signature) })];
}

export function decodeResponsesReasoning(item) {
  let text = '';
  for (const raw of asArray(item.summary)) text += asString(asObject(raw).text);
  if (item.content !== undefined && item.content !== null) {
    for (const raw of asArray(item.content)) text += asString(asObject(raw).text);
  }
  const encrypted = asString(item.encrypted_content);
  if (!text && !encrypted) return [];
  return [block('reasoning', { id: asString(item.id), text, encrypted })];
}

export function encodeResponsesReasoning(item, completed) {
  const summary = item.text ? [{ type: 'summary_text', text: item.text }] : [];
  const out = { id: item.id || randomId('rs', 12), type: 'reasoning', summary };
  if (item.encrypted) out.encrypted_content = item.encrypted;
  if (completed) out.status = 'completed';
  return out;
}

export function encodeResponsesReasoningInput(item) {
  if (!item.id && !item.encrypted) return undefined;
  return encodeResponsesReasoning(item, false);
}

export function bridgeReasoningText(blocks) {
  if (!blocks.length) return undefined;
  let text = '';
  for (const item of blocks) {
    if (item.text) text += item.text;
    else if (item.encrypted) text += REDACTED_THINKING_PLACEHOLDER;
  }
  return text;
}

export function bridgeReasoningSignature(blocks) {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].signature) return blocks[i].signature;
  }
  return '';
}

export function encodeChatBlocks(blocks) {
  if (blocks.length === 1 && blocks[0].kind === 'text') return blocks[0].text;
  const parts = [];
  for (const item of blocks) {
    switch (item.kind) {
      case 'text':
        parts.push({ type: 'text', text: item.text });
        break;
      case 'image': {
        const url = item.url || (item.data ? `data:${item.mediaType};base64,${item.data}` : '');
        parts.push({ type: 'image_url', image_url: { url } });
        break;
      }
      case 'file': {
        const file = {};
        put(file, 'file_id', item.fileId);
        put(file, 'file_data', item.data);
        put(file, 'filename', item.filename);
        parts.push({ type: 'file', file });
        break;
      }
      default:
        break;
    }
  }
  return parts;
}

export function encodeAnthropicBlocks(blocks) {
  const parts = [];
  for (const item of blocks) {
    switch (item.kind) {
      case 'text':
        parts.push({ type: 'text', text: item.text });
        break;
      case 'image':
        if (item.url) parts.push({ type: 'image', source: { type: 'url', url: item.url } });
        else parts.push({ type: 'image', source: { type: 'base64', media_type: item.mediaType, data: item.data } });
        break;
      case 'file': {
        let source;
        if (item.url) source = { type: 'url', url: item.url };
        else if (item.data) source = { type: 'base64', media_type: item.mediaType || 'application/octet-stream', data: item.data };
        if (source) {
          const part = { type: 'document', source };
          put(part, 'title', item.filename);
          parts.push(part);
        }
        break;
      }
      case 'tool_call': {
        const input = item.arguments ?? parseJsonOrString(item.argumentsJson);
        parts.push({ type: 'tool_use', id: item.id, name: item.name, input });
        break;
      }
      case 'tool_result': {
        let content = item.result;
        if (Array.isArray(content) && content.every((entry) => entry && typeof entry === 'object' && 'kind' in entry)) content = encodeAnthropicBlocks(content);
        parts.push({ type: 'tool_result', tool_use_id: item.callId, content, is_error: item.isError === true });
        break;
      }
      case 'reasoning':
        if (item.encrypted) parts.push({ type: 'redacted_thinking', data: item.encrypted });
        else parts.push({ type: 'thinking', thinking: item.text, signature: item.signature ?? '' });
        break;
      default:
        break;
    }
  }
  return parts;
}

export function parseJsonOrString(text) {
  if (text === undefined || text === null || text === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function bridgeArgumentsJson(item) {
  if (item.argumentsJson !== undefined && item.argumentsJson !== '') return item.argumentsJson;
  if (item.arguments === undefined || item.arguments === null) return '{}';
  try {
    return JSON.stringify(item.arguments);
  } catch {
    return '{}';
  }
}

export function bridgeToolResultContent(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length && value.every((part) => ['text', 'input_text', 'output_text'].includes(asString(asObject(part).type)))) {
    return value.map((part) => asString(part.text)).join('');
  }
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

// decodeToolImages extracts images from a tool result so they can be sent as
// user attachments on protocols that cannot carry them inside a tool message.
export function decodeToolImages(protocol, result) {
  if (protocol === 'chat') return result;
  if (!Array.isArray(result)) return result;
  const images = [];
  const rest = [];
  for (const raw of result) {
    const part = asObject(raw);
    if (protocol === 'anthropic' && part.type === 'image') {
      const source = asObject(part.source);
      images.push(source.type === 'url' ? block('image', { url: asString(source.url) }) : block('image', { mediaType: asString(source.media_type), data: asString(source.data) }));
    } else if (protocol === 'responses' && part.type === 'input_image') {
      images.push(block('image', { url: asString(part.image_url) }));
    } else {
      rest.push(raw);
    }
  }
  if (!images.length) return result;
  const blocks = [...images];
  if (rest.length) blocks.push(block('text', { text: bridgeToolResultContent(rest) }));
  return blocks;}

export function toolResultTextAndImages(result) {
  if (Array.isArray(result) && result.length && result.every((entry) => entry && typeof entry === 'object' && 'kind' in entry)) {
    const images = result.filter((entry) => entry.kind === 'image');
    const text = result.filter((entry) => entry.kind === 'text').map((entry) => entry.text).join('');
    return [text, images];
  }
  return [bridgeToolResultContent(result), []];
}

export function decodeChatToolChoice(value) {
  if (typeof value === 'string') return { mode: value, name: '' };
  const choice = asObject(value);
  if (asString(choice.type) === 'function') return { mode: 'named', name: asString(asObject(choice.function).name) };
  return { mode: '', name: '' };
}

export function decodeResponsesToolChoice(value) {
  if (typeof value === 'string') return { mode: value, name: '' };
  const choice = asObject(value);
  if (asString(choice.type) === 'function') return { mode: 'named', name: asString(choice.name) };
  return { mode: '', name: '' };
}

export function decodeAnthropicToolChoice(value) {
  if (typeof value === 'string') {
    const mode = value === 'required' ? 'any' : value;
    return decodeAnthropicToolChoice({ type: mode });
  }
  const choice = asObject(value);
  switch (asString(choice.type)) {
    case 'auto':
      return { mode: 'auto', name: '' };
    case 'none':
      return { mode: 'none', name: '' };
    case 'any':
      return { mode: 'required', name: '' };
    case 'tool':
      return { mode: 'named', name: asString(choice.name) };
    default:
      return { mode: '', name: '' };
  }
}

export function encodeChatToolChoice(choice) {
  switch (choice.mode) {
    case 'named':
      return { type: 'function', function: { name: choice.name } };
    case 'auto':
    case 'none':
    case 'required':
      return choice.mode;
    default:
      return undefined;
  }
}

export function encodeResponsesToolChoice(choice) {
  switch (choice.mode) {
    case 'named':
      return { type: 'function', name: choice.name };
    case 'auto':
    case 'none':
    case 'required':
      return choice.mode;
    default:
      return undefined;
  }
}

export function encodeAnthropicToolChoice(choice) {
  switch (choice.mode) {
    case 'named':
      return { type: 'tool', name: choice.name };
    case 'required':
      return { type: 'any' };
    case 'auto':
      return { type: 'auto' };
    default:
      return undefined;
  }
}

export { decodeOpenAIBlocks, decodeAnthropicBlocks, schemaOrDefault, asPrefix };
