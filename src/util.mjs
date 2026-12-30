// Small helpers shared by every module. Everything here works on decoded JSON
// values only, so no module needs its own defensive accessors.
import crypto from 'node:crypto';

export function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asObject(value) {
  return isObject(value) ? value : {};
}

export function asArray(value) {
  return Array.isArray(value) ? value : [];
}

export function asString(value) {
  return typeof value === 'string' ? value : '';
}

export function asNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function atPath(object, ...keys) {
  let current = object;
  for (const key of keys) {
    if (!isObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

export function stringAt(object, ...keys) {
  return asString(atPath(object, ...keys));
}

export function numberAt(object, ...keys) {
  return asNumber(atPath(object, ...keys));
}

export function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

export function firstAny(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

export function firstNonZero(...values) {
  for (const value of values) {
    if (value) return value;
  }
  return 0;
}

export function put(target, key, value) {
  if (value !== undefined && value !== null) target[key] = value;
}

export function clone(value) {
  return structuredClone(value);
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function randomBase62(length) {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  const buffer = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[buffer[i] % 62];
  return out;
}

export function randomId(prefix, bytes) {
  return `${prefix}_${randomHex(bytes)}`;
}

export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

// stableJson serializes like Go's jsonutil.Marshal: object keys sorted
// alphabetically (recursively), arrays keep their order, no whitespace and no
// HTML escaping. Go's encoder turns its request maps into this byte layout, so
// matching it keeps gateway bodies byte-identical to the Go implementation.
export function stableJson(value) {
  const sortValue = (input) => {
    if (Array.isArray(input)) return input.map(sortValue);
    if (input && typeof input === 'object') {
      const out = {};
      for (const key of Object.keys(input).sort()) out[key] = sortValue(input[key]);
      return out;
    }
    return input;
  };
  return JSON.stringify(sortValue(value));
}
