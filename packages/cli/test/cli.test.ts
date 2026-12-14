import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildReport,
  doctorBridge,
  doctorHub,
  formatCheck,
  nodeCheck,
  statusBridge,
  statusHub,
  type CheckResult,
} from '../src/index';
import {
  openDatabase,
  runMigrations,
  upsertBridge,
  upsertPerson,
  upsertProject,
  upsertSession,
} from 'hub';

const bridgeExample = fileURLToPath(
  new URL('../../../examples/bridge.claude-codex.yaml', import.meta.url),
);
const openrigExample = fileURLToPath(
  new URL('../../../examples/bridge.openrig.yaml', import.meta.url),
);
const hubExample = fileURLToPath(new URL('../../../examples/hub.yaml', import.meta.url));

const allCommandsPresent = (command: string): string | undefined =>
  command === 'rig' ? '0.7.27 (6ecc7cef)' : `${command} 1.0.0`;

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `${prefix}-`));
}

describe('формат отчёта doctor', () => {
  it('печатает OK/WARN/FAIL с деталью и подсказкой', () => {
    expect(formatCheck({ name: 'bridge.yaml', status: 'OK', detail: 'валиден' })).toBe(
      'OK   bridge.yaml — валиден',
    );
    expect(
      formatCheck({
        name: 'claude',
        status: 'FAIL',
        detail: 'не найден в PATH',
        fix: 'установите claude',
      }),
    ).toBe('FAIL claude — не найден в PATH → установите claude');
    expect(formatCheck({ name: 'каталог', status: 'WARN', detail: 'нет' })).toBe(
      'WARN каталог — нет',
    );
  });

  it('код возврата 1 при любом FAIL, 0 при WARN', () => {
    const warn: CheckResult[] = [{ name: 'x', status: 'WARN' }];
    const fail: CheckResult[] = [
      { name: 'x', status: 'OK' },
      { name: 'y', status: 'FAIL' },
    ];
    expect(buildReport(warn).exitCode).toBe(0);
    expect(buildReport(fail).exitCode).toBe(1);
  });

  it('quiet оставляет только проблемы', () => {
    const checks: CheckResult[] = [
      { name: 'ok', status: 'OK' },
      { name: 'bad', status: 'FAIL', detail: 'нет' },
    ];
    const report = buildReport(checks, { quiet: true });
    expect(report.text).toBe('FAIL bad — нет');
    expect(buildReport([{ name: 'ok', status: 'OK' }], { quiet: true }).text).toBe('');
  });

  it('проверка версии Node', () => {
    expect(nodeCheck('v22.22.3').status).toBe('OK');
    expect(nodeCheck('v20.1.0')).toMatchObject({ status: 'FAIL' });
    expect(nodeCheck('v24.0.0').status).toBe('OK');
  });
});

describe('dis-hive-bridge doctor', () => {
  it('на валидном конфиге и найденных командах — всё OK', () => {
    const report = doctorBridge({
      configPath: bridgeExample,
      dataDir: tempDir('bridge-data'),
      nodeVersion: 'v22.22.3',
      commandVersion: allCommandsPresent,
    });
    expect(report.exitCode).toBe(0);
    expect(report.checks.map((check) => check.status)).toEqual(['OK', 'OK', 'OK', 'OK', 'OK']);
    expect(report.text).toContain('коннекторы: claude, codex');
  });

  it('FAIL, если включённый харнес не установлен, и говорит что сделать', () => {
    const report = doctorBridge({
      configPath: bridgeExample,
      dataDir: tempDir('bridge-data'),
      nodeVersion: 'v22.22.3',
      commandVersion: (command) => (command === 'codex' ? undefined : allCommandsPresent(command)),
    });
    expect(report.exitCode).toBe(1);
    expect(report.text).toContain('FAIL codex — не найден в PATH → установите codex');
  });

  it('для openrig проверяет rig', () => {
    const report = doctorBridge({
      configPath: openrigExample,
      dataDir: tempDir('bridge-data'),
      nodeVersion: 'v22.22.3',
      commandVersion: (command) => (command === 'rig' ? '0.7.27' : undefined),
    });
    expect(report.exitCode).toBe(0);
    expect(report.text).toContain('openrig(tl)');
    expect(report.text).toContain('OK   rig — 0.7.27');
  });

  it('битый конфиг — FAIL с путём и подсказкой', () => {
    const configPath = join(tempDir('bridge-config'), 'bridge.yaml');
    writeFileSync(
      configPath,
      'bridgeId: x\ndevice: y\nhubUrl: "https://nope"\nconnectors: {}\ndelivery: {defaultMode: queue}\n',
    );
    const report = doctorBridge({
      configPath,
      dataDir: tempDir('bridge-data'),
      nodeVersion: 'v22.22.3',
      commandVersion: allCommandsPresent,
    });
    expect(report.exitCode).toBe(1);
    expect(report.text).toContain('FAIL bridge.yaml');
    expect(report.text).toContain('hubUrl');
    expect(report.text).toContain('исправьте поля конфига');
  });

  it('quiet при успехе молчит, при FAIL печатает', () => {
    const ok = doctorBridge({
      configPath: bridgeExample,
      dataDir: tempDir('bridge-data'),
      nodeVersion: 'v22.22.3',
      commandVersion: allCommandsPresent,
      quiet: true,
    });
    expect(ok.text).toBe('');

    const bad = doctorBridge({
      configPath: bridgeExample,
      dataDir: tempDir('bridge-data'),
      nodeVersion: 'v20.0.0',
      commandVersion: allCommandsPresent,
      quiet: true,
    });
    expect(bad.text).toContain('FAIL Node.js');
  });

  it('status печатает привязки сессий', () => {
    const status = statusBridge({ configPath: bridgeExample });
    expect(status.exitCode).toBe(0);
    expect(status.text).toContain('Bridge: mbp');
    expect(status.text).toContain('proj-x · Backend · /home/user/code/api');
  });
});

