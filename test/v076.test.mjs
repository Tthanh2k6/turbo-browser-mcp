import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { BrowserManager } from '../src/browser-manager.mjs';
import { extractCleanText } from '../src/dom-engine.mjs';
import { TOOL_DEFINITIONS, dispatchToolCall, parseCliArgs } from '../src/index.mjs';
import { sanitizeTraceArgs } from '../src/trace.mjs';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));

const STRUCTURED_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Ergonomic Split Keyboard — Acme Store</title>
  <link rel="canonical" href="https://store.example.com/products/split-kb-v2" />
  <meta name="description" content="Wireless split mechanical keyboard with ZMK firmware." />
  <meta property="og:title" content="Ergonomic Split Keyboard v2" />
  <meta property="og:price:amount" content="189.00" />
  <meta name="twitter:card" content="summary_large_image" />
  <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@type": "Product",
      "name": "Ergonomic Split Keyboard v2",
      "sku": "ACME-KB-V2",
      "offers": { "@type": "Offer", "price": "189.00", "priceCurrency": "USD", "availability": "https://schema.org/InStock" }
    }
  </script>
</head>
<body>
  <header><nav>${Array.from({ length: 40 }, (_, i) => `<a href="/cat-${i}">Category ${i}</a>`).join('')}</nav></header>
  <main>
    <h1>Ergonomic Split Keyboard v2</h1>
    <p>Price: $189.00</p>
    ${Array.from({ length: 30 }, (_, i) => `<div class="promo-card"><button type="button">Add accessory ${i}</button><p>Marketing copy block ${i} with extra DOM nesting and styling classes.</p></div>`).join('')}
  </main>
  <script id="__NEXT_DATA__" type="application/json">
    {
      "page": "/products/[slug]",
      "query": { "slug": "split-kb-v2" },
      "buildId": "build-xyz-999",
      "props": {
        "pageProps": {
          "sku": "ACME-KB-V2",
          "stockCount": 14,
          "variants": ["Tactile Brown", "Linear Red"]
        }
      }
    }
  </script>
