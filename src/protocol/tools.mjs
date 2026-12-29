// Client-to-wire tool renames for shaped free-tier requests. Every client
// tool is renamed to an opaque "mcp_<digest>" wire name so no client vocabulary
// reaches the upstream; the registry restores the client names in responses.
import { sha256Hex } from '../util.mjs';

export const CLIENT_TOOL_PREFIX = 'mcp_';
const DIGEST_LENGTH = 12;
const WIRE_NAME_LIMIT = 64;
const SEPARATORS = /[-_. \t\r\n]/g;

export function foldToolName(name) {
  return name.toLowerCase().replace(SEPARATORS, '');
}

export function clientToolWireName(name, used) {
  const digest = sha256Hex(name).slice(0, DIGEST_LENGTH);
  const base = CLIENT_TOOL_PREFIX + digest.slice(0, WIRE_NAME_LIMIT - CLIENT_TOOL_PREFIX.length);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let suffix = 2; ; suffix++) {
    const tag = `_${suffix}`;
    const cut = Math.min(base.length, WIRE_NAME_LIMIT - tag.length);
    const candidate = base.slice(0, cut) + tag;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

export class ToolRenames {
  constructor() {
    this.toWire = new Map();
    this.toClient = new Map();
    this.official = new Map();
    this.byCase = new Map();
    this.byShape = new Map();
  }

  get empty() {
    return this.toWire.size === 0;
  }

  get count() {
    return this.toWire.size;
  }

  wire(client) {
    return this.toWire.get(client);
  }

  client(wire) {
    return this.toClient.get(wire);
  }

  bindOfficial(official, client) {
    if (official && client && !this.official.has(official)) this.official.set(official, client);
  }

  officialClient(official) {
    return this.official.get(official);
  }

  bindFolded(map, key, client) {
    if (!key) return;
    if (map.has(key)) {
      if (map.get(key) !== client) map.set(key, '');
      return;
    }
    map.set(key, client);
  }

  add(client, wire) {
    if (!client || !wire || client === wire) return;
    const existing = this.toWire.get(client);
    if (existing !== undefined && existing !== wire) return;
    if (this.toClient.has(wire)) return;
    this.toWire.set(client, wire);
    this.toClient.set(wire, client);
    this.bindFolded(this.byCase, client.toLowerCase(), client);
    this.bindFolded(this.byShape, foldToolName(client), client);
  }

  hasLongerPrefix(prefix) {
    for (const wire of this.toClient.keys()) {
      if (wire.length > prefix.length && wire.startsWith(prefix)) return true;
    }
    return false;
  }

  // resolve maps an upstream-reported name back to the client's declared name.
  resolve(wire) {
    if (!wire) return [wire, false];
    const exact = this.toClient.get(wire);
    if (exact !== undefined) return [exact, exact !== wire];
    const official = this.official.get(wire);
    if (official !== undefined) return [official, official !== wire];
    let client = wire;
    if (wire.startsWith(CLIENT_TOOL_PREFIX) && wire.length > CLIENT_TOOL_PREFIX.length) client = wire.slice(CLIENT_TOOL_PREFIX.length);
    if (this.toWire.has(client)) return [client, client !== wire];
    const byCase = this.byCase.get(client.toLowerCase());
    if (byCase !== undefined) {
      if (byCase) return [byCase, byCase !== wire];
      return [client, client !== wire];
    }
    const byShape = this.byShape.get(foldToolName(client));
    if (byShape) return [byShape, byShape !== wire];
    return [client, client !== wire];
  }

  restore(wire) {
    return this.resolve(wire)[0];
  }
}

const TOOL_MARKERS = [CLIENT_TOOL_PREFIX, '"tool_calls"', '"function_call"', '"custom_tool_call"', '"tool_use"', '"server_tool_use"'];

function mayCarryToolName(text) {
  return TOOL_MARKERS.some((marker) => text.includes(marker));
}

function renameItem(item, renames) {
  if (!item || typeof item.name !== 'string') return false;
  const [client, changed] = renames.resolve(item.name);
  if (!changed) return false;
  item.name = client;
  return true;
}

function renameInMap(payload, protocol, renames) {
  let changed = false;
  const renameContainer = (container) => {
    if (container && typeof container.name === 'string') {
      const [client, did] = renames.resolve(container.name);
      if (did) {
        container.name = client;
        changed = true;
      }
    }
  };
  switch (protocol) {
    case 'chat':
      for (const raw of payload.choices ?? []) {
        const choice = raw ?? {};
        for (const key of ['message', 'delta']) {
          const container = choice[key];
          for (const rawCall of container?.tool_calls ?? []) {
            if (rawCall?.function) renameContainer(rawCall.function);
          }
          if (container?.function_call) renameContainer(container.function_call);
        }
      }
      break;
    case 'responses':
      if (renameItem(payload.item, renames) && ['function_call', 'custom_tool_call'].includes(payload.item.type)) changed = true;
      for (const raw of payload.output ?? []) {
        if (['function_call', 'custom_tool_call'].includes(raw?.type) && renameItem(raw, renames)) changed = true;
      }
      for (const raw of payload.response?.output ?? []) {
        if (['function_call', 'custom_tool_call'].includes(raw?.type) && renameItem(raw, renames)) changed = true;
      }
      break;
    case 'anthropic':
      if (payload.content_block?.type === 'tool_use' && renameItem(payload.content_block, renames)) changed = true;
      for (const raw of payload.content ?? []) {
        if (raw?.type === 'tool_use' && renameItem(raw, renames)) changed = true;
      }
      break;
    default:
  }
  return changed;
}

// renameResponseTool rewrites aliased tool names in a JSON response or SSE data
// object back to the client's names.
export function renameResponseTool(text, protocol, renames) {
  if (!renames || renames.empty || !text || !mayCarryToolName(text)) return text;
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return text;
  }
  if (!renameInMap(payload, protocol, renames)) return text;
  return JSON.stringify(payload);
}

