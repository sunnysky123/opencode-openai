// Protocol names and the shared, protocol-neutral bridge model that every
// request, response and stream conversion passes through.
export const CHAT = 'chat';
export const RESPONSES = 'responses';
export const ANTHROPIC = 'anthropic';
export const SYSTEM_ONE = 'systemone';

export const PROTOCOL_PATHS = {
  [RESPONSES]: '/v1/responses',
  [ANTHROPIC]: '/v1/messages',
  [SYSTEM_ONE]: '/v1/systemone',
  [CHAT]: '/v1/chat/completions',
};

export function isProtocol(value) {
  return value === CHAT || value === RESPONSES || value === ANTHROPIC || value === SYSTEM_ONE;
}

export function protocolPath(protocol) {
  return PROTOCOL_PATHS[protocol] ?? PROTOCOL_PATHS[CHAT];
}

export function isMessageProtocol(protocol) {
  return protocol === CHAT || protocol === RESPONSES || protocol === ANTHROPIC;
}

export const TOOL_REASONING_PLACEHOLDER = 'tool call';
export const REDACTED_THINKING_PLACEHOLDER = '[redacted thinking]';
const REASONING_VENDOR_HINTS = ['moonshot', 'kimi', 'deepseek', 'mimo', 'xiaomimimo'];

export function isReasoningVendor(value) {
  const lower = (value ?? '').toLowerCase();
  return REASONING_VENDOR_HINTS.some((hint) => lower.includes(hint));
}

// block creates a bridge content block. Only the fields a kind uses are set.
export function block(kind, fields = {}) {
  return { kind, ...fields };
}

export function isToolStop(stop) {
  return stop === 'tool_calls' || stop === 'tool_use' || stop === 'function_call';
}

export function usableToolBlocks(tools) {
  return tools.filter((tool) => tool.name?.trim() !== '' && tool.name !== undefined);
}

export function emptyUsage() {
  return { input: 0, output: 0, total: 0, cached: 0, cacheCreation: 0, reasoning: 0 };
}

// mergeUsage folds a usage report into an accumulator: a non-zero field
// replaces the stored one and Total keeps the larger of the two.
export function mergeUsage(destination, source) {
  if (!source) return destination;
  for (const key of ['input', 'output', 'cached', 'cacheCreation', 'reasoning']) {
    if (source[key]) destination[key] = source[key];
  }
  if (source.total) destination.total = Math.max(destination.total, source.total);
  destination.total = Math.max(destination.total, destination.input + destination.output);
  return destination;
}

export class ConversionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConversionError';
  }
}

export class StreamFailure extends Error {
  constructor(message, type = 'upstream_error') {
    super(message);
    this.name = 'StreamFailure';
    this.type = type;
  }
}

// asPrefix maps an upstream id onto the target protocol's id style.
export function asPrefix(id, prefix) {
  if (id.startsWith(`${prefix}_`)) return id;
  for (const current of ['chatcmpl_', 'resp_', 'msg_']) {
    if (id.startsWith(current)) id = id.slice(current.length);
  }
  return `${prefix}_${id}`;
}

export function bridgeBlocksText(blocks) {
  return blocks.filter((item) => item.kind === 'text').map((item) => item.text).join('');
}

export function schemaOrDefault(schema) {
  return schema ?? { type: 'object', properties: {} };
}

// numericValue reads a JSON number as an int, truncating fractions.
export function numericValue(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
}

function explicitEffort(object) {
  for (const key of ['effort', 'reasoning_effort']) {
    if (!(key in object)) continue;
    const effort = normalizeEffortValue(object[key]);
    if (effort !== undefined) return effort;
  }
  return undefined;
}

function normalizeEffortValue(value) {
  if (typeof value !== 'string') return undefined;
  const lower = value.trim().toLowerCase();
  if (lower === 'none' || lower === 'disabled') return 'none';
  if (lower === '') return undefined;
  return value;
}

