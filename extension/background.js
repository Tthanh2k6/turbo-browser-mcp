// Connects to the turbo-browser bridge on this computer and passes DevTools commands to tabs through chrome.debugger.
// All the logic lives in the bridge (src/extension-upstream.mjs); this file only relays.
// Both sides prove they know the secret in pair.json (written by `turbo-browser-mcp --extension`) without sending it.
let ws = null, ready = false, retry = 0;
// Tells the bridge's log whether a lost connection was this worker being stopped (new boot id) or only the socket.
const boot = crypto.randomUUID().slice(0, 8), started = Date.now();
let last = null;
// Keep equal to the version in manifest.json. After an update Chrome can run the old worker under the new manifest, so the
// manifest alone does not say which code this is.
const CODE = '0.1.7';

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
        version: chrome.runtime.getManifest().version, code: CODE, userAgent: navigator.userAgent,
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

// One tab group for all agents and all sessions, never a new one each time. Chrome gives a group another id after every
// start, so it is found by its name; groups left over under that name are merged into it. Tabs an agent opens go in; the
// owner's tabs stay where they are. Two states: waiting, and working (hourglass, and a glowing edge around the tabs in use).
// Working starts with the first real command and lasts through the pauses in which the agent thinks. It ends when the agent
// says so (it closed its tabs, or its turn is over: scripts/idle.mjs) or after ten minutes without any command.
// The end of a turn does not say whose turn it was, and another session may be in the middle of a command. So it only counts
// once no command waits for its answer in a tab in use and nothing happened there for CALM ms.
const IDLE = '\u2705 Turbo', BUSY = '\u23F3 Turbo', NAMES = [IDLE, BUSY, 'Turbo', '\u25CF Turbo'], QUIET = 600000;
let CALM = 20000, lastUse = 0, calmTimer = null;
const born = new Map(), used = new Map(), lit = new Set(), waiting = new Map();     // waiting: tabId -> commands without an answer yet
let groupId = null, busy = false, idleTimer = null, turn = Promise.resolve();
const inTurn = (fn) => (turn = turn.then(fn, fn).catch(() => {}));
async function findGroup() {
  if (groupId !== null) { try { return await chrome.tabGroups.get(groupId); } catch { groupId = null; } }
  const [first, ...rest] = (await chrome.tabGroups.query({})).filter((g) => NAMES.includes(g.title));
  if (!first) return null;
  groupId = first.id;
  for (const g of rest) {
    const ids = (await chrome.tabs.query({ groupId: g.id })).map((t) => t.id);
    if (ids.length) await chrome.tabs.group({ groupId, tabIds: ids });
  }
  return first;
}
async function nameGroup() {
  const g = await findGroup(), title = busy ? BUSY : IDLE, color = busy ? 'orange' : 'green';
  if (g && (g.title !== title || g.color !== color)) await chrome.tabGroups.update(g.id, { title, color });
}
async function intoGroup(tabId) {
  await findGroup();
  groupId = await chrome.tabs.group({ tabIds: [tabId], ...(groupId === null ? {} : { groupId }) });
  await nameGroup();
  await dropEmpty(tabId);
}
// Empty tabs only keep the window and the group open: one is enough, and none is needed beside a tab in use.
async function dropEmpty(tabId = null) {
  if (!await findGroup()) return;
  const now = Date.now(), all = await chrome.tabs.query({ groupId });
  const empty = all.filter((t) => t.id !== tabId && t.url === 'about:blank' && now - (born.get(t.id) || 0) > 60000 && now - (used.get(t.id) || 0) > 60000);
  if (empty.length === all.length) empty.shift();
  if (empty.length) await chrome.tabs.remove(empty.map((t) => t.id));
}
/** The work is over: close the tabs of the group, also those a session left behind that is gone, and leave one empty tab.
 *  Not the tabs to keep, and not one that somebody else worked in during the last ten minutes. */
