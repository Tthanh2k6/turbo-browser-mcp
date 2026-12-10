// Records a real smart_fill_form run and renders README GIF frames.
// Run from the repo root: node scripts/readme-demo/demo.mjs <outdir>, then frames.mjs <outdir>, then ffmpeg (see README of this folder).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const repo = process.cwd();
const { BrowserManager } = await import(pathToFileURL(path.join(repo, 'src/browser-manager.mjs')).href);
const { dispatchToolCall } = await import(pathToFileURL(path.join(repo, 'src/index.mjs')).href);
const out = process.argv[2];
fs.mkdirSync(out, { recursive: true });
const pdf = path.join(path.dirname(fileURLToPath(import.meta.url)), 'resume.pdf');

const FORM = `<!doctype html><meta charset="utf-8"><title>Apply: Frontend Developer</title>
<style>
body{font:15px/1.4 system-ui,Segoe UI,sans-serif;background:#f4f5f7;margin:0;color:#1d2230}
.card{max-width:560px;margin:22px auto;background:#fff;border:1px solid #dde1e8;border-radius:10px;padding:22px 26px}
h1{font-size:20px;margin:0 0 4px} p.s{margin:0 0 14px;color:#5b6475;font-size:13px}
.row{display:grid;grid-template-columns:150px 1fr;gap:10px;align-items:center;margin:9px 0}
label{font-size:13px;color:#39414f}
input,select,textarea{font:inherit;padding:6px 8px;border:1px solid #c7cdd8;border-radius:6px;width:100%;box-sizing:border-box}
textarea{height:54px}
.chk{display:flex;gap:8px;align-items:center;margin:10px 0 4px} .chk input{width:auto}
button{margin-top:12px;background:#2d5bff;color:#fff;border:0;border-radius:7px;padding:9px 18px;font:600 14px system-ui}
</style>
<div class="card"><h1>Frontend Developer</h1><p class="s">Remote · Contract</p>
<form onsubmit="document.title='SUBMITTED';return false">
<div class="row"><label for="n">Full name</label><input id="n"></div>
<div class="row"><label for="e">Email</label><input id="e" type="email"></div>
<div class="row"><label for="p">Phone</label><input id="p"></div>
<div class="row"><label for="c">Country</label><select id="c"><option value="">Select...</option><option>Vietnam</option><option>Singapore</option><option>United States</option></select></div>
<div class="row"><label for="y">Years of experience</label><input id="y" type="number"></div>
<div class="row"><label for="d">Earliest start date</label><input id="d" type="date"></div>
<div class="row"><label for="l">Portfolio URL</label><input id="l"></div>
<div class="row"><label for="r">Resume (PDF)</label><input id="r" type="file"></div>
<div class="row"><label for="m">Why this role?</label><textarea id="m"></textarea></div>
<div class="chk"><input id="a" type="checkbox"><label for="a">I agree to the privacy policy</label></div>
<button type="submit">Submit application</button>
</form></div>`;

const server = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end(FORM); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

const bm = new BrowserManager({ mode: 'launch', headless: true });
try {
  const opened = await dispatchToolCall(bm, 'tabs_batch', { operations: [{ action: 'open', url }] });
  const page = (await bm.getPage()).page;
  await page.setViewportSize({ width: 620, height: 640 });
  await page.screenshot({ path: path.join(out, 'shot0.png') });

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
  realCall.fields[7].file = pdf;
  const t0 = Date.now();
  const res = await dispatchToolCall(bm, 'smart_fill_form', realCall);
  const ms = Date.now() - t0;
  await page.screenshot({ path: path.join(out, 'shot1.png') });
  const title = await page.title();
  const text = typeof res === 'string' ? res : JSON.stringify(res);
  fs.writeFileSync(path.join(out, 'result.json'), text);
  fs.writeFileSync(path.join(out, 'call.json'), JSON.stringify(call, null, 1));
  fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify({ ms, title, resultChars: text.length }));
  console.log('ms', ms, 'title', title, 'chars', text.length);
  console.log(text.slice(0, 1500));
} finally {
  await bm.close().catch(() => {});
  server.close();
}
