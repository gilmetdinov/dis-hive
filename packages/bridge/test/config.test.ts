import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { formatIssues } from 'core';
import { loadBridgeConfig, parseBridgeConfig } from '../src/config';

const claudeCodexExample = fileURLToPath(
  new URL('../../../examples/bridge.claude-codex.yaml', import.meta.url),
);
const openrigExample = fileURLToPath(
  new URL('../../../examples/bridge.openrig.yaml', import.meta.url),
);

const validBridge = `
bridgeId: mbp
device: MacBook Pro
hubUrl: 'wss://hub.local:8443'
connectors:
  claude:
    enabled: true
delivery:
  defaultMode: queue
bindings:
  - projectId: proj-x
    role: Backend
    cwd: /home/user/code/api
policy:
  allowedDirectories:
    - /home/user/code/api
`;

function issuesOf(text: string): string[] {
  const result = parseBridgeConfig(text);
  expect(result.ok).toBe(false);
  return result.ok ? [] : formatIssues(result.issues).split('\n');
}

describe('bridge.yaml', () => {
  it('принимает пример Claude + Codex', () => {
    const result = loadBridgeConfig(claudeCodexExample);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.connectors.claude.enabled).toBe(true);
    expect(result.config.connectors.codex.enabled).toBe(true);
    expect(result.config.bindings[0]?.cwd).toBe('/home/user/code/api');
    expect(result.config.policy.othersCanTask).toEqual([]);
    expect(result.config.auth.tokenEnv).toBe('DISHIVE_BRIDGE_TOKEN');
  });

  it('принимает пример с местами рига tl', () => {
    const result = loadBridgeConfig(openrigExample);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.connectors.openrig?.rig).toBe('tl');
    expect(result.config.bindings.map((binding) => binding.seat)).toEqual([
      'orch-lead@tl',
      'dev-build@tl',
      'dev-build2@tl',
      'ops-devops@tl',
    ]);
    expect(result.config.bindings.every((binding) => binding.cwd === undefined)).toBe(true);
  });

  it('по умолчанию другим людям ничего не разрешено', () => {
    const result = parseBridgeConfig(`
bridgeId: mbp
device: MacBook Pro
hubUrl: 'wss://hub.local:8443'
connectors:
  claude:
    enabled: true
delivery:
  defaultMode: queue
`);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.policy.othersCanTask).toEqual([]);
      expect(result.config.policy.allowedDirectories).toEqual([]);
      expect(result.config.bindings).toEqual([]);
    }
  });

  it('ловит включённый openrig без рига', () => {
    const lines = issuesOf(
      validBridge
        .replace(
          'connectors:',
          `connectors:
  openrig:
    enabled: true
  claude2:`,
        )
        .replace('  claude2:\n    enabled: true', '  claude:\n    enabled: true'),
    );
    expect(lines.join('\n')).toContain('connectors.openrig.rig: rig обязателен');
  });

  it('ловит каталог вне policy.allowedDirectories', () => {
    const lines = issuesOf(
      validBridge.replace('/home/user/code/api\npolicy', '/home/user/other\npolicy'),
    );
    expect(lines.join('\n')).toContain(
      'bindings.0.cwd: каталог не входит в policy.allowedDirectories',
    );
  });

  it('ловит привязку без каталога политики', () => {
    const lines = issuesOf(validBridge.replace(/\npolicy:[\s\S]*$/, '\n'));
    expect(lines.join('\n')).toContain(
      'bindings.0.cwd: привязка по каталогу требует policy.allowedDirectories',
    );
  });

  it('ловит привязку с cwd и seat одновременно', () => {
    const lines = issuesOf(
      validBridge.replace(
        '    cwd: /home/user/code/api\npolicy',
        '    cwd: /home/user/code/api\n    seat: orch-lead@tl\npolicy',
      ),
    );
    expect(lines.join('\n')).toContain('bindings.0: нужен ровно один из cwd или seat');
  });

  it('ловит место OpenRig при выключенном коннекторе', () => {
    const lines = issuesOf(
      validBridge.replace('    cwd: /home/user/code/api\npolicy', '    seat: orch-lead@tl\npolicy'),
    );
    expect(lines.join('\n')).toContain(
      'bindings.0.seat: привязка по месту OpenRig требует включённого коннектора openrig',
    );
  });

  it('ловит не-ws адрес Hub', () => {
    const lines = issuesOf(validBridge.replace("'wss://hub.local:8443'", "'https://hub.local'"));
    expect(lines.join('\n')).toContain('hubUrl: нужен адрес ws:// или wss://');
  });

  it('ловит повтор привязки', () => {
    const duplicated = validBridge.replace(
      `  - projectId: proj-x
    role: Backend
    cwd: /home/user/code/api`,
      `  - projectId: proj-x
    role: Backend
    cwd: /home/user/code/api
  - projectId: proj-x
    role: Backend
    cwd: /home/user/code/api`,
    );
    expect(issuesOf(duplicated).join('\n')).toContain('bindings.1: привязка повторяется');
  });

  it('сообщает о недостающем файле', () => {
    const result = loadBridgeConfig('/nonexistent/bridge.yaml');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues[0]?.path).toBe('(file)');
  });
});
