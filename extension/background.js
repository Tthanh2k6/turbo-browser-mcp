// Connects to the turbo-browser bridge on this computer and passes DevTools commands to tabs through chrome.debugger.
// All the logic lives in the bridge (src/extension-upstream.mjs); this file only relays.
// Both sides prove they know the secret in pair.json (written by `turbo-browser-mcp --extension`) without sending it.
let ws = null, ready = false, retry = 0;
// Tells the bridge's log whether a lost connection was this worker being stopped (new boot id) or only the socket.
const boot = crypto.randomUUID().slice(0, 8), started = Date.now();
let last = null;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
async function proof(secret, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}
// Nothing before the handshake is done: the bridge would take an event for a wrong proof and hang up.
const say = (o) => { if (ready && ws?.readyState === 1) ws.send(JSON.stringify(o)); };
function show(text, color, title) {
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setTitle({ title: `Turbo Browser: ${title}` });
}

async function connect() {
  if (ws) return;
  let pair;
  try { pair = await (await fetch(chrome.runtime.getURL('pair.json'))).json(); } catch { show('!', '#b3261e', 'run turbo-browser-mcp --extension first'); return; }
  if (ws) return;
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
  const me = ws = new WebSocket(`ws://127.0.0.1:${pair.port}/extension?nonce=${nonce}`);
  const beat = setInterval(() => { if (ready && ws === me) say({ ping: 1 }); }, 20000);   // also keeps this worker alive
  me.onmessage = async (e) => {
    const m = JSON.parse(e.data);
    if (!ready) {
      if (!m.hello || m.proof !== await proof(pair.secret, `bridge:${nonce}`)) { me.close(); return; }
      await clean;
      me.send(JSON.stringify({
        proof: await proof(pair.secret, `extension:${m.hello}`),
        version: chrome.runtime.getManifest().version, userAgent: navigator.userAgent,
        boot, started, ...(last ? { last } : {}),
      }));
      ready = true; retry = 0;
      show('on', '#1a7f37', 'connected');
      return;
    }
    if (!m.id) return;
    try { me.send(JSON.stringify({ id: m.id, result: (await ops[m.op](m)) ?? {} })); }
    catch (err) { me.send(JSON.stringify({ id: m.id, error: String(err?.message || err) })); }
  };
  me.onclose = (e) => {
    clearInterval(beat);
    if (ws !== me) return;
    const was = ready;
    if (was) last = { at: Date.now(), code: e.code, reason: e.reason, clean: e.wasClean };
    ws = null; ready = false;
    show('', '#666666', 'not connected');
    if (was) detachAll();
    // Quick tries while this worker is awake; the alarm wakes it again every 30 s.
    if (retry++ < 8) setTimeout(connect, 2500);
  };
}

const attached = new Set();
function detachAll() {
  for (const tabId of attached) chrome.debugger.detach({ tabId }).catch(() => {});
  attached.clear();
  hold();
}
// Chrome stops a worker that does not answer its ping in time, which happens on a busy computer because this process runs
// at the lowest priority. Every tab connection would go with it. Chrome leaves a worker alone while a debugger is attached
// to it, so this one attaches to itself for as long as it controls tabs.
let held = null, holding = Promise.resolve();
function hold() {
  holding = holding.then(async () => {
    if (attached.size && !held) {
      const me = (await chrome.debugger.getTargets()).find((t) => t.url === location.href);
      await chrome.debugger.attach({ targetId: me.id }, '1.3');
      held = { targetId: me.id };
    } else if (!attached.size && held) {
      const was = held;
      held = null;
      await chrome.debugger.detach(was);
    }
  }).catch(() => {});
}
// A worker that was stopped leaves its tabs attached, and Chrome then refuses to attach them again: let go of them first.
const clean = chrome.debugger.getTargets().then((all) => Promise.all(all.filter((t) => t.attached).map((t) =>
  chrome.debugger.detach(t.tabId ? { tabId: t.tabId } : { targetId: t.id }).catch(() => {})))).catch(() => {});
async function state(tab) {
  const w = await chrome.windows.get(tab.windowId);
  return { windowId: w.id, bounds: { left: w.left, top: w.top, width: w.width, height: w.height, windowState: w.state } };
}

const ops = {
  async tabs() {
    const [targets, tabs] = await Promise.all([chrome.debugger.getTargets(), chrome.tabs.query({})]);
    const byId = new Map(tabs.map((t) => [t.id, t]));
    return targets.filter((t) => t.type === 'page' && byId.has(t.tabId)).map((t) => {
      const tab = byId.get(t.tabId);
      return { targetId: t.id, tabId: t.tabId, url: t.url, title: t.title, opener: tab.openerTabId, discarded: tab.discarded, windowId: tab.windowId };
    });
  },
  async attach({ tabId }) { await chrome.debugger.attach({ tabId }, '1.3'); attached.add(tabId); hold(); },
  async detach({ tabId }) { attached.delete(tabId); hold(); await chrome.debugger.detach({ tabId }); },
  cdp: ({ tabId, sessionId, method, params }) => chrome.debugger.sendCommand(sessionId ? { tabId, sessionId } : { tabId }, method, params || {}),
  async create({ url, active, windowId }) { return { tabId: (await chrome.tabs.create({ url, active, ...(windowId ? { windowId } : {}) })).id }; },
  async close({ tabId }) { await chrome.tabs.remove(tabId); },
  async activate({ tabId }) {
    const tab = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  },
  async window({ tabId }) { return state(await chrome.tabs.get(tabId)); },
  async setWindow({ windowId, bounds }) {
    const { windowState, ...size } = bounds;
    await chrome.windows.update(windowId, { ...size, ...(windowState ? { state: windowState } : {}) });
  },
  reload() { setTimeout(() => chrome.runtime.reload(), 100); },
};

chrome.debugger.onEvent.addListener((src, method, params) => src.tabId && say({ ev: 'cdp', tabId: src.tabId, sessionId: src.sessionId, method, params }));
chrome.debugger.onDetach.addListener((src, reason) => {
  if (!src.tabId) { held = null; return; }
  attached.delete(src.tabId);
  hold();
  say({ ev: 'detached', tabId: src.tabId, reason });
});
const changed = () => say({ ev: 'tabs' });
chrome.tabs.onCreated.addListener(changed);
chrome.tabs.onRemoved.addListener(changed);
chrome.tabs.onReplaced.addListener(changed);
chrome.tabs.onUpdated.addListener((_, c) => { if (c.url || c.title || c.status || c.discarded !== undefined) changed(); });
chrome.alarms.create('connect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => { retry = 0; connect(); });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.action.onClicked.addListener(() => { retry = 0; connect(); });
connect();
