// The local test form used by demo.mjs (README GIF) and inspect.mjs (landing page inspector).
export const FORM = `<!doctype html><meta charset="utf-8"><title>Apply: Frontend Developer</title>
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