async function tidy(mine, keep) {
  if (!await findGroup()) return { closed: 0 };
  const now = Date.now(), ids = new Map((await chrome.debugger.getTargets()).filter((t) => t.tabId).map((t) => [t.tabId, t.id]));
  const all = await chrome.tabs.query({ groupId }), stays = [], goes = [];
  for (const t of all) {
    const id = ids.get(t.id);
    (keep.includes(id) || (!mine.includes(id) && now - (used.get(t.id) || 0) < QUIET) ? stays : goes).push(t);
  }
  if (!stays.length) {
    const empty = goes.findIndex((t) => t.url === 'about:blank');
    if (empty >= 0) goes.splice(empty, 1);
    else {
      const tab = await chrome.tabs.create({ url: 'about:blank', active: false, windowId: all[0]?.windowId });
      await chrome.tabs.group({ groupId, tabIds: [tab.id] });
    }
  }
  if (goes.length) await chrome.tabs.remove(goes.map((t) => t.id));
  return { closed: goes.length, targets: goes.map((t) => ids.get(t.id)) };
}

// Runs in the page. One element outside <body> with a closed shadow root, no text and no pointer events, so snapshots and
// clicks do not notice it. Styled through the CSSOM because a page's CSP can forbid <style>.
function edge(mode, keepMs) {
  const tag = 'turbo-glow', root = document.documentElement;
  let host = root && root.querySelector(`:scope > ${tag}`);
  if (mode === 'hide' || mode === 'show') { if (host) host.style.setProperty('display', mode === 'hide' ? 'none' : 'block', 'important'); return; }
  if (mode === 'off') { if (host) { host.style.setProperty('opacity', '0', 'important'); setTimeout(() => host.remove(), 500); } return; }
  if (!root) return;
  if (!host) {
    host = document.createElement(tag);
    host.setAttribute('aria-hidden', 'true');
    const set = (el, css) => { for (const [k, v] of Object.entries(css)) el.style.setProperty(k, v, 'important'); return el; };
    set(host, { all: 'initial', display: 'block', position: 'fixed', inset: '0', 'z-index': '2147483647', 'pointer-events': 'none', transition: 'opacity .4s' });
    const ring = set(document.createElement('div'), { position: 'absolute', inset: '0', 'pointer-events': 'none',
      'box-shadow': 'inset 0 0 0 6px #ff8a14, inset 0 0 26px 12px rgba(255,138,20,.9), inset 0 0 110px 26px rgba(255,160,50,.55)' });
    host.attachShadow({ mode: 'closed' }).append(ring);
    root.append(host);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) ring.animate([{ opacity: 1 }, { opacity: 0.68 }, { opacity: 1 }], { duration: 2400, iterations: Infinity, easing: 'ease-in-out' });
  }
  host.style.setProperty('opacity', '1', 'important');
  clearTimeout(host.turboTimer);      // nobody may be left to switch it off
  host.turboTimer = setTimeout(() => host.remove(), keepMs);
}
const paint = (tabId, mode) => chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: `(${edge})(${JSON.stringify(mode)},${QUIET + 60000})` }).catch(() => {});

/** Commands that only somebody at work sends. Reading a page looks the same as what every client sends to every tab when it
 *  connects or lists, so for that the server says which tab it is about to use (Turbo.work). */
const isWork = (method) => method.startsWith('Input.') || method === 'Page.navigate' || method === 'Page.reload' || method === 'DOM.setFileInputFiles';
function work(tabId) {
  used.set(tabId, lastUse = Date.now());
  clearTimeout(idleTimer);
  idleTimer = setTimeout(rest, QUIET);
  if (!lit.has(tabId)) { lit.add(tabId); void paint(tabId, 'on'); }
  if (!busy) { busy = true; inTurn(nameGroup); }
}
/** Somebody's turn is over: wait for the others. A command that never gets an answer is ended by idleTimer. */
function idle() {
  clearTimeout(calmTimer);
  const running = [...lit].some((id) => waiting.has(id)), left = running ? CALM : lastUse + CALM - Date.now();
  if (!busy || (!running && left <= 0)) rest();
  else calmTimer = setTimeout(idle, left);
}
async function counted(tabId, send) {
  waiting.set(tabId, (waiting.get(tabId) || 0) + 1);
  try { return await send(); } finally {
    const n = waiting.get(tabId) - 1;
    if (n > 0) waiting.set(tabId, n); else waiting.delete(tabId);
    if (lit.has(tabId)) lastUse = Date.now();
  }
}
function rest() {
  clearTimeout(idleTimer);
  clearTimeout(calmTimer);
  for (const tabId of lit) void paint(tabId, 'off');
  lit.clear();
  if (busy) { busy = false; inTurn(nameGroup); }
  inTurn(() => dropEmpty());
}

