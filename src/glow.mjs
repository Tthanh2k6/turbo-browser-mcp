// While an agent works in a tab of the owner's Chrome, the page gets a glowing edge so the owner sees which tab is in use.
// It stays between calls, while the agent thinks, and goes when the work is closed or nothing was asked for three minutes.
// Used on a remote-debugging connection only: through the extension, the extension draws the edge (extension/background.js).
// One element outside <body> with a closed shadow root, no pointer events and no text: snapshots, clicks and page text do
// not notice it. Styled through the CSSOM because a page's CSP can forbid <style>.
const TAG = 'turbo-glow';

function edge([tag, on, keepMs]) {
  let host = document.querySelector(`html > ${tag}`);
  if (!on) {
    if (!host) return;
    clearTimeout(host.turboTimer);
    host.style.opacity = '0';
    host.turboTimer = setTimeout(() => host.remove(), 400);
    return;
  }
  if (!host) {
    host = document.createElement(tag);
    host.setAttribute('aria-hidden', 'true');
    const set = (el, css) => { for (const [k, v] of Object.entries(css)) el.style.setProperty(k, v, 'important'); };
    set(host, { all: 'initial', position: 'fixed', inset: '0', 'z-index': '2147483647', 'pointer-events': 'none', transition: 'opacity .35s' });
    host.style.opacity = '0';
    const ring = document.createElement('div');
    set(ring, { position: 'absolute', inset: '0', 'pointer-events': 'none', 'box-shadow': 'inset 0 0 0 5px #ff8a14, inset 0 0 22px 8px rgba(255,138,20,.85), inset 0 0 90px 18px rgba(255,160,50,.5)' });
    host.attachShadow({ mode: 'closed' }).append(ring);
    document.documentElement.append(host);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      ring.animate([{ opacity: 1 }, { opacity: 0.7 }, { opacity: 1 }], { duration: 2400, iterations: Infinity, easing: 'ease-in-out' });
    }
    void host.offsetWidth;
  }
  host.style.opacity = '1';
  // The server may be gone before it can switch the edge off.
  clearTimeout(host.turboTimer);
  host.turboTimer = setTimeout(() => host.remove(), keepMs);
}

/** Tools that show the page to someone (a picture, a person's turn) work without the edge. */
const PLAIN = new Set(['capture_page', 'wait_for_human']);

export class Glow {
  constructor({ enabled, lingerMs = 180000, keepMs = 230000 } = {}) {
    this.enabled = enabled ?? (process.env.TURBO_BROWSER_GLOW !== 'false' && !process.env.NODE_TEST_CONTEXT);
    this.lingerMs = lingerMs;
    this.keepMs = keepMs;
    this.pages = new Map();       // page -> listener that draws the edge again after a navigation
    this.plain = 0;
    this.running = 0;
  }

  // Never awaited by a tool call: a busy page must not make the call slower.
  _draw(page, on) { return page.evaluate(edge, [TAG, on, this.keepMs]).catch(() => {}); }

  begin(tool) {
    this.running++;
    clearTimeout(this.timer);
    if (!PLAIN.has(tool)) return;
    this.plain++;
  }

  /** The page a call is about to use. For a picture the edge is taken off first. */
  async use(page) {
    if (!this.enabled) return;
    if (this.plain) {
      if (this.pages.has(page)) {
        this._forget(page);
        await Promise.race([page.evaluate((t) => document.querySelector(`html > ${t}`)?.remove(), TAG).catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
      }
      return;
    }
    if (!this.pages.has(page)) {
      const again = () => { void this._draw(page, true); };
      this.pages.set(page, again);
      page.on('domcontentloaded', again);
    }
    void this._draw(page, true);
  }

  _forget(page) {
    page.off('domcontentloaded', this.pages.get(page));
    this.pages.delete(page);
  }

  end(tool) {
    this.running = Math.max(0, this.running - 1);
    if (PLAIN.has(tool)) this.plain = Math.max(0, this.plain - 1);
    if (this.running || !this.pages.size) return;
    this.timer = setTimeout(() => this.stop(), this.lingerMs);
    this.timer.unref?.();
  }

  /** The work is over: called when the agent closes its tabs, or after a quiet while. */
  stop() {
    clearTimeout(this.timer);
    for (const page of [...this.pages.keys()]) {
      this._forget(page);
      if (!page.isClosed()) void this._draw(page, false);
    }
  }
}
