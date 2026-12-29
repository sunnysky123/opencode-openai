// Structured JSON logging to stdout plus in-memory usage counters the admin
// API serves. Nothing is written to disk and nothing persists across instance
// restarts (serverless-friendly).

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEYS = /key|token|secret|password|authorization|cookie|credential/i;

function redactValue(value) {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) out[key] = SECRET_KEYS.test(key) ? '[redacted]' : redactValue(inner);
    return out;
  }
  if (typeof value === 'string' && /^(sk-|Bearer )/.test(value)) return '[redacted]';
  return value;
}

export class Telemetry {
  constructor({ level = 'info' } = {}) {
    this.levelName = LEVELS[level] ? level : 'info';
    this.usage = { requests: 0, successes: 0, failures: 0, inputTokens: 0, outputTokens: 0, byModel: new Map() };
  }

  get threshold() {
    return LEVELS[this.levelName];
  }

  log(level, message, fields = {}) {
    if (LEVELS[level] < this.threshold) return;
    const record = { ts: new Date().toISOString(), level, message, ...redactValue(fields) };
    process.stdout.write(`${JSON.stringify(record)}\n`);
  }

  debug(message, fields) {
    this.log('debug', message, fields);
  }

  info(message, fields) {
    this.log('info', message, fields);
  }

  warn(message, fields) {
    this.log('warn', message, fields);
  }

  error(message, fields) {
    this.log('error', message, fields);
  }

  recordUsage(model, usage, ok) {
    this.usage.requests++;
    if (ok) this.usage.successes++;
    else this.usage.failures++;
    this.usage.inputTokens += usage?.input ?? 0;
    this.usage.outputTokens += usage?.output ?? 0;
    const byModel = this.usage.byModel.get(model) ?? { requests: 0, inputTokens: 0, outputTokens: 0 };
    byModel.requests++;
    byModel.inputTokens += usage?.input ?? 0;
    byModel.outputTokens += usage?.output ?? 0;
    this.usage.byModel.set(model, byModel);
  }

  usageSummary() {
    return {
      ...this.usage,
      byModel: Object.fromEntries([...this.usage.byModel.entries()].sort((a, b) => b[1].requests - a[1].requests)),
    };
  }
}
