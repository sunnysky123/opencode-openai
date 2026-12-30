// Free-model request shaping: the upstream free tier only serves agent-shaped
// streaming requests that carry the official CLI system prompt and tool set —
// on every lane, including the Zen key lane. This module injects the prompt,
// renames client tools to opaque wire names, appends the official tools, and
// the registry restores client names in responses. Paid models pass through
// untouched.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asArray, asObject, asString, firstString, stableJson } from '../util.mjs';
import { ANTHROPIC, CHAT, RESPONSES, SYSTEM_ONE, protocolPath } from '../protocol/bridge.mjs';
import { CLIENT_TOOL_PREFIX, ToolRenames, clientToolWireName } from '../protocol/tools.mjs';
import { V1_BUN_VERSION, V1_CLIENT_VERSION, V2_CLIENT_VERSION } from '../models.mjs';

export { V1_BUN_VERSION, V1_CLIENT_VERSION, V2_CLIENT_VERSION };

const here = path.dirname(fileURLToPath(import.meta.url));
export const OPENCODE_PROMPT_V1 = fs.readFileSync(path.join(here, 'assets', 'opencode_prompt_v1.txt'), 'utf8');
export const OPENCODE_PROMPT_V2 = fs.readFileSync(path.join(here, 'assets', 'opencode_prompt_v2.txt'), 'utf8');
const TOOLS_V2_RAW = JSON.parse(fs.readFileSync(path.join(here, 'assets', 'opencode_tools.json'), 'utf8'));
const TOOLS_V1_RAW = JSON.parse(fs.readFileSync(path.join(here, 'assets', 'opencode_tools_v1.json'), 'utf8'));

export const PROMPT_MARKER = 'You are opencode, an interactive CLI tool';
export const V2_COMPLETION_LIMIT = 32000;

const OPENCODE_SKILLS = `Skills provide specialized instructions and workflows for specific tasks.
Use the skill tool to load a skill when a task matches its description.
<available_skills>
  <skill>
    <name>customize-opencode</name>
    <description>Use ONLY when the user is editing or creating opencode's own configuration: opencode.json, opencode.jsonc, files under .opencode/, or files under ~/.config/opencode/. Also use when creating or fixing opencode agents, subagents, skills, plugins, MCP servers, or permission rules. Do not use for the user's own application code, or for any project that is not configuring opencode itself.</description>
    <location>&lt;built-in&gt;</location>
  </skill>
</available_skills>`;

const V2_TOOL_ORDER = ['edit', 'execute', 'glob', 'grep', 'question', 'read', 'shell', 'skill', 'subagent', 'webfetch', 'websearch', 'write', 'patch'];
const TOOLS_V2 = TOOLS_V2_RAW;
const TOOLS_V1 = new Map();
for (const entry of TOOLS_V1_RAW) {
  const name = asString(entry?.function?.name);
  if (name) TOOLS_V1.set(name, { description: asString(entry.function.description), parameters: entry.function.parameters });
}
const V1_TOOL_ORDER = [...TOOLS_V1.keys()];

export function officialToolNames(v1) {
  return v1 ? V1_TOOL_ORDER : V2_TOOL_ORDER;
}

export function officialToolCandidates(officialName) {
  switch (officialName.toLowerCase()) {
    case 'bash':
    case 'shell':
      return ['Bash'];
    case 'edit':
      return ['Edit'];
    case 'glob':
      return ['Glob'];
    case 'grep':
      return ['Grep'];
    case 'question':
      return ['AskUserQuestion'];
    case 'read':
      return ['Read'];
    case 'skill':
      return ['Skill'];
    case 'subagent':
    case 'task':
      return ['Agent', 'Task', 'Subagent'];
    case 'todowrite':
      return ['TodoWrite'];
    case 'webfetch':
      return ['WebFetch'];
    case 'websearch':
      return ['WebSearch'];
    case 'write':
      return ['Write'];
    case 'patch':
      return ['Patch'];
    default:
      return [];
  }
}

function v2ShellDescription(base, platform) {
  switch (platform) {
    case 'win32':
    case 'windows':
      return base.replace('on Linux using bash', 'on Windows using powershell');
    case 'darwin':
      return base.replace('on Linux using bash', 'on macOS using bash');
    case 'linux':
      return base;
    default:
      return base.replace('on Linux using bash', "in the client's shell environment");
  }
}

