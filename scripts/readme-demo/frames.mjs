// Renders README GIF frames from the real run in <outdir> (shot0.png, shot1.png, call.json, result.json, meta.json).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = process.cwd();
const { loadPlaywright, resolveChromiumExecutable } = await import(pathToFileURL(path.join(repo, 'src/playwright-loader.mjs')).href);
const out = process.argv[2];
const b64 = (f) => 'data:image/png;base64,' + fs.readFileSync(path.join(out, f)).toString('base64');
const call = JSON.parse(fs.readFileSync(path.join(out, 'call.json'), 'utf8'));
const meta = JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8'));
const res = JSON.parse(JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8')).text);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const callLines = call.fields
  .map((f) => '  ' + esc(JSON.stringify(f).replace(/"(\w+)":/g, '$1: ').replace(/,(?=\w+: )/g, ', ')))
  .join(',\n');

const panels = [
  { shot: 'shot0.png', html: `<div class="who">You, to your agent</div><div class="say">“Apply to this job with my details and resume. Don’t submit.”</div>` },
  { shot: 'shot0.png', html: `<div class="who">Agent → turbo-browser</div><pre><b>smart_fill_form</b>({ fields: [\n${callLines}\n]})</pre>` },
  {
    shot: 'shot1.png', mark: true,
    html: `<div class="who">turbo-browser → agent</div><pre>filledCount: <b>${res.filledCount}</b>\nskipped: ${res.skipped.length}\nstoppedBeforeSubmit: <b>${res.stoppedBeforeSubmit}</b>\nsubmitButtons: ["${esc(res.submitButtons[0].text)}"]\nelapsed: ${res.elapsedMs} ms</pre><div class="note">Ten fields, the PDF included, in one call. The Submit button is left for you.</div>`,
  },
  {
    shot: 'shot1.png', mark: true,
    html: `<div class="who">Try it</div><div class="note">That form took one smart_fill_form call. A step-by-step browser MCP took 11 turns on a similar 10-field form (benchmark in the README).</div><div class="cmd">npx -y turbo-browser-mcp</div>`,
  },
];

const page = (p) => `<!doctype html><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;width:1100px;height:600px;background:#EEF1F6;font:16px/1.45 "Segoe UI",system-ui,sans-serif;color:#0E1726;display:flex}
.l{width:470px;padding:34px 30px;display:flex;flex-direction:column;justify-content:center;gap:14px}
.r{flex:1;display:flex;align-items:center;justify-content:center;position:relative}
.r img{width:560px;border-radius:10px;box-shadow:0 8px 28px rgba(14,23,38,.18)}
.who{font:600 12px/1 Consolas,monospace;letter-spacing:.08em;text-transform:uppercase;color:#FF5A1F}
.say{font-size:27px;line-height:1.3;font-weight:600}
pre{margin:0;background:#0E1726;color:#DCE3F0;border-radius:10px;padding:16px 16px;font:12.5px/1.5 Consolas,monospace;white-space:pre-wrap}
pre b{color:#FF8A5C;font-weight:600}
.note{font-size:16px;color:#2c3a52}
.big{font-size:64px;font-weight:800;letter-spacing:-.03em;line-height:1}
.cmd{font:15px Consolas,monospace;background:#fff;border:1px solid #cdd5e3;border-radius:8px;padding:10px 12px;width:max-content}
.brand{position:absolute;right:20px;bottom:14px;font:600 13px Consolas,monospace;color:#5b6884}
.hl{position:absolute;border:3px solid #FF5A1F;border-radius:9px;pointer-events:none}
</style><div class="l">${p.html}</div><div class="r"><img src="${b64(p.shot)}">${p.mark ? '<div class="hl" style="left:62px;top:520px;width:162px;height:40px;display:none"></div>' : ''}<div class="brand">turbo-browser-mcp</div></div>`;

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ headless: true, ...resolveChromiumExecutable(chromium, true) });
const pg = await browser.newPage({ viewport: { width: 1100, height: 600 } });
for (let i = 0; i < panels.length; i++) {
  await pg.setContent(page(panels[i]));
  await pg.screenshot({ path: path.join(out, `frame${i}.png`) });
}
await browser.close();
console.log('frames', panels.length, meta);