export function budgetForEffort(value) {
  switch ((value ?? '').trim().toLowerCase()) {
    case 'minimal':
    case 'low':
      return 1024;
    case 'medium':
      return 4096;
    case 'high':
      return 8192;
    case 'xhigh':
      return 16384;
    case 'max':
      return 32768;
    default:
      return 4096;
  }
}

export function effortForThinkingBudget(budget) {
  if (budget <= 0) return 'high';
  if (budget >= 32768) return 'max';
  if (budget >= 16384) return 'xhigh';
  if (budget > 2048) return 'medium';
  return 'low';
}

function thinkingFor(effort, budget) {
  return { type: 'enabled', budget_tokens: budget > 0 ? budget : budgetForEffort(effort) };
}

// reasoningEffort projects a bridge reasoning value onto an OpenAI effort.
export function reasoningEffort(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (value.type === 'disabled') return 'none';
    const stated = explicitEffort(value);
    if (stated !== undefined) return stated;
    if (value.type === 'enabled' || value.type === 'adaptive') return effortForThinkingBudget(numericValue(value.budget_tokens));
    const fromType = normalizeEffortValue(value.type);
    return fromType !== undefined ? fromType : value.type;
  }
  const effort = normalizeEffortValue(value);
  if (effort !== undefined) return effort;
  return value;
}

export function reasoningDisabled(value) {
  return reasoningEffort(value) === 'none';
}

export function reasoningBudget(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 0;
  const budget = numericValue(value.budget_tokens);
  if (budget > 0) return budget;
  if (explicitEffort(value) === undefined) return 0;
  return numericValue(value.reasoning_budget_tokens);
}

export function withReasoningBudget(value, budget) {
  if (budget <= 0) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) return { ...value, budget_tokens: budget };
  return { budget_tokens: budget, effort: value };
}

// anthropicThinking maps a bridge reasoning value back onto Anthropic's
// thinking block plus output_config.effort.
export function anthropicThinking(value) {
  if (value === undefined || value === null) return [undefined, undefined];
  if (reasoningDisabled(value)) return [{ type: 'disabled' }, undefined];
  let budget = 0;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const kind = value.type;
    budget = numericValue(value.budget_tokens);
    const stated = explicitEffort(value);
    if (stated !== undefined) {
      if (stated === 'none') return [undefined, undefined];
      return [thinkingFor(stated, budget), { effort: stated }];
    }
    if (kind === 'disabled') return [undefined, undefined];
    if (kind === 'enabled' || kind === 'adaptive') {
      const effort = effortForThinkingBudget(budget);
      return [thinkingFor(effort, budget), { effort }];
    }
    const fromType = normalizeEffortValue(value.type);
    if (fromType !== undefined) {
      if (fromType === 'none') return [undefined, undefined];
      return [thinkingFor(fromType, budget), { effort: fromType }];
    }
    if (budget > 0) {
      const effort = effortForThinkingBudget(budget);
      return [thinkingFor(effort, budget), { effort }];
    }
    value = value.type;
  }
  const effort = normalizeEffortValue(value);
  if (effort === undefined) {
    if (typeof value === 'number') {
      if (value <= 0) return [undefined, undefined];
      return [thinkingFor(effortForThinkingBudget(value), value), { effort: effortForThinkingBudget(value) }];
    }
    return [undefined, undefined];
  }
  if (effort === 'none') return [undefined, undefined];
  return [thinkingFor(effort, budget), { effort }];
}

// responsesReasoning builds the Responses "reasoning" object from a bridge value.
export function responsesReasoning(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (reasoningDisabled(value)) return { effort: 'none' };
    const effort = reasoningEffort(value);
    if (effort !== undefined && effort !== null) {
      if (typeof effort === 'string') return { effort };
      return effort;
    }
    return value;
  }
  if (typeof value === 'string') {
    const effort = normalizeEffortValue(value);
    if (effort === undefined) return { effort: value };
    if (effort === 'none') return undefined;
    return { effort };
  }
  return value;
}