function v1BashDescription(base, platform) {
  switch (platform) {
    case 'win32':
    case 'windows':
      return base.replace('Executes a given bash command', 'Executes a given shell command').replace('OS: linux, Shell: bash', 'OS: windows, Shell: powershell');
    case 'darwin':
      return base.replace('OS: linux, Shell: bash', 'OS: darwin, Shell: bash');
    case 'linux':
      return base;
    default:
      return base.replace('Executes a given bash command', 'Executes a given shell command').replace('OS: linux, Shell: bash', 'OS: unknown, Shell: unknown');
  }
}

function officialTool(protocol, name, v1, platform) {
  let description = `Agent tool ${name}`;
  let parameters = { type: 'object', properties: {} };
  const definition = v1 ? TOOLS_V1.get(name) : TOOLS_V2[name];
  if (definition) {
    description = definition.description ?? description;
    if (definition.parameters) parameters = definition.parameters;
  }
  if (v1) {
    if (name === 'bash') description = v1BashDescription(description, platform);
  } else if (name === 'shell') {
    description = v2ShellDescription(description, platform);
  }
  switch (protocol) {
    case CHAT: {
      const fn = { name, description, parameters };
      if (!v1) fn.strict = false;
      return { type: 'function', function: fn };
    }
    case ANTHROPIC:
      return { name, description, input_schema: parameters };
    default:
      return { type: 'function', name, description, parameters };
  }
}

export function officialToolset(protocol, v1, platform) {
  return officialToolNames(v1).map((name) => officialTool(protocol, name, v1, platform));
}

function renamableToolName(protocol, entry) {
  switch (protocol) {
    case CHAT: {
      const name = asString(asObject(entry.function).name);
      return name ? name : '';
    }
    case RESPONSES: {
      const type = asString(entry.type);
      if (!['', 'function', 'custom'].includes(type)) return '';
      return asString(entry.name);
    }
    default: {
      const type = asString(entry.type);
      if (!['', 'custom'].includes(type)) return '';
      return asString(entry.name);
    }
  }
}

function setToolName(protocol, entry, name) {
  if (protocol === CHAT) {
    if (entry.function) entry.function.name = name;
    return;
  }
  entry.name = name;
}

function legacyParameters(entry) {
  return entry.parameters ?? { type: 'object', properties: {} };
}

function convertLegacyFunctions(entries, protocol) {
  const out = [];
  for (const raw of entries) {
    const entry = asObject(raw);
    const name = asString(entry.name);
    if (!name) continue;
    if (protocol === CHAT) {
      const fn = { name, description: asString(entry.description), parameters: legacyParameters(entry) };
      if ('strict' in entry) fn.strict = entry.strict;
      out.push({ type: 'function', function: fn });
    } else {
      const tool = { type: 'function', name, description: asString(entry.description), parameters: legacyParameters(entry) };
      if ('strict' in entry) tool.strict = entry.strict;
      out.push(tool);
    }
  }
  return out;
}

function clientWireName(renames, used, client) {
  const existing = renames.wire(client);
  if (existing) return existing;
  const wire = clientToolWireName(client, used);
  renames.add(client, wire);
  return wire;
}

function bindOfficialAliases(renames, declaredNames, officialNames) {
  for (const official of officialNames) {
    const candidates = officialToolCandidates(official);
    for (const declared of declaredNames) {
      if (!renames.wire(declared)) continue;
      for (const candidate of candidates) {
        const [match] = renames.resolve(candidate);
        if (match === declared) {
          renames.bindOfficial(official, declared);
          break;
        }
      }
      if (renames.officialClient(official)) break;
    }
  }
}

function historyToolWireName(name, declared, renames, laneOfficial) {
  if (declared[name]) return declared[name];
  if (renames.client(name) !== undefined) return name;
  if (laneOfficial.has(name)) {
    let client = renames.officialClient(name);
    if (!client) [, client] = renames.resolve(name);
    if (declared[client]) return declared[client];
    return renames.wire(client) ?? '';
  }
  const [client] = renames.resolve(name);
  return declared[client] ?? '';
}