</body>
</html>`;

const EMPTY_META_HTML = `<!doctype html><html><head><title>Plain Page</title></head><body><p>Hello</p></body></html>`;

describe('v0.7.6 deliverables: structured extraction (JSON-LD/__NEXT_DATA__/meta) and MCP Flight Recorder (--trace)', () => {
  let server;
  let baseUrl;
  let manager;
  let tmpDir;

  before(async () => {
    tmpDir = path.join(ROOT_DIR, 'tmp', `v076-test-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    server = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsed.pathname === '/product') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(STRUCTURED_PAGE_HTML);
        return;
      }
      if (parsed.pathname === '/plain') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(EMPTY_META_HTML);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    manager = new BrowserManager({ mode: 'launch', headless: true });
  });

  after(async () => {
    await manager?.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('extract_clean_text(format="structured") extracts JSON-LD, __NEXT_DATA__ pageProps, and meta with 0 CSS selectors', async () => {
    const { page } = await manager.getPage();
    await page.goto(`${baseUrl}/product`, { waitUntil: 'domcontentloaded' });

    const res = await extractCleanText(page, { format: 'structured', maxChars: 6000 });
    assert.equal(res.format, 'structured');
    assert.equal(res.truncated, false);
    assert.deepEqual(res.sources, ['jsonLd', 'nextData', 'meta']);
    assert.equal(res.data.jsonLd[0].sku, 'ACME-KB-V2');
    assert.equal(res.data.jsonLd[0].offers.price, '189.00');
    assert.equal(res.data.nextData.page, '/products/[slug]');
    assert.equal(res.data.nextData.pageProps.stockCount, 14);
    assert.equal(res.data.nextData.buildId, undefined, 'Next.js buildId noise should be stripped');
    assert.equal(res.data.meta.canonical, 'https://store.example.com/products/split-kb-v2');
    assert.equal(res.data.meta['og:title'], 'Ergonomic Split Keyboard v2');
    assert.ok(res.text.length < STRUCTURED_PAGE_HTML.length / 4, 'Structured payload should be much smaller than raw HTML');
  });

  it('extract_clean_text(format="structured") reports a clear note on pages with no structured metadata', async () => {
    const { page } = await manager.getPage();
    await page.goto(`${baseUrl}/plain`, { waitUntil: 'domcontentloaded' });

    const res = await extractCleanText(page, { format: 'structured' });
    assert.deepEqual(res.sources, []);
    assert.match(res.note || '', /no structured/i);
  });

  it('batch_actions extract step supports format="structured" and schema lists it', async () => {
    const extractTool = TOOL_DEFINITIONS.find((t) => t.name === 'extract_clean_text');
    assert.ok(extractTool.inputSchema.properties.format.enum.includes('structured'));

    const res = await dispatchToolCall(manager, 'batch_actions', {
      steps: [
        { action: 'navigate', url: `${baseUrl}/product` },
        { action: 'extract', format: 'structured', maxChars: 4000 },
      ],
    });
    const parsed = JSON.parse(res.text);
    assert.equal(parsed.completed, 2);
    const extractStep = parsed.results?.[1];
    assert.ok(extractStep, 'extract step result should exist');
    assert.equal(extractStep.sources.includes('jsonLd'), true);
    assert.equal(extractStep.sources.includes('nextData'), true);
  });

  it('--trace CLI flag and MCP Flight Recorder log redacted JSONL events and enforce path confinement', async () => {
    const cli = parseCliArgs(['--trace', 'tmp/run.jsonl']);
    assert.equal(cli.envOverrides.TURBO_BROWSER_TRACE_PATH, 'tmp/run.jsonl');

    const traceFile = path.join(tmpDir, 'flight.jsonl');
    const prevTrace = process.env.TURBO_BROWSER_TRACE_PATH;
    const prevRoot = process.env.TURBO_BROWSER_SAVE_ROOT;
    process.env.TURBO_BROWSER_SAVE_ROOT = ROOT_DIR;
    process.env.TURBO_BROWSER_TRACE_PATH = traceFile;
    try {
      await dispatchToolCall(manager, 'tabs_batch', {
        operations: [{ action: 'open', url: `${baseUrl}/product?access_token=topsecret123` }],
      });
      await assert.rejects(() => dispatchToolCall(manager, 'nonexistent_tool', { password: 'MyPlainPassword' }));
    } finally {
      if (prevTrace === undefined) delete process.env.TURBO_BROWSER_TRACE_PATH;
      else process.env.TURBO_BROWSER_TRACE_PATH = prevTrace;
      if (prevRoot === undefined) delete process.env.TURBO_BROWSER_SAVE_ROOT;
      else process.env.TURBO_BROWSER_SAVE_ROOT = prevRoot;
    }

    const lines = fs.readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].tool, 'tabs_batch');
    assert.equal(lines[0].ok, true);
    assert.ok(lines[0].durationMs >= 0);
    assert.ok(lines[0].responseChars > 0);
    assert.ok(!JSON.stringify(lines[0]).includes('topsecret123'), 'URL secret must be redacted in trace');
    assert.equal(lines[1].tool, 'nonexistent_tool');
    assert.equal(lines[1].ok, false);
    assert.equal(lines[1].args.password, '<redacted>', 'Sensitive arg key must be masked');
    assert.match(lines[1].error, /Unknown tool/);

    // Verify sanitizeTraceArgs preserves $secret:NAME placeholders while masking raw credentials
    const clean = sanitizeTraceArgs({ password: 'abc', token: '$secret:API_TOK', url: 'https://x.test/?code=999' });
    assert.equal(clean.password, '<redacted>');
    assert.equal(clean.token, '$secret:API_TOK');
    assert.equal(clean.url, 'https://x.test/?code=<redacted>');
  });
});
