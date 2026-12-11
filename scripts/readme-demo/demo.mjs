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

const { FORM } = await import(pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'form.mjs')).href);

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