const ops = {
  async tabs() {
    const [targets, tabs] = await Promise.all([chrome.debugger.getTargets(), chrome.tabs.query({})]);
    const byId = new Map(tabs.map((t) => [t.id, t]));
    return targets.filter((t) => t.type === 'page' && byId.has(t.tabId)).map((t) => {
      const tab = byId.get(t.tabId);
      return { targetId: t.id, tabId: t.tabId, url: t.url, title: t.title, opener: openers.get(t.tabId) ?? tab.openerTabId, discarded: tab.discarded, windowId: tab.windowId };
    });
  },
  async attach({ tabId }) { await chrome.debugger.attach({ tabId }, '1.3'); attached.add(tabId); hold(); },
  async detach({ tabId }) {
    if (lit.delete(tabId)) await paint(tabId, 'off');
    attached.delete(tabId);
    hold();
    await chrome.debugger.detach({ tabId });
  },
  async cdp({ tabId, sessionId, method, params }) {
    const send = () => counted(tabId, () => chrome.debugger.sendCommand(sessionId ? { tabId, sessionId } : { tabId }, method, params || {}));
    if (method === 'Page.captureScreenshot' && lit.has(tabId)) {
      await paint(tabId, 'hide');
      try { return await send(); } finally { void paint(tabId, 'show'); }
    }
    if (isWork(method)) work(tabId);
    return send();
  },
  idle,
  work: ({ tabId }) => work(tabId),
  async group() {
    const g = await findGroup(), inside = g ? new Set((await chrome.tabs.query({ groupId: g.id })).map((t) => t.id)) : new Set();
    return (await chrome.debugger.getTargets()).filter((t) => inside.has(t.tabId)).map((t) => t.id);
  },
  async tidy({ mine = [], keep = [] }) {
    let r;
    await inTurn(async () => { r = await tidy(mine, keep); });
    rest();
    return r;
  },
  async create({ url, active, windowId }) {
    const tab = await chrome.tabs.create({ url, active, ...(windowId ? { windowId } : {}) });
    born.set(tab.id, Date.now());
    inTurn(() => intoGroup(tab.id));
    return { tabId: tab.id };
  },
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
// Chrome names the tab the owner looks at as the opener, also when a link was clicked in an agent's tab behind it.
const opening = [], openers = new Map();
chrome.debugger.onEvent.addListener((src, method) => { if (method === 'Page.windowOpen' && src.tabId) opening.push({ tabId: src.tabId, at: Date.now() }); });
chrome.tabs.onCreated.addListener((tab) => {
  while (opening.length && Date.now() - opening[0].at > 3000) opening.shift();      // a popup that was blocked
  if (tab.openerTabId !== undefined && opening.length) openers.set(tab.id, opening.shift().tabId);
  changed();
});
chrome.tabs.onRemoved.addListener((id) => { born.delete(id); used.delete(id); lit.delete(id); openers.delete(id); changed(); });
chrome.tabs.onReplaced.addListener(changed);
chrome.tabs.onUpdated.addListener((id, c) => {
  if (c.status && lit.has(id)) void paint(id, 'on');     // a new document starts without the edge
  if (c.url || c.title || c.status || c.discarded !== undefined) changed(); });
chrome.alarms.create('connect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => { retry = 0; connect(); });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.action.onClicked.addListener(() => { retry = 0; connect(); });
connect();
