import crypto from 'node:crypto';
import { spawn, execSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { turboHome } from './home.mjs';
import { keepAwake } from './awake.mjs';
import { EXTENSION_PORT, EXTENSION_UPSTREAM, ExtensionUpstream, extensionHandshake, isOutdated, markPaired, readPair, refreshExtension } from './extension-upstream.mjs';

export const EXTENSION_LOST = 'turbo-bridge: lost the Turbo Browser extension; Chrome and its tabs are still open';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const DEFAULT_BRIDGE_PORT = Number(process.env.TURBO_BROWSER_BRIDGE_PORT) || 9224;

// ---------- bridge authentication ----------
// The bridge holds a Chrome connection the owner already approved, so every request needs a random per-start token.
// The token lives in a state file under the user's profile (mode 0600; on Windows it inherits the profile's ACL) and
// turbo clients read it from there. Host and Origin are checked as well, so a web page cannot reach the bridge.
export function bridgeStatePath(port) {
  return path.join(turboHome(), `bridge-${Number(port)}.json`);
}
export function bridgeLogPath(port) {
  return path.join(turboHome(), `bridge-${Number(port)}.log`);
}
const LOG_MAX = 1024 * 1024;
/** A log file next to the state file (the daemon has no console). The previous megabyte stays in <file>.1. */
export function bridgeLogger(port) {
  const file = bridgeLogPath(port);
  return (m) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) > LOG_MAX) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${m}\n`, { mode: 0o600 });
    } catch { /* a full disk must not stop the bridge */ }
  };
}
/** For the log: a page address without its query, which may carry secrets. */
const plainUrl = (u) => String(u || '').split(/[?#]/)[0].slice(0, 120);
const logPairs = (o) => Object.entries(o || {}).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${/\s/.test(String(v)) ? JSON.stringify(v) : v}`).join(' ');
export function readBridgeToken(port) {
  try {
    return String(JSON.parse(fs.readFileSync(bridgeStatePath(port), 'utf8')).token || '');
  } catch {
    return '';
  }
}
function writeBridgeToken(port, token) {
  const file = bridgeStatePath(port);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ token, pid: process.pid, created: new Date().toISOString() }), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* not supported on this platform */ }
}

// ---------- one prompt ----------
// Chrome 144+ shows an "Allow remote debugging?" prompt for every new connection. While a daemon waits for the click,
// this file says so, and every other server waits for that daemon instead of opening a connection (and a prompt) of its own.
/** How long a daemon keeps its one prompt open. */
export const APPROVAL_WAIT_MS = Number(process.env.TURBO_BROWSER_APPROVAL_WAIT_MS) || 15 * 60 * 1000;
/** After a refused prompt, how long before it is asked again without `force`. */
const REFUSED_MS = 30 * 60 * 1000;
export function bridgeWaitPath(port) {
  return path.join(turboHome(), `bridge-${Number(port)}.wait.json`);
}
function readWait(port) {
  try { return JSON.parse(fs.readFileSync(bridgeWaitPath(port), 'utf8')); } catch { return null; }
}
// On Linux a killed daemon stays a zombie until the process that started it exits, and signal 0 still reaches it.
const pidAlive = (pid) => {
  try { process.kill(pid, 0); } catch (e) { return e?.code === 'EPERM'; }
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z') return false;
    } catch { /* no /proc: trust the signal */ }
  }
  return true;
};
/** The state left by a daemon for this Chrome: 'waiting' (a prompt is on screen), 'refused', or null. */
export function bridgeWaitState(port, upstreamUrl) {
  const w = readWait(port);
  if (!w || w.upstream !== upstreamUrl) return null;
  const age = Date.now() - w.at;
  if (w.refused) return age < REFUSED_MS ? 'refused' : null;
  // The caller writes the file before the daemon exists; the daemon then puts its own pid in.
  return age < (w.daemon ? APPROVAL_WAIT_MS + 5000 : 15000) && pidAlive(w.pid) ? 'waiting' : null;
}
function writeWait(port, data, flag = 'w') {
  const file = bridgeWaitPath(port);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), ...data }), { mode: 0o600, flag });
}
function clearWait(port, pid = process.pid) {
  if (readWait(port)?.pid === pid) fs.rmSync(bridgeWaitPath(port), { force: true });
}
/** True for the one caller that may start a daemon. */
function claimWait(port, upstreamUrl) {
  try { writeWait(port, { upstream: upstreamUrl }, 'wx'); return true; } catch (e) { if (e?.code !== 'EEXIST') return true; }
  if (bridgeWaitState(port, upstreamUrl) === 'waiting') return false;
  fs.rmSync(bridgeWaitPath(port), { force: true });       // left by a Chrome or a daemon that is gone
  try { writeWait(port, { upstream: upstreamUrl }, 'wx'); return true; } catch { return false; }
}

/** Add the stored token to a local http(s) bridge url that has none. Other urls pass through unchanged. */
export function bridgeUrlWithToken(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.searchParams.has('token') || !['127.0.0.1', 'localhost'].includes(u.hostname)) return url;
    const token = readBridgeToken(Number(u.port));
    if (!token) return url;
    u.searchParams.set('token', token);
    return u.href;
  } catch {
    return url;
  }
}
/** Never print a token: for logs and CLI output. */
export function redactBridgeToken(text) {
  return String(text).replace(/([?&]token=)[^&"\s]+/g, '$1***');
}
const safeEq = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};
function hostAllowed(hostHeader) {
  if (!hostHeader) return false;
  const m = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(String(hostHeader).trim());
  return Boolean(m) && ['localhost', '127.0.0.1', '[::1]'].includes(m[1].toLowerCase());
}
// A web page origin is refused; no Origin header (a program) or an extension/DevTools origin is fine.
function originAllowed(origin) {
  return origin === undefined || /^(chrome-extension|devtools):\/\//i.test(String(origin));
}
function requestToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^bearer /i.test(auth)) return auth.slice(7).trim();
  const hdr = req.headers['x-turbo-bridge-token'];
  if (typeof hdr === 'string') return hdr;
  try { return new URL(req.url || '/', 'http://localhost').searchParams.get('token') || ''; } catch { return ''; }
}

/**
 * Encode a UTF-8 string or Buffer into an RFC 6455 WebSocket frame.
 * Set `mask = true` for client-to-server frames, `false` for server-to-client frames.
 */
function encodeWsFrame(payload, opcode = 0x01, mask = false) {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
  const len = data.length;
  const maskBit = mask ? 0x80 : 0x00;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = maskBit | len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!mask) {
    return Buffer.concat([header, data]);
  }
  const maskKey = crypto.randomBytes(4);
  const maskedData = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    maskedData[i] = data[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, maskedData]);
}

/**
 * Minimal RFC 6455 WebSocket connection wrapper for upgraded HTTP sockets.
 */
