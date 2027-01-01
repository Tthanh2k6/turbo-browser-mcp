// The browser side of the bridge when Chrome is reached through the Turbo Browser extension instead of the remote
// debugging port. It looks like a browser websocket to cdp-bridge.mjs: the Target and Browser commands that
// chrome.debugger does not offer are answered here from chrome.tabs, everything else goes to the tab.
//
// chrome.debugger gives one connection per tab, while the bridge wants a separate session per client. So each session
// here is virtual: it only sees events of domains it enabled, and what Chrome would tell a fresh session
// (existing script contexts, existing frames) is replayed to it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { turboHome } from './home.mjs';

export const EXTENSION_UPSTREAM = 'extension';
/** Its own port, so it never gets in the way of a bridge that holds an approved remote-debugging connection. */
export const EXTENSION_PORT = Number(process.env.TURBO_BROWSER_EXTENSION_PORT) || (Number(process.env.TURBO_BROWSER_BRIDGE_PORT) || 9224) + 1;
export const extensionDir = () => path.join(turboHome(), 'extension');
const packagedExtension = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
const pairFile = () => path.join(extensionDir(), 'pair.json');
export function readPair() {
  try { const p = JSON.parse(fs.readFileSync(pairFile(), 'utf8')); return p.secret ? p : null; } catch { return null; }
}
/** Remember that the extension has connected at least once: from then on it is the way in. */
export function markPaired() {
  const p = readPair();
  if (p && !p.seen) fs.writeFileSync(pairFile(), JSON.stringify({ ...p, seen: true }), { mode: 0o600 });
}
const versionOf = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).version || ''; } catch { return ''; } };
const older = (a, b) => a.localeCompare(b, 'en', { numeric: true }) < 0;
/** After an update of this package: bring the copy Chrome loads up to date. The extension reloads itself when it dials in. */
export function refreshExtension(port = EXTENSION_PORT) {
  const have = versionOf(extensionDir()), pair = readPair();
  if (!pair) return;
  // A pair file that names another port (left by a test or an old setting) sends the extension where nobody listens.
  if ((have && older(have, versionOf(packagedExtension))) || (port === EXTENSION_PORT && pair.port !== port)) installExtension(port);
}
/** The extension that dialled in runs older code than the copy on disk. Its manifest can already be the new one while Chrome
 *  still runs the old worker, so the worker says its own version in `code`. Workers from before 0.1.7 do not. */
export const isOutdated = (hello) => Boolean(hello?.version) && older(String(hello.code || '0'), versionOf(extensionDir()));
/** Copy the extension next to the state files, with a secret only this user's programs can read. Keeps an old secret. */
export function installExtension(port = EXTENSION_PORT) {
  // Tests use random ports: one run without its own TURBO_BROWSER_HOME would cut the owner's extension off.
  if (process.env.NODE_TEST_CONTEXT && !process.env.TURBO_BROWSER_HOME) throw new Error('installExtension in a test needs TURBO_BROWSER_HOME');
  const old = readPair();
  const secret = old?.secret || crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(extensionDir(), { recursive: true, mode: 0o700 });
  for (const f of fs.readdirSync(packagedExtension)) if (f !== 'pair.json') fs.copyFileSync(path.join(packagedExtension, f), path.join(extensionDir(), f));
  fs.writeFileSync(pairFile(), JSON.stringify({ port, secret, ...(old?.seen ? { seen: true } : {}) }), { mode: 0o600 });
  return extensionDir();
}

const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');
/** Both sides prove they know the pairing secret; neither sends it. Resolves to the extension's hello, or null. */
export function extensionHandshake(ws, nonce, secret, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const mine = crypto.randomBytes(16).toString('hex');
    const done = (v) => { clearTimeout(timer); ws.onMessage = null; ws.onClose = null; resolve(v); };
    const timer = setTimeout(() => done(null), timeoutMs);
    ws.onClose = () => done(null);
    ws.onMessage = (text) => {
      let m = null;
      try { m = JSON.parse(text); } catch { /* not ours */ }
      const want = Buffer.from(hmac(secret, `extension:${mine}`)), got = Buffer.from(String(m?.proof || ''));
      done(want.length === got.length && crypto.timingSafeEqual(want, got) ? m : null);
    };
    ws.send(JSON.stringify({ hello: mine, proof: hmac(secret, `bridge:${nonce}`) }));
  });
}

