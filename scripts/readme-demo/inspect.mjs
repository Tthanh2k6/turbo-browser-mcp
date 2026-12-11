// Records what the agent reads and sends on the local test form, for the inspector on browser.lightwren.com.
// Run from the repo root: node scripts/readme-demo/inspect.mjs <outdir>
// Writes inspect.txt (inspect_compact output), boxes.json (where each ref sits on the page),
// call.json + fill.txt (smart_fill_form), submit.txt (a click on Submit without allowSubmit),
// tokens.json (tiktoken o200k_base, counted the way benchmarks/benchmark.mjs counts: call JSON + newline + result).
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = process.cwd();
const { BrowserManager } = await import(pathToFileURL(path.join(repo, 'src/browser-manager.mjs')).href);
const { dispatchToolCall } = await import(pathToFileURL(path.join(repo, 'src/index.mjs')).href);
const { FORM } = await import(pathToFileURL(path.join(here, 'form.mjs')).href);
const out = process.argv[2];
fs.mkdirSync(out, { recursive: true });

const server = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end(FORM); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

const bm = new BrowserManager({ mode: 'launch', headless: true });
try {
  await dispatchToolCall(bm, 'tabs_batch', { operations: [{ action: 'open', url }] });
  const page = (await bm.getPage()).page;
  await page.setViewportSize({ width: 620, height: 640 });

  const snap = await dispatchToolCall(bm, 'inspect_compact', {});
  fs.writeFileSync(path.join(out, 'inspect.txt'), snap.text);
  const boxes = await page.evaluate(() => [...document.querySelectorAll('[data-tbm-ref]')].map((el) => {
    const r = el.getBoundingClientRect();
    return { ref: el.getAttribute('data-tbm-ref'), tag: el.tagName.toLowerCase(), id: el.id, x: r.x, y: r.y, w: r.width, h: r.height };
  }));
  fs.writeFileSync(path.join(out, 'boxes.json'), JSON.stringify(boxes, null, 1));

  const call = {
    fields: [
      { keys: 'Full name', value: 'Linh Nguyen' },
      { keys: 'Email', value: 'linh@example.com' },
      { keys: 'Phone', value: '+84 90 123 4567' },
      { keys: 'Country', option: 'Vietnam' },
      { keys: 'Years of experience', value: '4' },
      { keys: 'Earliest start date', value: '2027-01-15' },
      { keys: 'Portfolio URL', value: 'https://linh.dev' },
      { keys: 'Resume', file: 'resume.pdf' },
      { keys: 'Why this role?', value: 'I build accessible React UIs and want to work on design systems.' },
      { check: 'I agree to the privacy policy' },
    ],
  };
  const realCall = JSON.parse(JSON.stringify(call));
  realCall.fields[7].file = path.join(here, 'resume.pdf');
  const fill = await dispatchToolCall(bm, 'smart_fill_form', realCall);
  fs.writeFileSync(path.join(out, 'call.json'), JSON.stringify(call, null, 1));
  fs.writeFileSync(path.join(out, 'fill.txt'), fill.text);

  const click = await dispatchToolCall(bm, 'act_fast', { action: 'click', text: 'Submit application' });
  fs.writeFileSync(path.join(out, 'submit.txt'), click.text + '\npage title after click: ' + (await page.title()));
  const py = 'import sys,json,tiktoken\nenc=tiktoken.get_encoding("o200k_base")\nprint(json.dumps({k:len(enc.encode(v)) for k,v in json.load(sys.stdin).items()}))';
  const payloads = { inspect_compact: snap.text, smart_fill_form: JSON.stringify(call) + '\n' + fill.text, submit_click: click.text };
  const tk = spawnSync('python', ['-X', 'utf8', '-c', py], { input: JSON.stringify(payloads), encoding: 'utf8' });
  if (tk.status === 0) fs.writeFileSync(path.join(out, 'tokens.json'), tk.stdout.trim());
  else console.error('token count skipped: needs python with tiktoken');
  console.log(tk.stdout);
  console.log(snap.text, '\n---\n', fill.text, '\n---\n', click.text, '\ntitle:', await page.title());
} finally {
  await bm.close().catch(() => {});
  server.close();
}
