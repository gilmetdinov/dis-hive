import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { basename } from 'node:path';
import { loadBridgeConfig, type BridgeConfig } from 'bridge';
import { formatIssues } from 'core';
import { buildReport, type CheckResult, type DoctorReport } from './report.js';

export interface BridgeDoctorOptions {
  configPath: string;
  dataDir: string;
  quiet?: boolean;
  /** Подмена версии Node в тестах. */
  nodeVersion?: string;
  /** Поиск команды и её версии; `undefined` — не найдена. */
  commandVersion?: (command: string) => string | undefined;
}

/** Запускает `<cmd> --version`. Вход в аккаунты не трогаем (spec 6.9). */
export function defaultCommandVersion(command: string): string | undefined {
  try {
    const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 5_000 });
    if (result.status !== 0) return undefined;
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    const first = output.split('\n')[0]?.trim() ?? '';
    return first.length > 0 ? first : undefined;
  } catch {
    return undefined;
  }
}

export function nodeCheck(version: string): CheckResult {
  const major = Number(version.replace(/^v/, '').split('.')[0]);
  return major >= 22
    ? { name: 'Node.js', status: 'OK', detail: version }
    : {
        name: 'Node.js',
        status: 'FAIL',
        detail: `${version} < 22`,
        fix: 'установите Node.js 22 или новее',
      };
}

export function directoryCheck(name: string, path: string): CheckResult {
  try {
    if (!statSync(path).isDirectory()) {
      return {
        name,
        status: 'FAIL',
        detail: `${path} не каталог`,
        fix: 'укажите каталог данных (DISHIVE_DATA_DIR)',
      };
    }
    accessSync(path, constants.W_OK);
    return { name, status: 'OK', detail: path };
  } catch {
    return {
      name,
      status: 'WARN',
      detail: `${path} недоступен`,
      fix: 'создайте каталог и выдайте права на запись',
    };
  }
}

function binaryCheck(
  command: string,
  commandVersion: BridgeDoctorOptions['commandVersion'],
): CheckResult {
  const version =
    commandVersion !== undefined ? commandVersion(command) : defaultCommandVersion(command);
  return version === undefined
    ? {
        name: command,
        status: 'FAIL',
        detail: 'не найден в PATH',
        fix: `установите ${command} и повторите doctor`,
      }
    : { name: command, status: 'OK', detail: version };
}

/** Офлайн-часть `dis-hive-bridge doctor` (spec 6.9, 8.5, S3). */
export function doctorBridge(options: BridgeDoctorOptions): DoctorReport {
  const checks: CheckResult[] = [nodeCheck(options.nodeVersion ?? process.version)];
  const config = loadBridgeConfig(options.configPath);
  const configName = basename(options.configPath);

  if (config.ok) {
    const enabled = [
      config.config.connectors.claude.enabled ? 'claude' : undefined,
      config.config.connectors.codex.enabled ? 'codex' : undefined,
      config.config.connectors.openrig?.enabled === true
        ? `openrig(${config.config.connectors.openrig.rig})`
        : undefined,
    ].filter((value): value is string => value !== undefined);
    checks.push({
      name: configName,
      status: 'OK',
      detail: `валиден; коннекторы: ${enabled.length > 0 ? enabled.join(', ') : 'нет'}`,
    });
  } else {
    checks.push({
      name: configName,
      status: 'FAIL',
      detail: formatIssues(config.issues),
      fix: 'исправьте поля конфига по путям выше',
    });
  }

  checks.push(directoryCheck('Каталог данных', options.dataDir));

  if (config.ok) addConnectorChecks(checks, config.config, options.commandVersion);

  return buildReport(checks, { quiet: options.quiet });
}

function addConnectorChecks(
  checks: CheckResult[],
  config: BridgeConfig,
  commandVersion: BridgeDoctorOptions['commandVersion'],
): void {
  if (config.connectors.claude.enabled) checks.push(binaryCheck('claude', commandVersion));
  if (config.connectors.codex.enabled) checks.push(binaryCheck('codex', commandVersion));
  const openrig = config.connectors.openrig;
  if (openrig?.enabled === true) checks.push(binaryCheck('rig', commandVersion));
}

export interface StatusResult {
  text: string;
  exitCode: number;
}

/** `dis-hive-bridge status`: проекты и привязки сессий из конфига (spec 6.9). */
export function statusBridge(options: { configPath: string }): StatusResult {
  const config = loadBridgeConfig(options.configPath);
  if (!config.ok) {
    return {
      text: [`FAIL ${basename(options.configPath)} — ${formatIssues(config.issues)}`].join('\n'),
      exitCode: 1,
    };
  }

  const { config: parsed } = config;
  const lines = [
    `Bridge: ${parsed.bridgeId} · ${parsed.device}`,
    `Hub: ${parsed.hubUrl}`,
    `Доставка по умолчанию: ${parsed.delivery.defaultMode}`,
  ];

  lines.push('Привязки сессий:');
  if (parsed.bindings.length === 0) {
    lines.push('  нет — сессии не будут видны в Discord');
  } else {
    for (const binding of parsed.bindings) {
      const where = binding.cwd ?? `seat ${binding.seat}`;
      lines.push(`  ${binding.projectId} · ${binding.role} · ${where}`);
    }
  }
  return { text: lines.join('\n'), exitCode: 0 };
}
