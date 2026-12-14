import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { formatIssues } from 'core';
import {
  listProjects,
  listSessionsByProject,
  loadHubConfig,
  openDatabase,
  runMigrations,
} from 'hub';
import { buildReport, type CheckResult, type DoctorReport } from './report.js';
import { directoryCheck, nodeCheck } from './doctor-bridge.js';

export interface HubDoctorOptions {
  configPath: string;
  dataDir: string;
  quiet?: boolean;
  nodeVersion?: string;
  /** Имя файла БД внутри каталога данных. */
  dbFile?: string;
}

/** Офлайн-часть `dis-hive-hub doctor` (spec 6.1, 8.5, S3): конфиг и миграции БД. */
export function doctorHub(options: HubDoctorOptions): DoctorReport {
  const checks: CheckResult[] = [nodeCheck(options.nodeVersion ?? process.version)];
  const config = loadHubConfig(options.configPath);
  const configName = basename(options.configPath);

  if (config.ok) {
    checks.push({
      name: configName,
      status: 'OK',
      detail: `валиден; проектов: ${config.config.projects.length}, guild ${config.config.discord.guildId}`,
    });
  } else {
    checks.push({
      name: configName,
      status: 'FAIL',
      detail: formatIssues(config.issues),
      fix: config.issues.some((issue) => issue.path === '(file)')
        ? 'проверьте путь к конфигу (--config)'
        : 'исправьте поля конфига по путям выше',
    });
  }

  const directory = directoryCheck('Каталог данных', options.dataDir);
  checks.push(directory);
  if (directory.status === 'FAIL') {
    return buildReport(checks, { quiet: options.quiet });
  }

  // Миграции — единственная запись, которую делает doctor: схема должна быть готова.
  const dbPath = join(options.dataDir, options.dbFile ?? 'hub.db');
  try {
    const db = openDatabase(dbPath);
    try {
      const result = runMigrations(db);
      checks.push({
        name: 'База данных',
        status: 'OK',
        detail: `${dbPath}, версия схемы ${result.version}`,
      });
    } finally {
      db.close();
    }
  } catch (error) {
    checks.push({
      name: 'База данных',
      status: 'FAIL',
      detail: (error as Error).message,
      fix: 'проверьте права на каталог данных и файл БД',
    });
  }

  return buildReport(checks, { quiet: options.quiet });
}

export interface StatusResult {
  text: string;
  exitCode: number;
}

/** `dis-hive-hub status`: проекты из конфига и сессии из БД (spec 6, 6.9). */
export function statusHub(options: {
  configPath: string;
  dataDir: string;
  dbFile?: string;
}): StatusResult {
  const config = loadHubConfig(options.configPath);
  if (!config.ok) {
    return {
      text: [`FAIL ${basename(options.configPath)} — ${formatIssues(config.issues)}`].join('\n'),
      exitCode: 1,
    };
  }

  const lines = [
    `Hub: guild ${config.config.discord.guildId}`,
    'Проекты:',
    ...config.config.projects.map(
      (project) =>
        `  ${project.id} · ${project.name} · транспорты: ${project.transports.join(', ')}`,
    ),
  ];

  const dbPath = join(options.dataDir, options.dbFile ?? 'hub.db');
  if (!existsSync(dbPath)) {
    lines.push('БД: ещё не создана — запустите doctor');
    return { text: lines.join('\n'), exitCode: 0 };
  }

  const db = openDatabase(dbPath);
  try {
    const known = new Set(listProjects(db).map((project) => project.id));
    const sessions = config.config.projects.flatMap((project) => {
      if (!known.has(project.id)) return [];
      return listSessionsByProject(db, project.id).map((session) => ({
        projectId: project.id,
        session,
      }));
    });

    lines.push(`Сессии: ${sessions.length}`);
    for (const { projectId, session } of sessions) {
      lines.push(
        `  ${projectId} · ${session.id} · ${session.harness} · ${session.state}${session.online ? ' · online' : ' · offline'} · владелец ${session.ownerId}`,
      );
    }
  } finally {
    db.close();
  }

  return { text: lines.join('\n'), exitCode: 0 };
}
