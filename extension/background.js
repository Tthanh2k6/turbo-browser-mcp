// Connects to the turbo-browser bridge on this computer and passes DevTools commands to tabs through chrome.debugger.
// All the logic lives in the bridge (src/extension-upstream.mjs); this file only relays.
// Both sides prove they know the secret in pair.json (written by `turbo-browser-mcp --extension`) without sending it.
let ws = null, ready = false, retry = 0;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
async function proof(secret, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}
const say = (o) => { if (ws?.readyState === 1) ws.send(JSON.stringify(o)); };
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
      me.send(JSON.stringify({
        proof: await proof(pair.secret, `extension:${m.hello}`),
        version: chrome.runtime.getManifest().version, userAgent: navigator.userAgent,
      }));
      ready = true; retry = 0;
      show('on', '#1a7f37', 'connected');
      return;
    }
    if (!m.id) return;
    try { me.send(JSON.stringify({ id: m.id, result: (await ops[m.op](m)) ?? {} })); }
    catch (err) { me.send(JSON.stringify({ id: m.id, error: String(err?.message || err) })); }
  };
  me.onclose = () => {
    clearInterval(beat);
    if (ws !== me) return;
    const was = ready;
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
}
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
  async attach({ tabId }) { await chrome.debugger.attach({ tabId }, '1.3'); attached.add(tabId); },
  async detach({ tabId }) { attached.delete(tabId); await chrome.debugger.detach({ tabId }); },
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

chrome.debugger.onEvent.addListener((src, method, params) => say({ ev: 'cdp', tabId: src.tabId, sessionId: src.sessionId, method, params }));
chrome.debugger.onDetach.addListener((src, reason) => { attached.delete(src.tabId); say({ ev: 'detached', tabId: src.tabId, reason }); });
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