class ServerWsClient {
  constructor(socket, { maskOutgoing = false, initialChunk = null } = {}) {
    this.socket = socket;
    this.maskOutgoing = maskOutgoing;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.onMessage = null;
    this.onClose = null;
    this.ended = null;      // how the connection ended: { by, code, reason }
    this.since = this.lastAt = Date.now();
    this.messages = 0;
    this.bytesIn = 0;
    this.recent = new Map();  // second -> messages, the last ten seconds

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._handleClose({ by: 'peer', reason: 'socket closed without a close frame' }));
    socket.on('end', () => this._handleClose({ by: 'peer', reason: 'socket ended without a close frame' }));
    socket.on('error', (err) => this._handleClose({ by: 'network', reason: err?.code || err?.message || 'socket error' }));
    if (initialChunk && initialChunk.length > 0) {
      this._onData(initialChunk);
    }
  }

  _count(bytes) {
    this.messages++;
    this.bytesIn += bytes;
    const s = Math.floor(Date.now() / 1000);
    this.recent.set(s, (this.recent.get(s) || 0) + 1);
    if (this.recent.size > 10) for (const k of this.recent.keys()) { if (k <= s - 10) this.recent.delete(k); else break; }
  }

  /** Numbers for the log: how busy the connection is and what is still waiting on it. */
  get silentSeconds() { return Math.round((Date.now() - this.lastAt) / 1000); }
  stats() {
    const s = Math.floor(Date.now() / 1000);
    const last = [...this.recent].filter(([k]) => k > s - 10).map(([, n]) => n);
    return {
      seconds: Math.round((Date.now() - this.since) / 1000),
      messages: this.messages,
      megabytes: Number((this.bytesIn / 1e6).toFixed(1)),
      eventsPerSecond: Math.round(last.reduce((a, b) => a + b, 0) / 10),
      peakPerSecond: Math.max(0, ...last),
      unsentBytes: this.socket.writableLength || 0,
      unparsedBytes: this.buffer.length,
    };
  }

  _onData(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (this.buffer.length < totalFrameLen) return;

      const payload = Buffer.from(this.buffer.subarray(offset + maskLen, totalFrameLen));
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }
      this.buffer = this.buffer.subarray(totalFrameLen);

      if (opcode === 0x08) {
        // Close frame
        this.ended = { by: 'peer', code: payload.length >= 2 ? payload.readUInt16BE(0) : 1005, reason: payload.subarray(2).toString('utf8') };
        this.close();
        return;
      }
      if (opcode === 0x09) {
        // Ping -> Pong
        if (!this.closed) {
          this.socket.write(encodeWsFrame(payload, 0x0a, this.maskOutgoing));
        }
        continue;
      }
      if (opcode === 0x0a) {
        continue;
      }

      if (opcode === 0x01 || opcode === 0x02) {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
      } else if (opcode === 0x00) {
        this.fragments.push(payload);
      }

      if (fin && (this.fragmentOpcode === 0x01 || this.fragmentOpcode === 0x02)) {
        const full = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments);
        this.fragments = [];
        this.fragmentOpcode = 0;
        this.lastAt = Date.now();
    this._count(full.length);
        if (this.onMessage) {
          this.onMessage(full.toString('utf8'));
        }
      }
    }
  }

  send(text) {
    if (this.closed || !this.socket.writable) return;
    try {
      this.socket.write(encodeWsFrame(text, 0x01, this.maskOutgoing));
    } catch (err) {
      this._handleClose({ by: 'network', reason: err?.message || 'write failed' });
    }
  }

  close(code = 0, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.ended ||= { by: 'bridge', code: code || 1005, reason: String(reason) };
    try {
      let body = Buffer.alloc(0);
      if (code) {
        body = Buffer.concat([Buffer.from([(code >> 8) & 0xff, code & 0xff]), Buffer.from(String(reason).slice(0, 100), 'utf8')]);
      }
      this.socket.end(encodeWsFrame(body, 0x08, this.maskOutgoing));
    } catch {
      this.socket.destroy();
    }
    this._handleClose();
  }

  _handleClose(why) {
    if (this.closed && !this.onClose) return;
    this.closed = true;
    this.ended ||= why || null;
    const cb = this.onClose;
    this.onClose = null;
    if (cb) cb(this.ended);
  }
}

/**
 * Start a persistent CDP Keep-Alive Multiplexer Bridge server.
 * Holds a single upstream WebSocket connection to Chrome's `DevToolsActivePort`
 * so Chrome only prompts "Allow remote debugging?" ONCE, while allowing unlimited
 * sequential or concurrent Playwright / MCP connections without re-prompting.
 */