function chatMessageHasContent(message) {
  for (const key of ['content', 'reasoning_content', 'reasoning']) {
    const value = message[key];
    if (typeof value === 'string') {
      if (value) return true;
    } else if (Array.isArray(value)) {
      if (value.length) return true;
    } else if (value && typeof value === 'object') {
      if (Object.keys(value).length) return true;
    } else if (value !== undefined && value !== null) {
      return true;
    }
  }
  return false;
}

function sanitizeToolHistory(payload, protocol, declared, renames, laneOfficial) {
  const dropped = new Set();
  switch (protocol) {
    case ANTHROPIC: {
      const messages = asArray(payload.messages);
      for (const raw of messages) {
        for (const block of asArray(asObject(raw).content)) {
          if (asString(asObject(block).type) !== 'tool_use') continue;
          const wire = historyToolWireName(asString(block.name), declared, renames, laneOfficial);
          if (wire) block.name = wire;
          else if (asString(block.id)) dropped.add(asString(block.id));
        }
      }
      const kept = [];
      for (const raw of messages) {
        const message = asObject(raw);
        if (!Array.isArray(message.content)) {
          kept.push(raw);
          continue;
        }
        const content = message.content.filter((block) => {
          const type = asString(asObject(block).type);
          if (type === 'tool_use') return !!historyToolWireName(asString(block.name), declared, renames, laneOfficial);
          if (type === 'tool_result') return !dropped.has(asString(block.tool_use_id));
          return true;
        });
        if (!content.length) continue;
        message.content = content;
        kept.push(raw);
      }
      payload.messages = kept;
      break;
    }
    case CHAT: {
      const messages = asArray(payload.messages);
      const dropEmpty = new Set();
      messages.forEach((raw, index) => {
        const message = asObject(raw);
        if (!Array.isArray(message.tool_calls)) return;
        const kept = [];
        for (const rawCall of message.tool_calls) {
          const fn = asObject(asObject(rawCall).function);
          const wire = historyToolWireName(asString(fn.name), declared, renames, laneOfficial);
          if (wire) {
            fn.name = wire;
            if (rawCall.function) rawCall.function = fn;
            kept.push(rawCall);
          } else if (asString(rawCall.id)) dropped.add(asString(rawCall.id));
        }
        if (!kept.length) {
          delete message.tool_calls;
          dropEmpty.add(index);
        } else {
          message.tool_calls = kept;
        }
      });
      payload.messages = messages.filter((raw, index) => {
        const message = asObject(raw);
        if (asString(message.role) === 'tool' && dropped.has(asString(message.tool_call_id))) return false;
        if (dropEmpty.has(index) && !chatMessageHasContent(message)) return false;
        return true;
      });
      break;
    }
    case RESPONSES: {
      const items = asArray(payload.input);
      for (const raw of items) {
        const item = asObject(raw);
        if (!['function_call', 'custom_tool_call'].includes(asString(item.type))) continue;
        const wire = historyToolWireName(asString(item.name), declared, renames, laneOfficial);
        if (wire) item.name = wire;
        else if (firstString(asString(item.call_id), asString(item.id))) dropped.add(firstString(asString(item.call_id), asString(item.id)));
      }
      payload.input = items.filter((raw) => {
        const item = asObject(raw);
        const type = asString(item.type);
        if (type === 'function_call_output' && dropped.has(asString(item.call_id))) return false;
        if (type === 'function_call' || type === 'custom_tool_call') return !!historyToolWireName(asString(item.name), declared, renames, laneOfficial);
        return true;
      });
      break;
    }
    default:
  }
  const choice = asObject(payload.tool_choice);
  const kind = asString(choice.type);
  if (!['tool', 'function', 'custom'].includes(kind)) return;
  const target = protocol === CHAT ? asObject(choice.function) : choice;
  const name = asString(target.name);
  if (!name) return;
  const wire = historyToolWireName(name, declared, renames, laneOfficial);
  if (!wire) {
    delete payload.tool_choice;
    return;
  }
  target.name = wire;
}

