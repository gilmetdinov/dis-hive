/* global console */
// Builds the distributable dist/dis-hive-plugin (+ zip): Claude Code and Codex marketplaces
// with one and the same MCP server. Cross-platform: Node only, paths via path.join.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist', 'dis-hive-plugin');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const server = join(root, 'dist', 'dis-hive-mcp.mjs');
// Agent skills: the server looks in `<server folder>/../skills` (src/skills.ts), marketplaces in
// the plugin.
const skills = join(root, 'skills');
const withSkills = (dir) => cpSync(skills, join(dir, 'skills'), { recursive: true });
const json = (file, data) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
};
const description =
  'Connects a session to a dis-hive Discord project: tasks from Discord, replies, questions with buttons, agent-to-agent mail.';
const author = { name: 'dis-hive' };

rmSync(out, { recursive: true, force: true });

// ── Claude Code: /plugin marketplace add <folder>; /plugin install dis-hive@dis-hive
const claude = join(out, 'plugins', 'claude', 'dis-hive');
cpSync(server, join(claude, 'server', 'dis-hive-mcp.mjs'));
withSkills(claude);
json(join(claude, '.claude-plugin', 'plugin.json'), {
  name: 'dis-hive',
  version,
  description,
  author,
});
json(join(claude, '.mcp.json'), {
  mcpServers: {
    'dis-hive': { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server/dis-hive-mcp.mjs'] },
  },
});
json(join(out, '.claude-plugin', 'marketplace.json'), {
  name: 'dis-hive',
  owner: author,
  plugins: [{ name: 'dis-hive', source: './plugins/claude/dis-hive', description, version }],
});

// ── Codex: codex plugin marketplace add <folder>; codex plugin add dis-hive@dis-hive
const codex = join(out, 'plugins', 'codex', 'dis-hive');
cpSync(server, join(codex, 'server', 'dis-hive-mcp.mjs'));
withSkills(codex);
json(join(codex, '.codex-plugin', 'plugin.json'), {
  name: 'dis-hive',
  version,
  description,
  author,
  skills: './skills/',
  mcpServers: './.mcp.json',
  interface: {
    displayName: 'dis-hive',
    shortDescription: 'Agents in Discord',
    category: 'Productivity',
    developerName: 'dis-hive',
  },
});
json(join(codex, '.mcp.json'), {
  mcpServers: {
    'dis-hive': {
      command: 'node',
      args: ['./server/dis-hive-mcp.mjs'],
      cwd: '.',
      env_vars: [
        'DISHIVE_HUB_URL',
        'DISHIVE_TOKEN',
        'DISHIVE_AGENT',
        'DISHIVE_ROLE',
        'DISHIVE_OPEN',
        'HOME',
        'USERPROFILE',
        'APPDATA',
      ],
      tool_timeout_sec: 1800,
    },
  },
});
json(join(out, '.agents', 'plugins', 'marketplace.json'), {
  name: 'dis-hive',
  interface: { displayName: 'dis-hive' },
  plugins: [
    {
      name: 'dis-hive',
      source: { source: 'local', path: './plugins/codex/dis-hive' },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    },
  ],
});

cpSync(server, join(out, 'dis-hive-mcp.mjs'));
withSkills(out);
cpSync(join(root, 'README.plugin.md'), join(out, 'README.md'));

// ── Codex only (Windows/PowerShell): the same Codex plugin, installer and instructions.
const codexOut = join(root, 'dist', 'dis-hive-codex');
rmSync(codexOut, { recursive: true, force: true });
cpSync(codex, join(codexOut, 'plugins', 'codex', 'dis-hive'), { recursive: true });
cpSync(join(out, '.agents'), join(codexOut, '.agents'), { recursive: true });
cpSync(server, join(codexOut, 'dis-hive-mcp.mjs'));
withSkills(codexOut);
cpSync(join(root, 'README.codex.md'), join(codexOut, 'README.md'));
// PowerShell 5.1 reads a script without BOM as ANSI, breaking Russian text. BOM + CRLF.
const ps1 = readFileSync(join(root, 'install-codex.ps1'), 'utf8').replace(/\r?\n/g, '\r\n');
writeFileSync(join(codexOut, 'install.ps1'), `\uFEFF${ps1}`);
const codexZip = join(root, 'dist', `dis-hive-codex-${version}.zip`);
rmSync(codexZip, { force: true });
execFileSync('zip', ['-qr', codexZip, 'dis-hive-codex'], { cwd: join(root, 'dist') });
console.log(`Codex archive: ${codexZip}`);

const zip = join(root, 'dist', `dis-hive-plugin-${version}.zip`);
rmSync(zip, { force: true });
execFileSync('zip', ['-qr', zip, 'dis-hive-plugin'], { cwd: join(root, 'dist') });
console.log(`built: ${out}\narchive: ${zip}`);