export async function createCdpBridgeServer({
  upstreamUrl,
  port = DEFAULT_BRIDGE_PORT,
  host = '127.0.0.1',
  connectTimeoutMs = 60000,
  // Called once when the upstream is gone for good (after the optional reconnect). The daemon exits from it.
  onUpstreamLost = null,
  // Library use keeps a bridge with a dead upstream alive (probeBridge reports upstreamConnected:false); the daemon sets this.
  reconnectMs = 0,
  log = null,
  // Called when the bridge's own listening socket errors or closes unexpectedly (not via /shutdown).
  onServerLost = null,
  // A silent tab is tried again after retryMs, then at doubling intervals up to retryMaxMs, for as long as it exists.
  retryMs = 4000,
  retryMaxMs = 45000,
  // Required by default; a random token is generated when none is given. insecure:true is the explicit opt-out.
  token = null,
  insecure = false,
  // With upstreamUrl 'extension' the browser comes to us: the secret it must know (see extension-upstream.mjs).
  extensionSecret = '',
} = {}) {
  const authToken = insecure ? '' : (token || crypto.randomBytes(24).toString('hex'));
  const tokenSuffix = authToken ? `?token=${encodeURIComponent(authToken)}` : '';
  // Returns [status, reason] for a request that must be refused, else null.
  const refuse = (req) => {
    if (!hostAllowed(req.headers.host)) return [403, 'host not allowed'];
    if (!originAllowed(req.headers.origin)) return [403, 'origin not allowed'];
    if (authToken && !safeEq(requestToken(req), authToken)) return [401, 'token required'];
    return null;
  };
  const extensionMode = upstreamUrl === EXTENSION_UPSTREAM;
  if (extensionMode && !extensionSecret) throw new Error('No pairing secret: run `turbo-browser-mcp --extension` first');
  if (!extensionMode && !/^wss?:\/\//.test(String(upstreamUrl))) {
    throw new Error(`createCdpBridgeServer requires a ws:// or wss:// upstreamUrl (got ${upstreamUrl})`);
  }

  let upstreamWs = null;
  let upstreamSocket = null;   // the socket under it, for the numbers in the log
  let lostAt = 0;
  let lastHello = null;
  let reloads = 0;
  let upstreamConnected = false;
  let browserVersionInfo = {
    Browser: 'Chrome/TurboBridge',
    'Protocol-Version': '1.3',
    'User-Agent': 'Mozilla/5.0 Chrome/TurboBridge',
  };

  let nextUpstreamId = 100000;
  const pendingCalls = new Map(); // upstreamId -> { client, clientMsgId, internalResolve }
  const clients = new Set(); // Set<ServerWsClient>
  const awake = keepAwake({ extensionPort: extensionMode ? port : 0, upstreamUrl, log });
  const discoveredTargets = new Map(); // targetId -> targetInfo
  // Every client gets its own CDP sessions. Sessions are not shared: two Playwright clients on one
  // session fight over one-time setup (Page.setFontFamilies) and miss each other's
  // Runtime.executionContextCreated. The bridge keeps ONE upstream connection (so Chrome's
  // "Allow remote debugging" prompt appears once) and attaches a separate flat session per client.
  const owners = new Map(); // upstream sessionId -> { client, targetId, root }
  const bridgeAttached = new Map(); // bridge-owned session (S0) -> Target.attachedToTarget params
  const resumes = new Map(); // S0 sessionId -> { waiting: Set<client>, timer }
  let upstreamAutoAttach = null; // promise once enabled
  let upstreamDiscover = null;
  const RESUME_FALLBACK_MS = 10000;
  // A tab in an occluded or background Chrome window (or a frozen tab) can stop answering session commands while
  // the browser itself still answers. Playwright's connect waits for every page it is told about, so one such tab
  // would block the whole attach: pages are probed first and a silent one is left out until it answers.
  const PROBE_MS = Number(process.env.TURBO_BROWSER_PROBE_MS) > 0 ? Number(process.env.TURBO_BROWSER_PROBE_MS) : 1500;
  const stuckTargets = new Map(); // targetId -> { url, title, type, since }

  function sendUpstreamRaw(obj) {
    if (!upstreamWs || upstreamWs.closed) return false;
    upstreamWs.send(JSON.stringify(obj));
    return true;
  }

  function callUpstreamInternal(method, params = {}, sessionId) {
    return new Promise((resolve) => {
      if (!upstreamWs || upstreamWs.closed) {
        resolve(null);
        return;
      }
      const id = nextUpstreamId++;
      pendingCalls.set(id, { client: null, clientMsgId: null, internalResolve: resolve });
      sendUpstreamRaw({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    });
  }

  // Like callUpstreamInternal, but tells a reply (even an error reply) apart from silence: { answered, result, error }.
  function callUpstreamTimed(method, params = {}, sessionId, timeoutMs = PROBE_MS) {
    return new Promise((resolve) => {
      if (!upstreamWs || upstreamWs.closed) {
        resolve({ answered: false });
        return;
      }
      const id = nextUpstreamId++;
      const timer = setTimeout(() => {
        pendingCalls.delete(id);
        resolve({ answered: false });
      }, timeoutMs);
      timer.unref?.();
      pendingCalls.set(id, {
        client: null,
        clientMsgId: null,
        internalResolve: null,
        internalFull: (msg) => { clearTimeout(timer); resolve({ answered: Boolean(msg), result: msg?.result, error: msg?.error }); },
      });
      sendUpstreamRaw({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    });
  }

  const isExtensionWorker = (info) =>
    info?.type === 'service_worker' && String(info.url || '').startsWith('chrome-extension://') &&
    process.env.TURBO_BROWSER_ATTACH_EXTENSION_WORKERS !== 'true';

  const answersEval = async (sessionId) =>
    (await callUpstreamTimed('Runtime.evaluate', { expression: '1', returnByValue: true }, sessionId, PROBE_MS)).answered;

  // Best-effort nudges that the browser process answers even when the renderer is idle: unfreeze the tab and
  // restore a minimized window. Raising the window (Page.bringToFront) switches the owner's active tab, so it is opt-in.
  async function wakeTarget(sessionId, targetId) {
    const steps = [callUpstreamTimed('Page.setWebLifecycleState', { state: 'active' }, sessionId, 1000)];
    steps.push((async () => {
      const w = await callUpstreamTimed('Browser.getWindowForTarget', { targetId }, undefined, 1000);
      if (w.result?.windowId && w.result.bounds?.windowState === 'minimized') {
        await callUpstreamTimed('Browser.setWindowBounds', { windowId: w.result.windowId, bounds: { windowState: 'normal' } }, undefined, 1000);
      }
    })());
    if (process.env.TURBO_BROWSER_WAKE_FOCUS === 'true') steps.push(callUpstreamTimed('Page.bringToFront', {}, sessionId, 1000));
    await Promise.all(steps).catch(() => {});
  }

  // Try the silent tabs that are due (all of them when someone asked) and return how many joined.
  async function retrySkipped(client, { all = false } = {}) {
    if (client.retrying) {
      const joined = await client.retrying;
      if (!all || client.retrying || client.closed) return joined;
    }
    client.retrying = (async () => {
      let joined = 0;
      try {
        const now = Date.now();
        await Promise.all([...client.skipped.entries()].map(async ([tid, rec]) => {
          const p = [...bridgeAttached.values()].find((x) => x.targetInfo?.targetId === tid);
          if (!p) { client.skipped.delete(tid); return; } // the tab is gone
          if (!all && rec.nextAt > now) return;
          await attachForClient(client, p, false, { probe: true, wake: false });
          if (!client.skipped.has(tid)) { joined++; return; }
          rec.delay = Math.min(rec.delay * 2, retryMaxMs);
          rec.nextAt = Date.now() + rec.delay;
        }));
      } finally {
        client.retrying = null;
        scheduleRetry(client);
      }
      return joined;
    })();
    return client.retrying;
  }

  function scheduleRetry(client) {
    clearTimeout(client.retryTimer);
    client.retryTimer = null;
    if (client.closed || client.skipped.size === 0) return;
    const due = Math.min(...[...client.skipped.values()].map((r) => r.nextAt));
    client.retryTimer = setTimeout(() => { void retrySkipped(client).catch(() => {}); }, Math.max(50, due - Date.now()));
    client.retryTimer.unref?.();
  }

  function resumeBridgeSession(s0) {
    const rec = resumes.get(s0);
    if (!rec) return;
    clearTimeout(rec.timer);
    resumes.delete(s0);
    void callUpstreamInternal('Runtime.runIfWaitingForDebugger', {}, s0);
  }

  function clientResumed(client, s0) {
    const rec = resumes.get(s0);
    if (!rec) return;
    rec.waiting.delete(client);
    if (rec.waiting.size === 0) resumeBridgeSession(s0);
  }

  // Attach one new upstream session for this client to a target the bridge already tracks, then announce it.
  async function attachForClient(client, params, waiting, { probe = false, wake = true } = {}) {
    const targetId = params.targetInfo?.targetId;
    if (client.attachedTargetIds.has(targetId)) return;
    if (!waiting && isExtensionWorker(params.targetInfo)) return;
    client.attachedTargetIds.add(targetId);
    const res = await callUpstreamInternal('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = res?.sessionId;
    if (!sessionId) {
      client.attachedTargetIds.delete(targetId);
      return;
    }
    if (client.closed) {
      void callUpstreamInternal('Target.detachFromTarget', { sessionId });
      return;
    }
    // Only pages that already exist are probed: a new target paused for the debugger never answers Runtime.evaluate.
    if (probe && !waiting && params.targetInfo?.type === 'page') {
      let ok = await answersEval(sessionId);
      if (!ok && wake) {
        await wakeTarget(sessionId, targetId);
        ok = await answersEval(sessionId);
        // The helper that lifts the pages from idle priority needs a few seconds to start.
        for (let i = 0; !ok && awake.active() && i < 3 && !client.closed; i++) ok = await answersEval(sessionId);
      }
      if (!ok || client.closed) {
        void callUpstreamInternal('Target.detachFromTarget', { sessionId });
        client.attachedTargetIds.delete(targetId);
        if (client.closed) return;
        const info = params.targetInfo || {};
        if (!stuckTargets.has(targetId)) {
          stuckTargets.set(targetId, { url: info.url || '', title: info.title || '', type: info.type, since: Date.now() });
          log?.(`tab not responding, left out for now: ${plainUrl(info.url)}`);
        }
        if (!client.skipped.has(targetId)) client.skipped.set(targetId, { delay: retryMs, nextAt: Date.now() + retryMs });
        if (!client.retrying) scheduleRetry(client);
        return;
      }
      stuckTargets.delete(targetId);
      client.skipped.delete(targetId);
    }
    owners.set(sessionId, { client, targetId, root: true });
    client.sessions.add(sessionId);
    if (waiting) resumes.get(params.sessionId)?.waiting.add(client);
    client.send(
      JSON.stringify({
        method: 'Target.attachedToTarget',
        params: { sessionId, targetInfo: params.targetInfo, waitingForDebugger: Boolean(waiting) },
      })
    );
  }

  // A target the bridge just auto-attached to: give every autoAttach client its own session.
  function handleNewTarget(params) {
    const s0 = params.sessionId;
    bridgeAttached.set(s0, params);
    const waiting = Boolean(params.waitingForDebugger);
    const targets = [...clients].filter((c) => c.autoAttach && !c.closed);
    if (waiting) resumes.set(s0, { waiting: new Set(), timer: setTimeout(() => resumeBridgeSession(s0), RESUME_FALLBACK_MS) });
    const tasks = targets.map((c) => {
      // Not paused for the debugger means it already existed (first auto-attach): probe it before announcing.
      // A tab this client is opening right now has to be announced however slowly it answers: without it
      // Playwright's newPage() fails with "Cannot read properties of undefined (reading '_page')".
      const own = [...pendingCalls.values()].some((p) => p.client === c && p.method === 'Target.createTarget');
      const t = attachForClient(c, params, waiting && c.waitDbg, { probe: !waiting && !own });
      c.tasks.add(t);
      void t.then(() => c.tasks.delete(t), () => c.tasks.delete(t));
      return t;
    });
    Promise.all(tasks)
      .catch(() => {})
      .then(() => {
        if (waiting && resumes.get(s0)?.waiting.size === 0) resumeBridgeSession(s0);
      });
  }

  // Browser contexts a client created through the bridge die with that client, unless another client
  // already works inside them (then that client inherits them). The default context is never touched.
  function contextInUseByOther(client, ctxId) {
    for (const other of clients) {
      if (other === client || other.closed) continue;
      for (const tid of other.attachedTargetIds) {
        const info = discoveredTargets.get(tid) || [...bridgeAttached.values()].find((p) => p.targetInfo?.targetId === tid)?.targetInfo;
        if (info?.browserContextId === ctxId) return other;
      }
    }
    return null;
  }

  function disposeClientContexts(client) {
    for (const ctxId of [...client.createdContexts]) {
      client.createdContexts.delete(ctxId);
      const heir = contextInUseByOther(client, ctxId);
      if (heir) heir.createdContexts.add(ctxId);
      else void callUpstreamInternal('Target.disposeBrowserContext', { browserContextId: ctxId });
    }
  }

  function releaseClient(client) {
    disposeClientContexts(client);
    for (const sid of client.sessions) {
      owners.delete(sid);
      void callUpstreamInternal('Target.detachFromTarget', { sessionId: sid });
    }
    client.sessions.clear();
    for (const s0 of [...resumes.keys()]) clientResumed(client, s0);
    for (const [sid, o] of owners) if (o.client === client) owners.delete(sid);
  }

  // A connected browser end (a websocket to Chrome, or the extension): take its messages and learn its version.
  async function useUpstream(ws, socket = ws) {
    upstreamWs = ws;
    upstreamSocket = socket;
    upstreamConnected = true;

    ws.onMessage = (rawText) => {
      let msg;
      try {
        msg = JSON.parse(rawText);
      } catch {
        return;
      }

      if (msg.id !== undefined) {
        const pending = pendingCalls.get(msg.id);
        if (pending) {
          pendingCalls.delete(msg.id);
          if (pending.internalFull) {
            pending.internalFull(msg);
            return;
          }
          if (pending.internalResolve) {
            pending.internalResolve(msg.result ?? null);
            return;
          }
          if (pending.method === 'Target.createBrowserContext' && msg.result?.browserContextId) {
            if (pending.client && !pending.client.closed) pending.client.createdContexts.add(msg.result.browserContextId);
            else if (pending.client) void callUpstreamInternal('Target.disposeBrowserContext', { browserContextId: msg.result.browserContextId });
          } else if (pending.method === 'Target.disposeBrowserContext' && !msg.error && pending.contextId) {
            pending.client?.createdContexts.delete(pending.contextId);
          }
          if (pending.client && !pending.client.closed) {
            if ((pending.method === 'Target.attachToTarget' || pending.method === 'Target.attachToBrowserTarget') && msg.result?.sessionId) {
              owners.set(msg.result.sessionId, { client: pending.client, targetId: pending.targetId, root: false });
              pending.client.sessions.add(msg.result.sessionId);
            } else if (pending.method === 'Target.detachFromTarget' && pending.detachSessionId) {
              owners.delete(pending.detachSessionId);
              pending.client.sessions.delete(pending.detachSessionId);
            }
            const out = JSON.stringify({ ...msg, id: pending.clientMsgId });
            if (pending.method === 'Target.createTarget' && pending.client.tasks.size > 0) {
              // Chrome announces the new target (attachedToTarget) before this reply; keep that order.
              const c = pending.client;
              void Promise.all([...c.tasks]).catch(() => {}).then(() => { if (!c.closed) c.send(out); });
            } else {
              pending.client.send(out);
            }
          }
        }
        return;
      }

      if (msg.sessionId) {
        // Session event: only the client that owns the session sees it.
        const owner = owners.get(msg.sessionId);
        if (!owner || owner.client.closed) return;
        if (msg.method === 'Target.attachedToTarget' && msg.params?.sessionId) {
          owners.set(msg.params.sessionId, { client: owner.client, targetId: msg.params.targetInfo?.targetId, root: false });
          owner.client.sessions.add(msg.params.sessionId);
        } else if (msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId) {
          owners.delete(msg.params.sessionId);
          owner.client.sessions.delete(msg.params.sessionId);
        }
        owner.client.send(rawText);
        return;
      }

      if (!msg.method) return;
      // Browser-level events.
      if (msg.method === 'Target.attachedToTarget' && msg.params?.sessionId) {
        handleNewTarget(msg.params);
        return;
      }
      if (msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId) {
        const sid = msg.params.sessionId;
        bridgeAttached.delete(sid);
        const resume = resumes.get(sid);
        if (resume) {
          clearTimeout(resume.timer);
          resumes.delete(sid);
        }
        const owner = owners.get(sid);
        if (owner) {
          owners.delete(sid);
          owner.client.sessions.delete(sid);
          if (!owner.client.closed) owner.client.send(rawText);
        }
        return;
      }
      let discoverEvent = false;
      if (msg.method === 'Target.targetCreated' && msg.params?.targetInfo?.targetId) {
        discoveredTargets.set(msg.params.targetInfo.targetId, msg.params.targetInfo);
        discoverEvent = true;
      } else if (msg.method === 'Target.targetDestroyed' && msg.params?.targetId) {
        discoveredTargets.delete(msg.params.targetId);
        stuckTargets.delete(msg.params.targetId);
        discoverEvent = true;
      } else if (msg.method === 'Target.targetInfoChanged' && msg.params?.targetInfo?.targetId) {
        const tInfo = msg.params.targetInfo;
        discoveredTargets.set(tInfo.targetId, tInfo);
        for (const [sid, entry] of bridgeAttached.entries()) {
          if (entry.targetInfo?.targetId === tInfo.targetId) bridgeAttached.set(sid, { ...entry, targetInfo: tInfo });
        }
        discoverEvent = true;
      }
      for (const c of clients) {
        if (c.closed) continue;
        if (discoverEvent ? c.discover : true) c.send(rawText);
      }
    };

    ws.onClose = (why) => {
      const what = extensionMode ? 'extension' : 'Chrome';
      log?.(`${what} connection closed: ${logPairs({ ...(why || { by: 'unknown' }), ...socket.stats(), silentSeconds: socket.silentSeconds, clients: clients.size, pendingCalls: pendingCalls.size })}`);
      if (upstreamWs !== ws) return;
      upstreamConnected = false;
      upstreamWs = null;
      lostAt = Date.now();
      // Everything tied to the dead connection is void: tell clients why, and fail any waiting internal calls.
      for (const c of clients) {
        c.close(1011, extensionMode ? EXTENSION_LOST : 'turbo-bridge: upstream Chrome closed the remote-debugging connection');
      }
      clients.clear();
      for (const [id, p] of pendingCalls) {
        pendingCalls.delete(id);
        p.internalResolve?.(null);
        p.internalFull?.(null);
      }
      stuckTargets.clear();
      owners.clear();
      bridgeAttached.clear();
      discoveredTargets.clear();
      for (const r of resumes.values()) clearTimeout(r.timer);
      resumes.clear();
      upstreamAutoAttach = null;
      upstreamDiscover = null;
      if (!shuttingDown && !extensionMode) void handleUpstreamLost();
    };

    try {
      const ver = await callUpstreamInternal('Browser.getVersion', {});
      if (ver && ver.product) {
        browserVersionInfo = {
          Browser: ver.product,
          'Protocol-Version': ver.protocolVersion || '1.3',
          'User-Agent': ver.userAgent || browserVersionInfo['User-Agent'],
          'V8-Version': ver.jsVersion || '',
          'WebKit-Version': ver.revision || '',
        };
      }
    } catch {}
  }

  async function connectUpstream() {
    return new Promise((resolve, reject) => {
      const parsed = new URL(upstreamUrl);
      const key = crypto.randomBytes(16).toString('base64');
      const req = http.request({
        hostname: parsed.hostname || '127.0.0.1',
        port: Number(parsed.port) || 9222,
        path: `${parsed.pathname || '/'}${parsed.search || ''}`,
        method: 'GET',
        headers: {
          Host: parsed.host,
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
        },
      });

      const timer = setTimeout(() => {
        try {
          req.destroy();
        } catch {}
        reject(new Error(`Timed out connecting to upstream CDP WebSocket: ${upstreamUrl}`));
      }, connectTimeoutMs);

      req.on('upgrade', async (res, socket, head) => {
        clearTimeout(timer);
        const ws = new ServerWsClient(socket, { maskOutgoing: true, initialChunk: head });
        await useUpstream(ws);
        resolve(ws);
      });

      req.on('response', (res) => {
        clearTimeout(timer);
        reject(new Error(`Upstream CDP rejected WebSocket upgrade with HTTP ${res.statusCode}`));
      });

      req.on('error', (err) => {
        if (!upstreamConnected) {
          clearTimeout(timer);
          reject(new Error(`Upstream CDP WebSocket error on ${upstreamUrl}: ${err?.message || 'connection failed'}`));
        }
      });

      req.end();
    });
  }

  let shuttingDown = false;
  let lostHandled = false;

  // Reconnect only where no approval is involved: a classic --remote-debugging-port answers /json/version and reports
  // the same browser websocket URL. Chrome 144+ inspect mode (no /json/version) would show a fresh "Allow" prompt, so never retry there.
  async function upstreamStillSameBrowser() {
    try {
      const u = new URL(upstreamUrl);
      const res = await fetch(`http://${u.hostname}:${u.port}/json/version`, { signal: AbortSignal.timeout(800) });
      if (!res.ok) return false;
      const data = await res.json();
      return data && data.webSocketDebuggerUrl === upstreamUrl;
    } catch {
      return false;
    }
  }

  async function handleUpstreamLost() {
    if (lostHandled || shuttingDown) return;
    lostHandled = true;
    const deadline = Date.now() + reconnectMs;
    while (Date.now() < deadline && !shuttingDown) {
      if (await upstreamStillSameBrowser()) {
        try {
          await connectUpstream();
          lostHandled = false;
          log?.('upstream reconnected');
          return;
        } catch {
          // keep trying until the deadline
        }
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    if (shuttingDown) return;
    log?.(`upstream ${upstreamUrl} closed and could not be re-established`);
    try { await onUpstreamLost?.(); } catch {}
  }

  if (!extensionMode) await connectUpstream();

  const server = http.createServer((req, res) => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    const wsEndpoint = `ws://${host}:${actualPort}/devtools/browser/turbo-bridge${tokenSuffix}`;
    const denied = refuse(req);
    if (denied) {
      res.writeHead(denied[0], { 'Content-Type': 'text/plain' });
      res.end(denied[1]);
      return;
    }

    if (req.url?.startsWith('/json/version')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ...browserVersionInfo,
          webSocketDebuggerUrl: wsEndpoint,
          turboBridge: true,
          tokenRequired: Boolean(authToken),
          upstreamUrl,
          upstreamConnected,
          stuckTargets: [...stuckTargets.values()].map(({ url, title, type }) => ({ url, title, type })),
        })
      );
      return;
    }

    // Someone is listing tabs or looking for one: try the silent ones now instead of at their next turn.
    if (req.url?.startsWith('/json/retry') && req.method === 'POST') {
      void Promise.all([...clients].filter((c) => c.skipped.size > 0).map((c) => retrySkipped(c, { all: true }))).catch(() => []).then((n) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ joined: n.reduce((a, b) => a + b, 0), silent: stuckTargets.size }));
      });
      return;
    }

    if (req.url?.startsWith('/json/probe')) {
      // Session-level health: the socket can be fine while sessions are not (see checkBridgeHealth).
      const slack = /[?&]patient=1\b/.test(req.url) ? 3 : 1;
      void (async () => {
        const out = { browserOk: false, attachOk: null, evaluateOk: null, url: '' };
        try {
          out.browserOk = (await callUpstreamTimed('Browser.getVersion', {}, undefined, 1500 * slack)).answered;
          const list = out.browserOk ? await callUpstreamTimed('Target.getTargets', {}, undefined, 1500 * slack) : null;
          const page = (list?.result?.targetInfos || []).find((t) => t.type === 'page' && !stuckTargets.has(t.targetId)) ||
            (list?.result?.targetInfos || []).find((t) => t.type === 'page');
          if (page) {
            out.url = page.url;
            const a = await callUpstreamTimed('Target.attachToTarget', { targetId: page.targetId, flatten: true }, undefined, 2000 * slack);
            out.attachOk = Boolean(a.result?.sessionId);
            if (out.attachOk) {
              out.evaluateOk = await answersEval(a.result.sessionId);
              void callUpstreamInternal('Target.detachFromTarget', { sessionId: a.result.sessionId });
            }
          }
        } catch {}
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
      })();
      return;
    }

    if (req.url === '/json' || req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([...discoveredTargets.values()]));
      return;
    }

    if (req.url === '/idle' && req.method === 'POST') {
      // The agent's turn is over (scripts/idle.mjs): once nobody else is at work either, the extension takes the glow off and names the group as waiting.
      if (extensionMode) Promise.resolve(upstreamWs?._ask?.('idle')).catch(() => {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (req.url === '/shutdown' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      shuttingDown = true;
      setTimeout(() => {
        for (const c of clients) c.close(1001, 'turbo-bridge: shutting down');
        clients.clear();
        try { upstreamWs?.close(); } catch {}
        server.close();
        server.closeAllConnections?.();
      }, 20);
      return;
    }

    if (req.url === '/healthz') {
      res.writeHead(upstreamConnected ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: upstreamConnected, upstreamUrl, activeClients: clients.size }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  // Upgraded sockets are no longer tracked by the http server: keep them so close() can end them.
  const upgradedSockets = new Set();
  server.on('upgrade', (req, socket) => {
    upgradedSockets.add(socket);
    socket.once('close', () => upgradedSockets.delete(socket));
    // The extension proves itself with the pairing secret instead of the token.
    const fromExtension = extensionMode && /^\/extension\?/.test(req.url || '') && hostAllowed(req.headers.host) &&
      (req.headers.origin === undefined || /^chrome-extension:/i.test(req.headers.origin));
    const denied = fromExtension ? null : refuse(req);
    if (denied) {
      socket.on('error', () => {});
      socket.end(['HTTP/1.1 ' + denied[0] + ' ' + (denied[0] === 401 ? 'Unauthorized' : 'Forbidden'), 'Connection: close', '', ''].join('\r\n'), () => socket.destroy());
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key || (!upstreamConnected && !fromExtension)) {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n')
    );

    const client = new ServerWsClient(socket);
    if (fromExtension) {
      const nonce = new URL(req.url, 'http://localhost').searchParams.get('nonce') || '';
      void extensionHandshake(client, nonce, extensionSecret).then((hello) => {
        if (!hello || shuttingDown) { client.close(); return; }
        // Why it was away: a new boot id means Chrome had stopped the extension's worker, the same one that only the socket broke.
        const was = lastHello;
        lastHello = hello;
        log?.(`extension ${hello.version} connected: ${logPairs({
          worker: hello.boot, workerAgeSeconds: hello.started ? Math.round((Date.now() - hello.started) / 1000) : undefined,
          ...(lostAt ? { awaySeconds: Math.round((Date.now() - lostAt) / 1000) } : {}),
          ...(was?.boot ? { since: was.boot === hello.boot ? 'same worker, only the socket was lost' : 'Chrome had stopped the worker (new boot id)' } : {}),
          ...(hello.last ? { itSaw: `code ${Number(hello.last.code)} ${String(hello.last.reason || '').slice(0, 80)} clean=${Boolean(hello.last.clean)}` } : {}),
        })}`);
        upstreamWs?.close(1001, 'replaced by a newer connection of the extension');
        markPaired();
        // More than one Chrome profile can have the extension; a few tries, so that a reload without effect cannot go on forever.
        if (reloads < 3 && isOutdated(hello)) {
          reloads++;
          log?.('the copy on disk is newer: asking the extension to reload itself');
          client.send(JSON.stringify({ id: 1, op: 'reload' }));
          return undefined;
        }
        return useUpstream(new ExtensionUpstream(client, hello), client);
      });
      return;
    }
    client.autoAttach = false;
    client.waitDbg = false;
    client.discover = false;
    client.sessions = new Set();
    client.tasks = new Set();
    client.attachedTargetIds = new Set();
    client.createdContexts = new Set();
    client.skipped = new Map(); // targetId -> { delay, nextAt }: silent tabs left out until they answer
    client.retryTimer = null;
    client.retrying = null;
    clients.add(client);
    awake();
    log?.(`client connected: clients=${clients.size}`);

    const reply = (id, result, sessionId) =>
      client.send(JSON.stringify({ id, ...(sessionId ? { sessionId } : {}), result: result ?? {} }));

    client.onMessage = async (rawMsg) => {
      let parsed;
      try {
        parsed = JSON.parse(rawMsg);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;
      awake();

      const clientMsgId = parsed.id;
      if (!parsed.sessionId && parsed.method === 'Browser.close') {
        reply(clientMsgId, {});
        client.close();
        return;
      }

      if (!parsed.sessionId && parsed.method === 'Target.setAutoAttach') {
        // Handled here: the bridge attaches a separate session for this client (see attachForClient).
        if (parsed.params?.autoAttach === true) {
          client.autoAttach = true;
          client.waitDbg = Boolean(parsed.params?.waitForDebuggerOnStart);
          if (!upstreamAutoAttach) {
            upstreamAutoAttach = callUpstreamInternal('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
          }
          await upstreamAutoAttach;
          for (const p of [...bridgeAttached.values()]) {
            const t = attachForClient(client, p, false, { probe: true });
            client.tasks.add(t);
            void t.then(() => client.tasks.delete(t), () => client.tasks.delete(t));
          }
          await Promise.all([...client.tasks]).catch(() => {});
        } else {
          client.autoAttach = false;
        }
        reply(clientMsgId, {});
        return;
      }
      if (!parsed.sessionId && parsed.method === 'Target.setDiscoverTargets') {
        if (parsed.params?.discover === true) {
          client.discover = true;
          if (!upstreamDiscover) upstreamDiscover = callUpstreamInternal('Target.setDiscoverTargets', { discover: true });
          await upstreamDiscover;
          for (const targetInfo of discoveredTargets.values()) {
            client.send(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo } }));
          }
        } else {
          client.discover = false;
        }
        reply(clientMsgId, {});
        return;
      }

      if (parsed.sessionId) {
        const owner = owners.get(parsed.sessionId);
        if (!owner || owner.client !== client) {
          client.send(
            JSON.stringify({ id: clientMsgId, sessionId: parsed.sessionId, error: { code: -32001, message: 'Session with given id not found.' } })
          );
          return;
        }
        if (owner.root && parsed.method === 'Runtime.runIfWaitingForDebugger') {
          // The target is held by the bridge's own session until every client has said it is ready.
          for (const [s0, p] of bridgeAttached) {
            if (p.targetInfo?.targetId === owner.targetId) clientResumed(client, s0);
          }
          reply(clientMsgId, {}, parsed.sessionId);
          return;
        }
      }

      const upstreamId = nextUpstreamId++;
      pendingCalls.set(upstreamId, {
        client,
        clientMsgId,
        internalResolve: null,
        method: parsed.method,
        targetId: parsed.params?.targetId,
        contextId: parsed.method === 'Target.disposeBrowserContext' ? parsed.params?.browserContextId : undefined,
        detachSessionId: parsed.method === 'Target.detachFromTarget' ? parsed.params?.sessionId : undefined,
      });
      sendUpstreamRaw({ ...parsed, id: upstreamId });
    };

    client.onClose = (why) => {
      clients.delete(client);
      log?.(`client closed: ${logPairs({ ...why, ...client.stats(), clients: clients.size })}`);
      clearTimeout(client.retryTimer);
      client.skipped.clear();
      releaseClient(client);
      // With no clients left, drop the bridge's own attachments so Chrome stops instrumenting tabs.
      if (clients.size === 0 && upstreamConnected) {
        for (const s0 of [...resumes.keys()]) resumeBridgeSession(s0);
        upstreamAutoAttach = null;
        upstreamDiscover = null;
        for (const s0 of bridgeAttached.keys()) void callUpstreamInternal('Target.detachFromTarget', { sessionId: s0 });
        bridgeAttached.clear();
        discoveredTargets.clear();
        stuckTargets.clear();
        callUpstreamInternal('Target.setAutoAttach', {
          autoAttach: false,
          waitForDebuggerOnStart: false,
          flatten: true,
        }).catch(() => {});
        callUpstreamInternal('Target.setDiscoverTargets', {
          discover: false,
        }).catch(() => {});
      }
    };
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  // Once a minute while someone works: how busy the connection is. And when the extension, which pings every 20 s, goes quiet.
  let quiet = false, ticks = 0;
  const watch = log && setInterval(() => {
    if (!upstreamConnected || !upstreamSocket) return;
    const s = upstreamSocket.silentSeconds;
    if (extensionMode && !quiet && s >= 30) { quiet = true; log(`extension silent for ${s} s: its process gets no CPU time or is frozen`); }
    else if (quiet && s < 30) { quiet = false; log('extension answers again'); }
    if (++ticks % 12 === 0 && clients.size) log(`status: ${logPairs({ ...upstreamSocket.stats(), clients: clients.size, pendingCalls: pendingCalls.size })}`);
  }, 5000);
  watch?.unref?.();
  server.once('close', () => { clearInterval(watch); awake.stop(); });

  let serverLostFired = false;
  const serverLost = (why) => {
    if (shuttingDown || serverLostFired) return;
    serverLostFired = true;
    log?.(`bridge server socket lost (${why})`);
    for (const c of clients) c.close(1011, 'turbo-bridge: bridge server failed');
    clients.clear();
    try { upstreamWs?.close(); } catch {}
    try { onServerLost?.(why); } catch {}
  };
  server.on('error', (err) => serverLost(err?.message || 'error'));
  server.on('close', () => serverLost('closed'));
  if (onServerLost) {
    // A listening socket that vanished without an event (observed once on Windows) must not leave a zombie daemon.
    setInterval(() => { if (!server.listening) serverLost('not listening'); }, 3000).unref();
  }

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  if (authToken) writeBridgeToken(actualPort, authToken);
  // With a token the url carries it as ?token=: Playwright keeps the query when it asks /json/version.
  const bridgeHttpUrl = `http://${host}:${actualPort}${authToken ? tokenSuffix.replace('?', '/?') : ''}`;
  const bridgeWsUrl = `ws://${host}:${actualPort}/devtools/browser/turbo-bridge${tokenSuffix}`;

  return {
    server,
    port: actualPort,
    bridgeHttpUrl,
    bridgeWsUrl,
    token: authToken,
    close: async () => {
      shuttingDown = true;
      for (const c of clients) c.close(1001, 'turbo-bridge: shutting down');
      clients.clear();
      try {
        upstreamWs?.close();
      } catch {}
      const closed = new Promise((r) => server.close(() => r()));
      server.closeAllConnections?.();
      for (const sock of upgradedSockets) sock.destroy();
      await closed;
    },
  };
}

// Ports where a bridge answered this process before.
const seenBridges = new Set();
/** A port where a bridge is or was running: it answered this process before, or left its token file. */
export function isKnownBridge(bridgePort) {
  return seenBridges.has(Number(bridgePort)) || Boolean(readBridgeToken(bridgePort));
}

/** fetch() failed because the time was up, not because nothing listens or the connection broke. */
export const isFetchTimeout = (err) => err?.name === 'TimeoutError' || err?.name === 'AbortError';

/**
 * GET /json/version of whatever listens on the port: { res, data } or { silent: true } when it took the connection
 * but did not answer in time, or null when nothing (or no HTTP server) is there. One slow reply on a busy machine says
 * nothing about the bridge, so a timeout gets a second, longer try; a refused connection is an answer at once.
 */
async function askBridge(bridgePort, host) {
  for (const ms of [600, isKnownBridge(bridgePort) ? 8000 : 2000]) {
    try {
      const res = await bridgeFetch(bridgePort, host, '/json/version', { signal: AbortSignal.timeout(ms) });
      const data = res.ok ? await res.json() : null;
      if (data?.turboBridge) seenBridges.add(Number(bridgePort));
      return { res, data };
    } catch (err) {
      if (!isFetchTimeout(err)) return null;
    }
  }
  return { silent: true };
}

/**
 * Check if a persistent CDP Bridge is already running and connected to the given upstreamUrl.
 */
export function bridgeFetch(bridgePort, host, route, init = {}) {
  const token = readBridgeToken(bridgePort);
  return fetch(`http://${host}:${bridgePort}${route}`, {
    ...init,
    headers: { ...(token ? { 'x-turbo-bridge-token': token } : {}), ...(init.headers || {}) },
    signal: init.signal || AbortSignal.timeout(600),
  });
}

export async function getRunningBridgeInfo(bridgePort = DEFAULT_BRIDGE_PORT, host = '127.0.0.1') {
  const data = (await askBridge(bridgePort, host))?.data;
  if (!data?.turboBridge || !data.upstreamConnected) return null;
  return {
    bridgeHttpUrl: bridgeUrlWithToken(`http://${host}:${bridgePort}`),
    insecure: !data.tokenRequired,
    bridgeWsUrl: data.webSocketDebuggerUrl,
    upstreamUrl: data.upstreamUrl,
  };
}

/**
 * Like getRunningBridgeInfo, but also reports a bridge whose upstream is gone (upstreamConnected false).
 * Null when no bridge answers. With slowOk a known bridge that takes connections but does not answer in time is
 * { slow: true } instead: it may well be alive, so callers must not treat it as gone.
 */
export async function probeBridge(bridgePort = DEFAULT_BRIDGE_PORT, host = '127.0.0.1', { slowOk = false } = {}) {
  const got = await askBridge(bridgePort, host);
  if (!got) return null;
  if (got.silent) return slowOk && isKnownBridge(bridgePort) ? { slow: true, stuckTargets: [] } : null;
  // A bridge that refuses our token (state file gone or replaced) is unusable: report it so it gets replaced.
  if (got.res.status === 401) return { bridgeHttpUrl: `http://${host}:${bridgePort}`, upstreamUrl: '', upstreamConnected: false, unauthorized: true };
  const { data } = got;
  if (!data?.turboBridge) return null;
  return {
    bridgeHttpUrl: bridgeUrlWithToken(`http://${host}:${bridgePort}`),
    upstreamUrl: data.upstreamUrl,
    upstreamConnected: Boolean(data.upstreamConnected),
    insecure: !data.tokenRequired,
    stuckTargets: Array.isArray(data.stuckTargets) ? data.stuckTargets : [],
  };
}

/** Ask the bridge to try its silent tabs right now. Returns how many joined (0 for a bridge too old to know this). */
export async function retrySilentTabs(bridgePort = DEFAULT_BRIDGE_PORT, host = '127.0.0.1') {
  try {
    const res = await bridgeFetch(bridgePort, host, '/json/retry', { method: 'POST', signal: AbortSignal.timeout(4000) });
    return res.ok ? Number((await res.json()).joined) || 0 : 0;
  } catch {
    return 0;
  }
}

/** Ask a running bridge to exit (POST /shutdown) and wait until its port is free. False for daemons too old to know it. */
export async function stopBridge(bridgePort = DEFAULT_BRIDGE_PORT, host = '127.0.0.1', waitMs = 2500) {
  try {
    await bridgeFetch(bridgePort, host, '/shutdown', { method: 'POST', signal: AbortSignal.timeout(800) });
  } catch {
    // fall through to the liveness check
  }
  const start = Date.now();
  while (Date.now() - start < waitMs) {
    if (!(await probeBridge(bridgePort, host))) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

/**
 * A bridge from older code has no /shutdown route. Stop it only when the process that listens on the port
 * provably is our daemon (command line has cdp-bridge.mjs, --daemon and --port <port>). Returns true when it is gone.
 */
export async function killVerifiedStaleBridge(bridgePort = DEFAULT_BRIDGE_PORT, host = '127.0.0.1') {
  let pid = 0, cmd = '';
  try {
    if (process.platform === 'win32') {
      const ps = `$c = Get-NetTCPConnection -LocalPort ${Number(bridgePort)} -ErrorAction Stop | Where-Object { $_.RemotePort -eq 0 } | Select-Object -First 1; ` +
        '$p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)"; "$($p.ProcessId)|$($p.CommandLine)"';
      const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      [pid, cmd] = [Number(out.split('|')[0]), out.slice(out.indexOf('|') + 1)];
    } else {
      pid = Number(execFileSync('lsof', ['-ti', `tcp:${Number(bridgePort)}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\s+/)[0]);
      cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
    }
  } catch {
    return false;
  }
  if (!pid || pid === process.pid || !/cdp-bridge\.mjs/.test(cmd) || !/--daemon\b/.test(cmd) || !new RegExp('--port\\s+' + Number(bridgePort) + '\\b').test(cmd)) return false;
  try { process.kill(pid); } catch { return false; }
  const start = Date.now();
  while (Date.now() - start < 2500) {
    if (!(await probeBridge(bridgePort, host))) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

function tcpOpen(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/** Session-level check of a running bridge (GET /json/probe). Null for daemons too old to have it. */
export async function probeBridgeSessions(bridgePort = DEFAULT_BRIDGE_PORT, host = '127.0.0.1', { patient = false } = {}) {
  try {
    const res = await bridgeFetch(bridgePort, host, `/json/probe${patient ? '?patient=1' : ''}`, { signal: AbortSignal.timeout(patient ? 20000 : 7000) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Classification (quick when nothing listens or the bridge answers, up to 9 s for one that stays silent) of whatever sits on the bridge port:
 * absent (nothing listening), ok, dead-upstream (bridge answers but Chrome is gone) or hung (port open, no valid answer).
 * A silent bridge gets a second, longer try first. A dead or hung bridge is stopped; a hung one only when it provably is our own daemon (killVerifiedStaleBridge).
 * With deep:true a bridge whose socket is fine is also asked to attach to one tab: sessions-stuck (the browser or
 * Target.attachToTarget no longer answers, a broken bridge) gets it stopped. A tab that attaches but does not run
 * JavaScript is a throttled or frozen tab, not a broken bridge: that stays 'ok' with pageNotResponding set.
 */
export async function checkBridgeHealth(bridgePort = DEFAULT_BRIDGE_PORT, host = '127.0.0.1', { deep = false } = {}) {
  const info = await probeBridge(bridgePort, host);
  if (info) {
    if (info.upstreamConnected) {
      if (!deep) return { state: 'ok', ...info };
      const bad = (r) => r && (r.browserOk === false || r.attachOk === false);
      let s = await probeBridgeSessions(bridgePort, host);
      // Stopping the bridge costs the owner another Allow click: a busy machine gets a second, longer try.
      if (bad(s)) s = await probeBridgeSessions(bridgePort, host, { patient: true });
      if (bad(s)) {
        let stopped = await stopBridge(bridgePort, host, 1500);
        if (!stopped) stopped = await killVerifiedStaleBridge(bridgePort, host);
        return { state: 'sessions-stuck', stopped, probe: s };
      }
      return { state: 'ok', ...info, ...(s && s.evaluateOk === false ? { pageNotResponding: s.url } : {}) };
    }
    let stopped = await stopBridge(bridgePort, host, 1500);
    if (!stopped) stopped = await killVerifiedStaleBridge(bridgePort, host);
    return { state: 'dead-upstream', stopped };
  }
  if (await tcpOpen(host, bridgePort)) {
    const stopped = await killVerifiedStaleBridge(bridgePort, host);
    return { state: 'hung', stopped, known: isKnownBridge(bridgePort) };
  }
  return { state: 'absent' };
}

/**
 * Spawn a background detached CDP Bridge process so the single approved Chrome WebSocket
 * persists across process exits and AFK overnight runs.
 */
export async function ensureCdpBridgeDaemon(
  upstreamUrl,
  { bridgePort = DEFAULT_BRIDGE_PORT, host = '127.0.0.1', timeoutMs = 45000, onNote = null, insecure = false, force = false } = {}
) {
  const existing = await probeBridge(bridgePort, host, { slowOk: true });
  if (existing?.slow && !(await killVerifiedStaleBridge(bridgePort, host))) {
    // Starting a second daemon would replace the token of one that may still be alive.
    onNote?.(`bridge on port ${bridgePort} does not answer and could not be stopped; connecting directly`);
    return null;
  }
  // A bridge without a token is never reused silently: it is replaced by an authenticated one (unless insecure was asked for).
  if (existing && existing.upstreamConnected && existing.upstreamUrl === upstreamUrl && !existing.unauthorized && Boolean(existing.insecure) === Boolean(insecure)) {
    return existing.bridgeHttpUrl;
  }
  // The extension dials in by itself within half a minute of Chrome or the bridge starting: wait for it.
  const expected = existing && upstreamUrl === EXTENSION_UPSTREAM && existing.upstreamUrl === upstreamUrl && !existing.unauthorized;
  if (existing && !existing.slow && !expected) {
    // A daemon from a previous Chrome run still owns the port: replace it instead of waiting for a port that never frees.
    let stopped = await stopBridge(bridgePort, host);
    let how = existing.insecure && !insecure ? 'bridge without a token replaced by an authenticated one' : 'bridge upstream stale: restarted';
    if (!stopped && (await killVerifiedStaleBridge(bridgePort, host))) {
      stopped = true;
      how = 'bridge from older code (no /shutdown) terminated and restarted';
    }
    if (!stopped) {
      onNote?.(`bridge on port ${bridgePort} is stale (upstream gone) and could not be stopped; connecting directly`);
      return null;
    }
    onNote?.(how);
  }

  if (!force && bridgeWaitState(bridgePort, upstreamUrl) === 'refused') {
    onNote?.('the "Allow remote debugging" prompt was refused; not asking again (run `turbo-browser-mcp --bridge` to ask once more)');
    return null;
  }
  if (!expected && claimWait(bridgePort, upstreamUrl)) startBridgeDaemon(upstreamUrl, { bridgePort, host, insecure });

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const info = await getRunningBridgeInfo(bridgePort, host);
    if (info?.upstreamUrl === upstreamUrl) return info.bridgeHttpUrl;
    if (bridgeWaitState(bridgePort, upstreamUrl) === 'refused') {
      onNote?.('the "Allow remote debugging" prompt was refused');
      return null;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  onNote?.(`bridge did not start within ${Math.round(timeoutMs / 1000)}s`);
  return null;
}

function startBridgeDaemon(upstreamUrl, { bridgePort, host, insecure }) {
  const selfPath = fileURLToPath(import.meta.url);
  // The daemon reads its token from this file (a command line or environment would be visible to other processes).
  if (!insecure) writeBridgeToken(bridgePort, crypto.randomBytes(24).toString('hex'));
  // A detached daemon does not inherit the environment on Windows: hand it the state folder explicitly.
  const homeArg = process.env.TURBO_BROWSER_HOME ? ` --home "${turboHome()}"` : '';
  const homeArgv = process.env.TURBO_BROWSER_HOME ? ['--home', turboHome()] : [];
  const insecureArg = (insecure ? ' --insecure' : '') + homeArg;
  if (process.platform === 'win32') {
    try {
      // Spawn outside any temporary Job Object on Windows via Win32_Process.Create
      const cmdLine = `"${process.execPath}" "${selfPath}" --daemon --upstream "${upstreamUrl}" --port ${bridgePort} --host ${host}${insecureArg}`;
      const escaped = cmdLine.replace(/'/g, "''");
      // DETACHED_PROCESS (no console) + SW_HIDE: node.exe is a console app, so without them Windows opens a console window.
      const ps = "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; CreateFlags = [uint32]8 }; " +
        `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${escaped}'; ProcessStartupInformation = $si }; ` +
        'if ($r.ReturnValue -ne 0) { exit 1 }';
      execSync(
        `powershell -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${Buffer.from(ps, 'utf16le').toString('base64')}`,
        { stdio: 'ignore', timeout: 5000, windowsHide: true }
      );
    } catch {
      const child = spawn(
        process.execPath,
        [selfPath, '--daemon', '--upstream', upstreamUrl, '--port', String(bridgePort), '--host', host, ...(insecure ? ['--insecure'] : []), ...homeArgv],
        { detached: true, stdio: 'ignore', windowsHide: true }
      );
      child.unref();
    }
  } else {
    const child = spawn(
      process.execPath,
      [selfPath, '--daemon', '--upstream', upstreamUrl, '--port', String(bridgePort), '--host', host, ...(insecure ? ['--insecure'] : []), ...homeArgv],
      { detached: true, stdio: 'ignore', windowsHide: true }
    );
    child.unref();
  }
}

/** The Turbo Browser extension is set up on this computer and not switched off. */
export const viaExtension = () => process.env.TURBO_BROWSER_EXTENSION !== 'false' && Boolean(readPair());

/**
 * Wait for the owner's Chrome and ask for the connection once, right after each start, instead of in the middle of a task.
 * `endpoint` returns the browser websocket url of the running Chrome, or null.
 */
export async function watchForChrome({
  endpoint, bridgePort = DEFAULT_BRIDGE_PORT, host = '127.0.0.1', everyMs = 4000, settleMs = 3000, insecure = false, onNote = null, signal,
} = {}) {
  let asked = '';
  const pause = (ms) => new Promise((r) => {
    if (signal?.aborted) return r();
    const t = setTimeout(r, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
  });
  while (!signal?.aborted) {
    // With the extension nothing has to be allowed: only keep its bridge running.
    if (viaExtension()) await ensureCdpBridgeDaemon(EXTENSION_UPSTREAM, { bridgePort: EXTENSION_PORT, host, timeoutMs: 1000 }).catch(() => null);
    const url = readPair()?.seen && viaExtension() ? null : await endpoint().catch(() => null);
    if (url && /^wss?:/.test(url) && url !== asked) {
      await pause(settleMs);      // let the window appear first
      if (signal?.aborted) break;
      const ok = await ensureCdpBridgeDaemon(url, { bridgePort, host, insecure, timeoutMs: 10000, onNote }).catch((e) => { onNote?.(e.message); return null; });
      // Still our turn when no prompt could be opened (an old bridge that did not stop in time): try again.
      if (ok || bridgeWaitState(bridgePort, url)) asked = url;
      onNote?.(ok ? 'connected' : asked === url ? 'asked; waiting for Allow in Chrome' : 'not asked yet');
    }
    await pause(everyMs);
  }
}

/**
 * Quote one argument for a Windows CreateProcess command line (MSVCRT/CommandLineToArgvW rules):
 * wrap in double quotes and double any trailing backslashes so `C:\dir\` does not escape the closing quote.
 * Double quotes and control characters cannot appear in Windows paths/flags here, so they are rejected.
 */
export function quoteWindowsArg(arg) {
  const s = String(arg);
  if (/["\r\n\0]/.test(s)) throw new Error(`Refusing to launch: argument contains a quote or control character: ${JSON.stringify(s)}`);
  return `"${s.replace(/(\\+)$/, '$1$1')}"`;
}

/** Escape text for a PowerShell single-quoted literal (PowerShell also treats curly single quotes as delimiters). */
export function psSingleQuoted(text) {
  return `'${String(text).replace(/['\u2018\u2019\u201A\u201B]/g, (q) => q + q)}'`;
}

/**
 * Build the PowerShell `-EncodedCommand` payload that starts Chrome via Win32_Process.Create.
 * The whole script travels as base64 UTF-16LE, so cmd.exe never parses the path: spaces
 * (C:\Users\TRUNG THANH\...), `&`, `|`, `%VAR%` and `^` in executablePath/userDataDir stay literal.
 */
export function buildWindowsChromeLaunchCommand(executablePath, args) {
  const cmdLine = [executablePath, ...args].map(quoteWindowsArg).join(' ');
  const ps =
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psSingleQuoted(cmdLine)} }; ` +
    'if ($r.ReturnValue -ne 0) { exit 1 }';
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  return { cmdLine, ps, command: `powershell -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encoded}` };
}

/**
 * Launch Chrome with a dedicated non-default `--user-data-dir` and `--remote-debugging-port`
 * so Chrome 136+/144+/157 exposes standard HTTP/WS CDP with ZERO "Allow remote debugging?" prompts.
 */
export async function launchUnattendedChrome({
  executablePath,
  port = 9222,
  userDataDir = path.join(turboHome(), 'chrome-profile'),
  headless = false,
} = {}) {
  fs.mkdirSync(userDataDir, { recursive: true });
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (headless) args.push('--headless=new');

  if (process.platform === 'win32') {
    try {
      // -EncodedCommand: cmd.exe only ever sees base64, so spaces/&/%VAR% in paths cannot split or inject.
      const { command } = buildWindowsChromeLaunchCommand(executablePath, args);
      execSync(command, { stdio: 'ignore', timeout: 5000, windowsHide: true });
    } catch {
      const child = spawn(executablePath, args, { detached: true, stdio: 'ignore', windowsHide: headless });
      child.unref();
    }
  } else {
    const child = spawn(executablePath, args, { detached: true, stdio: 'ignore' });
    child.unref();
  }

  const endpoint = `http://127.0.0.1:${port}`;
  const start = Date.now();
  while (Date.now() - start < 15000) {
    try {
      const res = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(600) });
      if (res.ok) return endpoint;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for unattended Chrome on ${endpoint}`);
}

// CLI daemon entrypoint: node src/cdp-bridge.mjs --daemon --upstream ws://... --port 9224
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isDirectRun && process.argv.includes('--daemon')) {
  const getArg = (flag, fallback) => {
    const idx = process.argv.indexOf(flag);
    return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
  };
  const upstreamUrl = getArg('--upstream', '');
  const port = Number(getArg('--port', DEFAULT_BRIDGE_PORT)) || DEFAULT_BRIDGE_PORT;
  const host = getArg('--host', '127.0.0.1');
  const homeArg = getArg('--home', '');
  if (homeArg) process.env.TURBO_BROWSER_HOME = homeArg;
  const insecure = process.argv.includes('--insecure');
  const daemonToken = insecure ? '' : readBridgeToken(port);
  if (!insecure && !daemonToken) {
    console.error('[turbo-browser-mcp] Bridge daemon refuses to start without a token (pass --insecure to run it open).');
    process.exit(1);
  }

  // Distinct exit codes: 0 shutdown, 1 failed to start, 3 upstream Chrome gone for good, 4 own server socket lost.
  // Besides the listening port the daemon owns one marker, and only while Chrome's prompt is open (bridgeWaitPath).
  // Windows starts the daemon through PowerShell with a fallback, so on a busy machine two can arrive for one request:
  // the one that finds another daemon waiting or already serving leaves before it connects, or Chrome would prompt twice.
  const w = readWait(port);
  // A wait for another upstream means Chrome was restarted meanwhile and this daemon came too late.
  const twin = w && (w.daemon || w.upstream !== upstreamUrl) && w.pid !== process.pid && bridgeWaitState(port, w.upstream) === 'waiting';
  const serving = await probeBridge(port, host, { slowOk: true }).catch(() => null);
  if (twin || bridgeWaitState(port, upstreamUrl) === 'refused' || (serving && (serving.upstreamConnected || upstreamUrl === EXTENSION_UPSTREAM) && serving.upstreamUrl === upstreamUrl)) process.exit(0);
  writeWait(port, { upstream: upstreamUrl, daemon: true });
  await new Promise((r) => setTimeout(r, 150));
  if (readWait(port)?.pid !== process.pid) process.exit(0);      // both arrived at once: the last writer stays
  process.on('exit', () => { if (!readWait(port)?.refused) clearWait(port); });
  const toFile = bridgeLogger(port);
  const log = (m) => { toFile(m); console.error(`[turbo-browser-mcp] bridge: ${m}`); };
  if (upstreamUrl === EXTENSION_UPSTREAM) try { refreshExtension(port); } catch (err) { log(`could not update the extension files: ${err.message}`); }
  log(`daemon started: port=${port} upstream=${upstreamUrl === EXTENSION_UPSTREAM ? upstreamUrl : 'remote-debugging'} node=${process.version}`);
  process.on('exit', (code) => toFile(`daemon exits: code=${code}`));
  process.on('uncaughtExceptionMonitor', (err) => toFile(`daemon crashed: ${err?.stack || err}`));
  createCdpBridgeServer({
    upstreamUrl,
    port,
    host,
    insecure,
    token: daemonToken || null,
    extensionSecret: readPair()?.secret,
    reconnectMs: 2500,
    connectTimeoutMs: APPROVAL_WAIT_MS,
    log,
    onUpstreamLost: () => { setTimeout(() => process.exit(3), 50); },
    onServerLost: () => { setTimeout(() => process.exit(4), 50); },
  })
    .then(({ server, bridgeHttpUrl }) => {
      clearWait(port);
      console.log(`[turbo-browser-mcp] CDP Keep-Alive Bridge listening at ${redactBridgeToken(bridgeHttpUrl)} -> ${upstreamUrl}`);
      // Runs after serverLost(): an unexpected close has already scheduled exit code 4; a /shutdown close exits 0.
      server.on('close', () => setTimeout(() => process.exit(0), 200));
    })
    .catch(async (err) => {
      console.error(`[turbo-browser-mcp] Bridge daemon failed: ${err.message}`);
      // Cancel on the prompt: Chrome answers 403, or closes the connection while its port stays open.
      const refused = /rejected WebSocket upgrade with HTTP 403/.test(err.message) ||
        (/hang up|ECONNRESET/i.test(err.message) && await new Promise((resolve) => {
          const u = new URL(upstreamUrl);
          const s = net.connect(Number(u.port), u.hostname, () => { s.destroy(); resolve(true); });
          s.once('error', () => resolve(false));
        }));
      if (refused) writeWait(port, { upstream: upstreamUrl, refused: true });
      process.exit(1);
    });
}