function rewriteToolReferences(payload, protocol, renames) {
  if (renames.empty) return;
  const rename = (container) => {
    if (!container || typeof container.name !== 'string') return;
    const wire = renames.wire(container.name);
    if (wire) container.name = wire;
  };
  switch (protocol) {
    case CHAT: {
      const choice = asObject(payload.tool_choice);
      if (choice.function) rename(choice.function);
      else rename(choice);
      rename(asObject(payload.function_call));
      for (const raw of asArray(payload.messages)) {
        const message = asObject(raw);
        rename(asObject(message.function_call));
        for (const rawCall of asArray(message.tool_calls)) rename(asObject(asObject(rawCall).function));
      }
      break;
    }
    case RESPONSES:
      rename(asObject(payload.tool_choice));
      for (const raw of asArray(asObject(payload.tool_choice).allowed_tools)) rename(asObject(raw));
      for (const raw of asArray(payload.input)) {
        if (['function_call', 'custom_tool_call'].includes(asString(asObject(raw).type))) rename(raw);
      }
      break;
    case ANTHROPIC:
      rename(asObject(payload.tool_choice));
      for (const raw of asArray(payload.messages)) {
        for (const block of asArray(asObject(raw).content)) {
          if (asString(asObject(block).type) === 'tool_use') rename(block);
        }
      }
      break;
    default:
  }
}

// renameAndCompleteTools makes the tool list read as an official CLI session
// and returns the registry that restores the client names in responses.
export function renameAndCompleteTools(payload, protocol, v1, platform) {
  if (![CHAT, RESPONSES, ANTHROPIC].includes(protocol)) return [null, false];
  const renames = new ToolRenames();
  const used = new Set();
  let items = Array.isArray(payload.tools) ? payload.tools : [];
  const declaredNames = [];
  for (const raw of items) {
    const name = renamableToolName(protocol, asObject(raw));
    if (name) declaredNames.push(name);
  }
  if (protocol === CHAT || protocol === RESPONSES) {
    if (Array.isArray(payload.functions)) {
      for (const raw of payload.functions) {
        const name = asString(asObject(raw).name);
        if (name) declaredNames.push(name);
      }
      items = [...items, ...convertLegacyFunctions(payload.functions, protocol)];
      delete payload.functions;
    }
  }
  const shaped = [];
  for (const raw of items) {
    const entry = asObject(raw);
    const name = renamableToolName(protocol, entry);
    if (!name) {
      shaped.push(raw);
      continue;
    }
    const wire = clientWireName(renames, used, name);
    if (wire !== name) setToolName(protocol, entry, wire);
    const descriptionTarget = protocol === CHAT ? asObject(entry.function) : entry;
    if (typeof descriptionTarget.description === 'string') descriptionTarget.description = descriptionTarget.description.replaceAll(' ', '\u00a0');
    shaped.push(entry);
  }
  shaped.push(...officialToolset(protocol, v1, platform));
  payload.tools = shaped;
  const officialNames = officialToolNames(v1);
  bindOfficialAliases(renames, declaredNames, officialNames);
  const declared = {};
  for (const name of declaredNames) {
    const wire = renames.wire(name);
    if (wire) declared[name] = wire;
  }
  sanitizeToolHistory(payload, protocol, declared, renames, new Set(officialNames));
  rewriteToolReferences(payload, protocol, renames);
  return [renames, true];
}

function textFragments(value) {
  if (typeof value === 'string') return value.trim() ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(textFragments);
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return textFragments(value.text);
    if (value.content !== undefined) return textFragments(value.content);
  }
  return [];
}

function carriesOpenCodePrompt(value) {
  return textFragments(value).some((part) => part.includes(PROMPT_MARKER));
}

