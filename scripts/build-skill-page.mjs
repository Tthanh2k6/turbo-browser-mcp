// Writes docs/skill.md (browser.lightwren.com/skill.md): the bundled skill plus a setup section.
// Run after editing skills/turbo-browser/SKILL.md: node scripts/build-skill-page.mjs
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKILL = new URL('../skills/turbo-browser/SKILL.md', import.meta.url);
const PAGE = new URL('../docs/skill.md', import.meta.url);

const SETUP = `## Setup

Skip this section if the \`tabs_batch\` and \`smart_fill_form\` tools are already available.

turbo-browser-mcp is an MCP server that runs on the user's computer. It needs Node 20 or newer and Chrome, Edge, Brave or Chromium. Ask the user before you install it or change their MCP settings.

Claude Code:

\`\`\`bash
claude mcp add turbo-browser -- npx -y turbo-browser-mcp
\`\`\`

Gemini CLI:

\`\`\`bash
gemini extensions install https://github.com/Tthanh2k6/turbo-browser-mcp
\`\`\`

Clients with an \`mcpServers\` JSON config (Cursor, Claude Desktop and others):

\`\`\`json
{ "mcpServers": { "turbo-browser": { "command": "npx", "args": ["-y", "turbo-browser-mcp"] } } }
\`\`\`

Most clients need a restart before the tools show up. If they don't, run \`npx -y turbo-browser-mcp --doctor\` and tell the user what it reports.

By default the server first tries a Chrome that is already listening on \`http://127.0.0.1:9222\`, where the user may be signed in. Otherwise it starts its own headless browser. Options and limits: https://github.com/Tthanh2k6/turbo-browser-mcp#readme

`;

export function buildSkillPage() {
  const skill = fs.readFileSync(SKILL, 'utf8').replace(/\r\n/g, '\n');
  const at = skill.indexOf('\n## 1. ') + 1;
  if (!at) throw new Error('SKILL.md has no "## 1. " heading to put the setup section before');
  return skill.slice(0, at) + SETUP + skill.slice(at);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  fs.writeFileSync(PAGE, buildSkillPage());
  console.log(`wrote ${fileURLToPath(PAGE)}`);
}
