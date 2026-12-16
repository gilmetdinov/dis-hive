import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

export const VERSION = '0.1.0';

/**
 * Настройки: переменные окружения важнее файла ~/.dis-hive/plugin.json (%USERPROFILE%\.dis-hive
 * на Windows). Файл пишет `node dis-hive-mcp.mjs --setup <hub-url> [--agent имя] [--role отдел]`
 * (токен — через stdin или DISHIVE_TOKEN, не аргументом: аргументы видны в списке процессов),
 * чтобы не возиться с переменными окружения в разных ОС и харнесах.
 */
export const CONFIG_FILE =
  process.env['DISHIVE_CONFIG'] ?? join(homedir(), '.dis-hive', 'plugin.json');

export interface FileConfig {
  hubUrl?: string;
  token?: string;
  agent?: string;
  role?: string;
  open?: boolean;
}

function readFileConfig(): FileConfig {
  try {
    return existsSync(CONFIG_FILE)
      ? (JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) as FileConfig)
      : {};
  } catch {
    return {};
  }
}

const fileConfig = readFileConfig();

export const env: Record<string, string | undefined> = {
  ...process.env,
  DISHIVE_HUB_URL: process.env['DISHIVE_HUB_URL'] ?? fileConfig.hubUrl,
  DISHIVE_TOKEN: process.env['DISHIVE_TOKEN'] ?? fileConfig.token,
  DISHIVE_AGENT: process.env['DISHIVE_AGENT'] ?? fileConfig.agent,
  DISHIVE_ROLE: process.env['DISHIVE_ROLE'] ?? fileConfig.role,
  DISHIVE_OPEN: process.env['DISHIVE_OPEN'] ?? (fileConfig.open ? '1' : undefined),
};

/** Метка этой сессии в сообщениях канала: по ней лид находит свой транскрипт для форка. */
export const SESSION_TAG = randomUUID().slice(0, 8);

/** Сессии-отделы, запущенные отсюда (их транскрипты — копии истории лида, их пропускаем). */
export const CHILDREN_FILE = join(homedir(), '.dis-hive', 'children.json');

/** Реестр отделов: из него отдел перезапускается кнопкой ♻️ (и после перезагрузки машины). */
export const STARTED_AT = Date.now();

export const HUB_URL = env['DISHIVE_HUB_URL'] ?? '';

export const TOKEN = env['DISHIVE_TOKEN'] ?? '';

export function log(message: string): void {
  process.stderr.write(`[dis-hive] ${message}\n`);
}

/** Имя места OpenRig по имени tmux-сессии (`orch-lead@tl` → `orch-lead.tl`, как у адаптера рига). */
export function rigSeatAgent(session: string): string | undefined {
  const match = /^([a-z0-9][a-z0-9-]*)@([a-z0-9][a-z0-9-]*)$/i.exec(session.trim());
  return match ? `${match[1]}.${match[2]}`.toLowerCase().slice(0, 40) : undefined;
}

/** Сессия внутри места OpenRig: плагин — «руки» агента места, а не новый агент. */
export function detectRigSeat(): string | undefined {
  if (!process.env['TMUX'] || env['DISHIVE_AGENT']) return undefined;
  try {
    const session = execFileSync('tmux', ['display-message', '-p', '#S'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    return rigSeatAgent(session);
  } catch {
    return undefined;
  }
}

/**
 * Кто нас поднял. dis-hive живёт только в своих сессиях:
 * - `studio` — сессию запустил dis-hive (сервис запуска, отдел — DISHIVE_AGENT в окружении):
 *   все правила студии;
 * - `member` — человек сам подключил сессию: установленный плагин (Claude/Codex) или
 *   DISHIVE_JOIN=1 — Discord-инструменты и базовые правила, без бюджета/грантов/приёмки;
 * - `off` — всё остальное: обычная сессия в папке, где dis-hive прописан локально
 *   (терминал, Desktop, Codex, OpenRig). Пустой сервер — ни инструкций, ни инструментов, ни Hub.
 */
export function hiveMode(e: NodeJS.ProcessEnv, script = ''): 'studio' | 'member' | 'off' {
  if (e['DISHIVE_AGENT']) return 'studio';
  if (e['DISHIVE_JOIN'] === '1' || /[\\/]server[\\/]dis-hive-mcp\.mjs$/.test(script))
    return 'member';
  return 'off';
}

export function defaultAgentName(h: string, cwd: string): string {
  const base = basename(cwd)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${h}-${base || 'session'}`.slice(0, 40);
}

/** Ключ памятки после сжатия: id разговора Claude, который задал сервис запуска. */
export const RECAP_KEY = process.env['DISHIVE_SESSION_ID'];

export type Json = Record<string, unknown>;
