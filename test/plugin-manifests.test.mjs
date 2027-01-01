// Plugin manifests (Claude Code plugin, Gemini CLI extension) must ship the same version as package.json.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (p) => JSON.parse(fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'));
const pkg = read('package.json');

describe('plugin manifests', () => {
  it('versions match package.json', () => {
    assert.equal(read('.claude-plugin/plugin.json').version, pkg.version);
    assert.equal(read('gemini-extension.json').version, pkg.version);
  });
  it('both start the published npm package over stdio', () => {
    for (const m of [read('.claude-plugin/plugin.json'), read('gemini-extension.json')]) {
      assert.deepEqual(m.mcpServers['turbo-browser'], { command: 'npx', args: ['-y', 'turbo-browser-mcp@latest'] });
    }
  });
  it('the Claude Code plugin reports the end of a turn to the extension', () => {
    const { hooks } = read(read('.claude-plugin/plugin.json').hooks.replace('./', ''));
    for (const event of ['Stop', 'SessionEnd']) {
      const script = /\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)/.exec(hooks[event][0].hooks[0].command)[1];
      assert.ok(fs.existsSync(new URL(`../${script}`, import.meta.url)));
      assert.ok(pkg.files.includes(script), 'the npm package ships it too');
    }
  });
  it('the marketplace lists the plugin from the repo root', () => {
    const mk = read('.claude-plugin/marketplace.json');
    assert.equal(mk.plugins[0].name, read('.claude-plugin/plugin.json').name);
    assert.equal(mk.plugins[0].source, './');
  });
});