export function opencodeEnvironment(model, environment) {
  const apiModel = asString(model).replace(/^opencode\//, '').trim() || 'unknown';
  const env = asObject(environment);
  const directory = env.working_directory || 'unknown';
  const workspace = env.workspace_root || 'unknown';
  const platform = env.platform || 'unknown';
  const gitRepo = env.is_git_repo === undefined ? 'unknown' : env.is_git_repo ? 'yes' : 'no';
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const now = new Date();
  const date = `${days[now.getUTCDay()]} ${months[now.getUTCMonth()]} ${String(now.getUTCDate()).padStart(2, '0')} ${now.getUTCFullYear()}`;
  return [
    `You are powered by the model named ${apiModel}. The exact model ID is opencode/${apiModel}`,
    'Here is some useful information about the environment you are running in:',
    '<env>',
    `  Working directory: ${directory}`,
    `  Workspace root folder: ${workspace}`,
    `  Is directory a git repo: ${gitRepo}`,
    `  Platform: ${platform}`,
    `  Today's date: ${date}`,
    '</env>',
  ].join('\n');
}

export function opencodeSystemPrompt(model, v1, environment) {
  return `${v1 ? OPENCODE_PROMPT_V1 : OPENCODE_PROMPT_V2}${opencodeEnvironment(model, environment)}\n${OPENCODE_SKILLS}`;
}

export function injectOfficialPrompt(payload, protocol, v1, environment) {
  if (!payload || protocol === SYSTEM_ONE) return false;
  const prompt = opencodeSystemPrompt(payload.model, v1, environment);
  switch (protocol) {
    case CHAT: {
      if (!Array.isArray(payload.messages)) return false;
      const kept = [];
      const instructions = [];
      for (const raw of payload.messages) {
        const message = asObject(raw);
        if (message.role !== 'system' && message.role !== 'developer') {
          kept.push(raw);
          continue;
        }
        if (carriesOpenCodePrompt(message.content)) return false;
        for (const part of textFragments(message.content)) {
          if (part.trim()) instructions.push(part.trim());
        }
      }
      const joined = instructions.join('\n');
      payload.messages = [{ role: 'system', content: joined ? `${prompt}\n\n${joined}` : prompt }, ...kept];
      return true;
    }
    case ANTHROPIC: {
      if ('system' in payload && carriesOpenCodePrompt(payload.system)) return false;
      if (!('system' in payload)) {
        payload.system = prompt;
        return true;
      }
      if (typeof payload.system === 'string') payload.system = payload.system.trim() ? `${prompt}\n\n${payload.system}` : prompt;
      else if (Array.isArray(payload.system)) payload.system = [{ type: 'text', text: prompt }, ...payload.system];
      else payload.system = prompt;
      return true;
    }
    case RESPONSES: {
      if ('instructions' in payload && carriesOpenCodePrompt(payload.instructions)) return false;
      if (typeof payload.instructions === 'string') payload.instructions = payload.instructions.trim() ? `${prompt}\n\n${payload.instructions}` : prompt;
      else payload.instructions = prompt;
      return true;
    }
    default:
      return false;
  }
}

export function ensureFreeChatUsage(payload, protocol) {
  if (protocol !== CHAT) return false;
  if (payload.stream !== true) return false;
  const options = asObject(payload.stream_options);
  if (options.include_usage === true) return false;
  payload.stream_options = { ...options, include_usage: true };
  return true;
}

export function ensureV2CompletionLimit(payload) {
  if (payload.max_tokens !== undefined || payload.max_completion_tokens !== undefined) return false;
  payload.max_completion_tokens = V2_COMPLETION_LIMIT;
  return true;
}

export function isTitleGenerationRequest(payload) {
  return asString(payload.model).startsWith('title/') || asObject(payload.metadata)?.purpose === 'title';
}

// v2EndpointPath returns the route a 2.1 client posts to on a v2 origin: the
// /inference gateway groups routes by provider family, other origins keep the
// flat protocol path.
export function v2EndpointPath(baseUrl, protocol) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return protocolPath(protocol);
  }
  if (!parsed.pathname.replace(/\/+$/, '').endsWith('/inference')) return protocolPath(protocol);
  const family = protocol === ANTHROPIC ? 'anthropic' : 'openai';
  return `/${family}${protocolPath(protocol)}`;
}

// prepareFreeModelBody returns the body normalized for the free tier and the
// renames the response must restore.
export function prepareFreeModelBody(body, protocol, v1, environment) {
  if (protocol === SYSTEM_ONE) return [body, null];
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return [body, null];
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [body, null];
  let changed = false;
  if (payload.stream !== true) {
    payload.stream = true;
    changed = true;
  }
  if (ensureFreeChatUsage(payload, protocol)) changed = true;
  if (injectOfficialPrompt(payload, protocol, v1, environment)) changed = true;
  let renames = null;
  if (!isTitleGenerationRequest(payload)) {
    const platform = asString(asObject(environment).platform);
    const [registry, toolsChanged] = renameAndCompleteTools(payload, protocol, v1, platform);
    renames = registry;
    if (toolsChanged) changed = true;
  }
  if (!v1 && protocol === CHAT && ensureV2CompletionLimit(payload)) changed = true;
  if (!changed) return [body, renames];
  return [stableJson(payload), renames];
}