// renameChatStreamFrame rewrites tool names in one Chat chunk, reassembling a
// name split across chunks by holding back a fragment that is still a prefix
// of a known wire name.
export class ChatStreamRenamer {
  constructor(renames) {
    this.renames = renames;
    this.states = new Map();
  }

  state(key) {
    let state = this.states.get(key);
    if (!state) {
      state = { decided: false, renamed: false, pending: '' };
      this.states.set(key, state);
    }
    return state;
  }

  applyNameFragment(function_, state, fragment) {
    if (state.decided) {
      if (!state.renamed) return false;
      if ('name' in function_) {
        delete function_.name;
        return true;
      }
      return false;
    }
    state.pending = mergeName(state.pending, fragment);
    const client = this.renames.client(state.pending);
    if (client !== undefined) {
      function_.name = client;
      state.decided = true;
      state.renamed = true;
      return true;
    }
    if (this.renames.hasLongerPrefix(state.pending)) {
      delete function_.name;
      return true;
    }
    const [resolved, renamed] = this.renames.resolve(state.pending);
    function_.name = resolved;
    state.decided = true;
    state.renamed = renamed;
    return true;
  }

  rewrite(raw) {
    if (!raw.includes('"tool_calls"') && !raw.includes('"finish_reason"')) return raw;
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return raw;
    }
    let changed = false;
    (payload.choices ?? []).forEach((choice, position) => {
      const choiceIndex = choice.index ?? position;
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
        for (const [key, state] of this.states) {
          if (key.startsWith(`${choiceIndex}:`) && !state.decided && state.pending) {
            const [resolved, renamed] = this.renames.resolve(state.pending);
            state.decided = true;
            state.renamed = renamed;
            if (renamed) changed = true;
          }
        }
      }
      (choice.delta?.tool_calls ?? []).forEach((call, index) => {
        const key = `${choiceIndex}:${call.index ?? index}`;
        const state = this.state(key);
        const fn = call.function ?? {};
        if (typeof fn.name === 'string' && fn.name) {
          call.function = fn;
          if (this.applyNameFragment(fn, state, fn.name)) changed = true;
        }
      });
    });
    return changed ? JSON.stringify(payload) : raw;
  }
}

function mergeName(current, fragment) {
  if (!current || fragment === current) return fragment;
  if (fragment.startsWith(current)) return fragment;
  return current + fragment;
}

export function mergeToolName(current, fragment) {
  return mergeName(current, fragment);
}