describe('dis-hive-hub doctor', () => {
  it('валидирует конфиг и мигрирует БД', () => {
    const dataDir = tempDir('hub-data');
    const first = doctorHub({
      configPath: hubExample,
      dataDir,
      nodeVersion: 'v22.22.3',
    });
    expect(first.exitCode).toBe(0);
    expect(first.text).toContain('версия схемы 1');

    const second = doctorHub({ configPath: hubExample, dataDir, nodeVersion: 'v22.22.3' });
    expect(second.exitCode).toBe(0);
    expect(second.text).toContain('версия схемы 1');
  });

  it('битый конфиг — FAIL и без миграций', () => {
    const configPath = join(tempDir('hub-config'), 'hub.yaml');
    writeFileSync(
      configPath,
      'discord: {guildId: g1}\nprojects:\n  - {id: p, name: P, transports: [telegram], defaultMode: inject}\nlimits:\n  bus: {messagesPerMinute: 1, chainDepth: 1, forksPerTask: 0, roundsBeforeDecisions: 1}\n  queueTtlMinutes: 10\n  usage: {timezone: UTC, staleAfterMinutes: 5}\n',
    );
    const report = doctorHub({
      configPath,
      dataDir: tempDir('hub-data'),
      nodeVersion: 'v22.22.3',
    });
    expect(report.exitCode).toBe(1);
    expect(report.text).toContain('projects.0.transports.0');
  });

  it('status показывает проекты и сессии из БД', () => {
    const dataDir = tempDir('hub-status');
    const db = openDatabase(join(dataDir, 'hub.db'));
    runMigrations(db);
    upsertProject(db, { id: 'proj-x', name: 'Проект X', guildId: 'g1' }, '2026-12-14T10:00:00Z');
    upsertPerson(db, { discordUserId: 'u1', displayName: 'Владелец' }, '2026-12-14T10:00:00Z');
    upsertBridge(db, { id: 'b1', personId: 'u1', device: 'macbook' });
    upsertSession(
      db,
      {
        id: 's1',
        ownerId: 'u1',
        bridgeId: 'b1',
        info: {
          id: 's1',
          kind: 'claude',
          projectId: 'proj-x',
          cwd: '/home/user/code/api',
          title: 'Лимитер',
          state: 'live',
          capabilities: {
            deliverLive: 'enforced',
            resumeClosed: 'best_effort',
            discoverSessions: 'enforced',
            events: 'enforced',
            askUser: 'none',
            approveTool: 'none',
            stop: 'none',
            usage: 'none',
            spawnGate: 'none',
          },
        },
        online: true,
      },
      '2026-12-14T10:00:00Z',
    );
    db.close();

    const status = statusHub({ configPath: hubExample, dataDir });
    expect(status.exitCode).toBe(0);
    expect(status.text).toContain('proj-x · Проект X · транспорты: hub');
    expect(status.text).toContain('Сессии: 1');
    expect(status.text).toContain('proj-x · s1 · claude · live · online · владелец u1');
  });

  it('status без БД предупреждает, что её нет', () => {
    const status = statusHub({ configPath: hubExample, dataDir: tempDir('hub-empty') });
    expect(status.text).toContain('БД: ещё не создана — запустите doctor');
  });
});
