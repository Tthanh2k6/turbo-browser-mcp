import fs from 'node:fs';
import path from 'node:path';
import { resolveSafePath } from './dom-engine.mjs';
import { redactText } from './secrets.mjs';

/**
 * Opt-in JSONL flight recorder enabled via --trace <path> or TURBO_BROWSER_TRACE_PATH.
 * Confines output to TURBO_BROWSER_SAVE_ROOT / cwd via resolveSafePath, logs rawArgs
 * before $secret:NAME resolution, masks sensitive keys, and caps string lengths so
 * long agent runs stay compact and free of leaked credentials.
 */

const SENSITIVE_KEY_RE = /(?:passw(?:or)?d|secret|token|api[-_]?key|auth(?:orization)?|cookie|session)/i;
const MAX_ARG_STR = 300;
const MAX_DEPTH = 4;

// Form-field hints (smart_fill_form fields[], batch_actions type/fill steps, storage {key,value} pairs):
// when one of these properties names a credential, the field's value-carrying properties are masked.
const SENSITIVE_FIELD_HINT_RE =
  /(?:passw(?:or)?d|\bpwd\b|passcode|secret|token|api[-_]?key|auth|cookie|session|credential|\botp\b|one[-_ ]?time|2fa|mfa|cvv|cvc)/i;
const FIELD_HINT_KEYS = ['field', 'name', 'label', 'type', 'selector', 'keys', 'ref', 'id', 'key', 'placeholder', 'autocomplete'];
const FIELD_VALUE_KEYS = new Set(['value', 'values', 'option', 'text']);

let warnedPath = '';

function redactLeaf(value) {
  if (typeof value === 'string') return value.startsWith('$secret:') ? value : '<redacted>';
  if (typeof value === 'number' || typeof value === 'bigint') return '<redacted>';
  return value; // booleans / null / undefined carry no secret
}

/** Mask every primitive leaf of a sensitive subtree (cookie arrays, storage maps, secret objects) but keep its shape. */
function redactDeep(value, depth) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return redactLeaf(value);
  if (depth >= MAX_DEPTH) return '[max-depth]';
  if (Array.isArray(value)) {
    const out = value.slice(0, 20).map((item) => redactDeep(item, depth + 1));
    if (value.length > 20) out.push(`... (+${value.length - 20} more)`);
    return out;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'function') continue;
    out[k] = redactDeep(v, depth + 1);
  }
  return out;
}

function isSensitiveFieldObject(obj) {
  for (const k of FIELD_HINT_KEYS) {
    const hint = obj[k];
    if (hint === null || hint === undefined) continue;
    const text = Array.isArray(hint) ? hint.join(' ') : typeof hint === 'object' ? '' : String(hint);
    if (text && SENSITIVE_FIELD_HINT_RE.test(text)) return true;
  }
  return false;
}

export function sanitizeTraceArgs(value, secrets = null, keyName = '', depth = 0) {
  if (value === null || value === undefined) return value;
  // A credential-named key masks the whole value, including arrays/objects (cookies: [...], auth: {...}).
  if (keyName && SENSITIVE_KEY_RE.test(keyName)) return redactDeep(value, depth);
  if (typeof value === 'string') {
    const clean = redactText(value, secrets);
    return clean.length > MAX_ARG_STR ? `${clean.slice(0, MAX_ARG_STR)}...` : clean;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= MAX_DEPTH) return '[max-depth]';
  if (Array.isArray(value)) {
    const out = value.slice(0, 20).map((item) => sanitizeTraceArgs(item, secrets, keyName, depth + 1));
    if (value.length > 20) out.push(`... (+${value.length - 20} more)`);
    return out;
  }
  if (typeof value === 'object') {
    const sensitiveField = isSensitiveFieldObject(value);
    // network_session storage writes: `items` is a { key: value } map of localStorage/sessionStorage data.
    const storageContext = 'storageAction' in value || 'storageType' in value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'function') continue;
      if ((sensitiveField && FIELD_VALUE_KEYS.has(k)) || (storageContext && k === 'items')) {
        out[k] = redactDeep(v, depth + 1);
      } else {
        out[k] = sanitizeTraceArgs(v, secrets, k, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function getTracePath() {
  const raw = String(process.env.TURBO_BROWSER_TRACE_PATH || '').trim();
  if (!raw || /^(0|false|no|off|none)$/i.test(raw)) return null;
  return raw;
}

export function recordTraceEvent({
  tool,
  rawArgs,
  ok,
  durationMs,
  responseChars,
  error,
  secrets = null,
}) {
  const rawPath = getTracePath();
  if (!rawPath) return false;
  try {
    const resolved = resolveSafePath(rawPath, 'trace');
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const entry = {
      ts: new Date().toISOString(),
      tool: String(tool || ''),
      ok: Boolean(ok),
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      responseChars: Math.max(0, Math.round(Number(responseChars) || 0)),
      args: sanitizeTraceArgs(rawArgs, secrets),
    };
    if (error) {
      const cleanErr = redactText(String(error), secrets);
      entry.error = cleanErr.length > 400 ? `${cleanErr.slice(0, 400)}...` : cleanErr;
    }
    fs.appendFileSync(resolved, `${JSON.stringify(entry)}\n`, 'utf8');
    return true;
  } catch (err) {
    if (warnedPath !== rawPath) {
      warnedPath = rawPath;
      process.stderr.write(`[turbo-browser-mcp] trace write skipped: ${err?.message || err}\n`);
    }
    return false;
  }
}