const CONTEXT = 'turbo-extension-default';
/** Domains whose events Chrome sends only to a session that enabled them. Events of other domains go to every session. */
const GATED = new Set(['Runtime', 'Page', 'Network', 'Log', 'DOM', 'CSS', 'Debugger', 'Overlay', 'Accessibility', 'Performance', 'Console', 'Fetch', 'Animation', 'WebAuthn', 'Security']);
const reachable = (t) => !t.discarded && !/^(chrome|chrome-extension|chrome-untrusted|devtools|edge|brave|view-source):/i.test(t.url) &&
  !/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(t.url);

export class ExtensionUpstream {
  constructor(ws, hello) {
    this.ws = ws;
    this.hello = hello;
    this.closed = false;
    this.onMessage = null;
    this.onClose = null;
    this.calls = new Map();       // rpc id -> { resolve, reject }
    this.nextId = 1;
    this.tabs = new Map();        // targetId -> { targetId, tabId, info, real: Map<real session id or '', state>, attaching }
    this.sessions = new Map();    // virtual session id -> { sid, tab, real, domains, parent, autoAttach, scripts }
    this.browserSessions = new Set();   // sessions on the browser itself: same commands, own id
    this.discover = false;
    this.autoAttach = false;
    this.syncing = Promise.resolve();
    this.refused = new Map();     // targetId -> why Chrome did not let the extension attach
    this.inbox = [];
    this.draining = false;
    ws.onMessage = (t) => { this.inbox.push(JSON.parse(t)); if (!this.draining) this._drain(); };
    ws.onClose = (why) => {
      this.closed = true;
      for (const c of this.calls.values()) c.reject(new Error('the Turbo Browser extension disconnected'));
      this.calls.clear();
      this.onClose?.(why);
    };
  }

  close(code, reason) { this.ws.close(code, reason); }
  get ended() { return this.ws.ended; }
  send(text) {
    const m = JSON.parse(text);
    this._command(m).then(
      (result) => this._out({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result: result ?? {} }),
      (err) => {
        // chrome.debugger reports a failed command as the CDP error in JSON.
        let error = { code: -32000, message: String(err?.message || err) };
        try { const e = JSON.parse(error.message); if (e.message) error = { code: e.code ?? -32000, message: e.message }; } catch { /* plain text */ }
        this._out({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), error });
      }
    );
  }

  _out(msg) { if (!this.closed) this.onMessage?.(JSON.stringify(msg)); }
  _ask(op, args = {}) {
    if (this.closed) return Promise.reject(new Error('the Turbo Browser extension disconnected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, op, ...args }));
    });
  }

  /**
   * Keep Chrome's order. A reply reaches the client a few promise steps later, so an event from the same network packet
   * would overtake it: Playwright then gets a script context before the frame it belongs to, drops it, and the tab
   * never runs JavaScript ("page main world is blocked"). So after a reply the next message waits for its turn.
   */
  _drain() {
    this.draining = false;
    while (this.inbox.length) {
      const m = this.inbox.shift();
      this._fromExtension(m);
      if (m.id) { this.draining = true; setImmediate(() => this._drain()); return; }
    }
  }

  _fromExtension(m) {
    if (m.id) {
      const c = this.calls.get(m.id);
      this.calls.delete(m.id);
      if (m.error !== undefined) c?.reject(new Error(m.error)); else c?.resolve(m.result);
    } else if (m.ev === 'cdp') this._event(m);
    else if (m.ev === 'detached') this._lost(this._byTab(m.tabId));
    else if (m.ev === 'tabs') void this._sync();
  }
  _byTab(tabId) { for (const t of this.tabs.values()) if (t.tabId === tabId) return t; return null; }

  // ---------- tabs ----------

  /** Compare with the tabs Chrome has now and report the differences. One at a time, so events stay in order. */
  _sync() {
    this.syncing = this.syncing.then(async () => {
      const now = new Map((await this._ask('tabs')).filter(reachable).map((t) => [t.targetId, t]));
      for (const t of [...this.tabs.values()]) {
        if (now.has(t.targetId)) continue;
        this._lost(t);
        this.tabs.delete(t.targetId);
        this.refused.delete(t.targetId);
        if (this.discover) this._out({ method: 'Target.targetDestroyed', params: { targetId: t.targetId } });
      }
      const fresh = [];
      for (const n of now.values()) {
        const old = this.tabs.get(n.targetId);
        const opener = n.opener === undefined ? null : [...now.values()].find((x) => x.tabId === n.opener);
        const info = {
          targetId: n.targetId, type: 'page', title: n.title || '', url: n.url || '', attached: Boolean(old?.real.size),
          canAccessOpener: false, browserContextId: CONTEXT, ...(opener ? { openerId: opener.targetId } : {}),
        };
        if (old) {
          old.tabId = n.tabId;
          if (old.info.url === info.url && old.info.title === info.title) continue;
          old.info = info;
          if (this.discover) this._out({ method: 'Target.targetInfoChanged', params: { targetInfo: info } });
        } else {
          const tab = { targetId: n.targetId, tabId: n.tabId, info, real: new Map(), attaching: null };
          this.tabs.set(n.targetId, tab);
          fresh.push(tab);
          if (this.discover) this._out({ method: 'Target.targetCreated', params: { targetInfo: info } });
        }
      }
      if (this.autoAttach) await Promise.all(fresh.map((t) => this._announce(t)));
    }).catch(() => {});
    return this.syncing;
  }

  /** The bridge's own session on a tab, as Target.setAutoAttach would create it. A tab that cannot be attached is left out. */
  async _announce(tab) {
    try {
      const vs = await this._open(tab);
      this._out({ method: 'Target.attachedToTarget', params: { sessionId: vs.sid, targetInfo: { ...tab.info, attached: true }, waitingForDebugger: false } });
      this.refused.delete(tab.targetId);
    } catch (err) { this.refused.set(tab.targetId, err.message); /* another debugger holds it, or Chrome does not allow it */ }
  }

  async _open(tab) {
    if (!tab.attaching) {
      const p = tab.attaching = this._ask('attach', { tabId: tab.tabId });
      p.then(() => tab.real.set('', this._state()), () => { tab.attaching = null; });
    }
    const p = tab.attaching;
    await p;
    if (tab.attaching !== p) throw new Error('the tab was detached');
    return this._session(tab, '');
  }
  _state() { return { contexts: new Map(), children: new Map(), autoAttached: false, fonts: false, fetchOwner: null, on: new Set() }; }
  _session(tab, real, parent = null) {
    const vs = { sid: crypto.randomBytes(16).toString('hex').toUpperCase(), tab, real, parent, domains: new Set(), autoAttach: false, scripts: new Set() };
    this.sessions.set(vs.sid, vs);
    return vs;
  }
  *_on(tab, real) { for (const s of [...this.sessions.values()]) if (s.tab === tab && s.real === real) yield s; }

  /** End one virtual session. The last one on a tab lets go of the tab. */
  _end(vs) {
    if (!this.sessions.delete(vs.sid)) return;
    const st = vs.tab.real.get(vs.real);
    for (const s of [...this.sessions.values()]) if (s.parent === vs.sid) this._end(s);
    if (!st) return;
    this._resume(vs, st);
    for (const identifier of vs.scripts) this._cdp(vs, 'Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
    for (const d of vs.domains) if (![...this._on(vs.tab, vs.real)].some((s) => s.domains.has(d))) { st.on.delete(d); this._cdp(vs, `${d}.disable`).catch(() => {}); }
    if (![...this.sessions.values()].some((s) => s.tab === vs.tab)) {
      vs.tab.attaching = null;
      vs.tab.real.clear();
      this._ask('detach', { tabId: vs.tab.tabId }).catch(() => {});
    }
  }

  /** Chrome detached the tab (closed, moved to a chrome:// page, or the owner pressed Cancel on the debugging bar). */
  _lost(tab) {
    if (!tab) return;
    tab.attaching = null;
    tab.real.clear();
    for (const s of [...this.sessions.values()]) {
      if (s.tab !== tab) continue;
      this.sessions.delete(s.sid);
      if (!s.parent) this._out({ method: 'Target.detachedFromTarget', params: { sessionId: s.sid, targetId: tab.targetId } });
    }
  }

  // ---------- commands ----------

  async _command({ sessionId, method, params = {} }) {
    const browserSession = this.browserSessions.has(sessionId);
    if (browserSession && /^Target\.set(AutoAttach|DiscoverTargets)$/.test(method)) return {};
    if (sessionId && !browserSession) {
      const vs = this.sessions.get(sessionId);
      if (!vs) throw new Error(JSON.stringify({ code: -32001, message: 'Session with given id not found.' }));
      return this._pageCommand(vs, method, params);
    }
    const tab = params.targetId ? this.tabs.get(params.targetId) : null;
    const need = () => { if (!tab) throw new Error('No target with given id found'); return tab; };
    switch (method) {
      case 'Browser.getVersion': {
        const ua = this.hello.userAgent || '';
        return { protocolVersion: '1.3', product: (/Chrome\/[\d.]+/.exec(ua) || ['Chrome'])[0], revision: '', userAgent: ua, jsVersion: '' };
      }
      case 'Target.setDiscoverTargets':
        this.discover = Boolean(params.discover);
        if (this.discover) {
          for (const t of this.tabs.values()) this._out({ method: 'Target.targetCreated', params: { targetInfo: t.info } });
          await this._sync();
        }
        return {};
      case 'Target.setAutoAttach': {
        this.autoAttach = false;
        if (!params.autoAttach) return {};
        await this._sync();
        this.autoAttach = true;
        await Promise.all([...this.tabs.values()].map((t) => this._announce(t)));
        return {};
      }
      case 'Target.getTargets':
        await this._sync();
        return { targetInfos: [...this.tabs.values()].map((t) => t.info) };
      case 'Target.getTargetInfo': return { targetInfo: tab ? tab.info : { targetId: 'browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false } };
      case 'Target.attachToTarget': return { sessionId: (await this._open(need())).sid };
      case 'Target.detachFromTarget': {
        const vs = this.sessions.get(params.sessionId);
        if (vs) this._end(vs);
        this.browserSessions.delete(params.sessionId);
        return {};
      }
      case 'Target.attachToBrowserTarget': {
        const sid = crypto.randomBytes(16).toString('hex').toUpperCase();
        this.browserSessions.add(sid);
        return { sessionId: sid };
      }
      case 'Target.createTarget': {
        const { tabId } = await this._ask('create', { url: params.url || 'about:blank', active: params.background === false });   // the owner keeps the tab they are looking at
        // The tab needs a moment before Chrome lists it as a debugging target.
        for (let i = 0; i < 40; i++) {
          await this._sync();
          const t = this._byTab(tabId);
          if (t) {
            const why = this.autoAttach && this.refused.get(t.targetId);
            if (why) throw new Error(`The new tab opened, but Chrome does not let the extension control it: ${why}`);
            return { targetId: t.targetId };
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`The new tab cannot be controlled (${params.url})`);
      }
      case 'Target.closeTarget': await this._ask('close', { tabId: need().tabId }); await this._sync(); return { success: true };
      case 'Target.activateTarget': await this._ask('activate', { tabId: need().tabId }); return {};
      case 'Target.getBrowserContexts': return { browserContextIds: [] };
      case 'Browser.getWindowForTarget': return this._ask('window', { tabId: need().tabId });
      case 'Browser.setWindowBounds': return this._ask('setWindow', { windowId: params.windowId, bounds: params.bounds || {} });
      case 'Browser.setDownloadBehavior': return {};       // downloads go where the owner's Chrome puts them
      case 'Target.createBrowserContext': throw new Error('A separate browser context is not possible through the Turbo Browser extension');
      default: {
        // Cookies and storage are the same for the whole profile: any attached tab can answer.
        const any = /^Storage\./.test(method) && [...this.tabs.values()].find((t) => t.real.size);
        if (any) { const { browserContextId: _, ...rest } = params; return this._ask('cdp', { tabId: any.tabId, method, params: rest }); }
        throw new Error(`'${method}' is not available through the Turbo Browser extension`);
      }
    }
  }

  _cdp(vs, method, params) { return this._ask('cdp', { tabId: vs.tab.tabId, sessionId: vs.real || undefined, method, params }); }

  async _pageCommand(vs, method, params) {
    const st = vs.tab.real.get(vs.real);
    if (!st) throw new Error('Session closed: the tab was detached');
    const [domain, verb] = method.split('.');
    const tell = (m, p) => this._out({ sessionId: vs.sid, method: m, params: p });
    if (verb === 'enable' && GATED.has(domain)) {
      if (domain === 'Runtime' && st.on.has('Runtime') && !vs.domains.has('Runtime')) {
        // Chrome only tells the first session about script contexts that exist. Wait for our turn first: the client must
        // have the frame tree it asked for just before.
        await this._cdp(vs, method, params);
        for (const context of st.contexts.values()) tell('Runtime.executionContextCreated', { context });
        vs.domains.add(domain);
        return {};
      }
      vs.domains.add(domain);
      st.on.add(domain);
      if (domain === 'Fetch') st.fetchOwner = vs.sid;
    } else if (verb === 'disable' && GATED.has(domain)) {
      vs.domains.delete(domain);
      if (domain === 'Fetch' && st.fetchOwner !== vs.sid) return {};
      if ([...this._on(vs.tab, vs.real)].some((s) => s.domains.has(domain))) return {};
      st.on.delete(domain);
    }
    switch (method) {
      case 'Turbo.work': await this._ask('work', { tabId: vs.tab.tabId }); return {};
      case 'Turbo.idle': await this._ask('idle'); return {};
      case 'Turbo.group': return { targetIds: await this._ask('group') };
      case 'Turbo.tidy': return this._ask('tidy', { mine: params.mine || [], keep: params.keep || [] });
      case 'Page.setFontFamilies':       // Chrome accepts this once per connection
        if (st.fonts) return {};
        st.fonts = true;
        break;
      case 'Page.addScriptToEvaluateOnNewDocument': {
        const r = await this._cdp(vs, method, params);
        vs.scripts.add(r.identifier);
        return r;
      }
      case 'Page.removeScriptToEvaluateOnNewDocument': vs.scripts.delete(params.identifier); break;
      case 'Target.setAutoAttach': {
        const first = !vs.autoAttach;
        vs.autoAttach = Boolean(params.autoAttach);
        if (!vs.autoAttach) return {};
        if (first) for (const [real, p] of st.children) this._child(vs, real, p, false);
        if (st.autoAttached) return {};
        st.autoAttached = true;
        break;
      }
      case 'Target.detachFromTarget': {
        const c = this.sessions.get(params.sessionId);
        if (c?.parent === vs.sid) this._end(c);
        return {};
      }
      case 'Runtime.runIfWaitingForDebugger':
        if (st.waiting) { this._resume(vs, st); return {}; }
        break;
    }
    return this._cdp(vs, method, params);
  }

  /** A paused frame or worker runs once every session on it has said it is ready. */
  _resume(vs, st) {
    if (!st.waiting) return;
    st.waiting.delete(vs.sid);
    if (st.waiting.size) return;
    st.waiting = null;
    this._cdp(vs, 'Runtime.runIfWaitingForDebugger').catch(() => {});
  }

  _child(vs, real, params, waiting) {
    const c = this._session(vs.tab, real, vs.sid);
    if (waiting) vs.tab.real.get(real).waiting.add(c.sid);
    this._out({ sessionId: vs.sid, method: 'Target.attachedToTarget', params: { ...params, sessionId: c.sid, waitingForDebugger: waiting } });
  }

  _event({ tabId, sessionId: real = '', method, params = {} }) {
    const tab = this._byTab(tabId);
    const st = tab?.real.get(real);
    if (!st) return;
    if (method === 'Target.attachedToTarget') {
      const child = this._state();
      tab.real.set(params.sessionId, child);
      st.children.set(params.sessionId, params);
      const to = [...this._on(tab, real)].filter((s) => s.autoAttach);
      if (params.waitingForDebugger) child.waiting = new Set();
      for (const s of to) this._child(s, params.sessionId, params, Boolean(params.waitingForDebugger));
      // Nobody left to say it may run: let it run.
      if (child.waiting && !to.length) { child.waiting = null; this._ask('cdp', { tabId, sessionId: params.sessionId, method: 'Runtime.runIfWaitingForDebugger' }).catch(() => {}); }
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      st.children.delete(params.sessionId);
      tab.real.delete(params.sessionId);
      for (const s of [...this._on(tab, params.sessionId)]) {
        this.sessions.delete(s.sid);
        this._out({ sessionId: s.parent, method, params: { ...params, sessionId: s.sid } });
      }
      return;
    }
    if (method === 'Runtime.executionContextCreated') st.contexts.set(params.context.id, params.context);
    else if (method === 'Runtime.executionContextDestroyed') st.contexts.delete(params.executionContextId);
    else if (method === 'Runtime.executionContextsCleared') st.contexts.clear();
    const domain = method.split('.')[0];
    for (const s of this._on(tab, real)) {
      if (domain === 'Fetch' ? st.fetchOwner !== s.sid : GATED.has(domain) && !s.domains.has(domain)) continue;
      this._out({ sessionId: s.sid, method, params });
    }
  }
}
