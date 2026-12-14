import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Capabilities, SessionInfo } from 'protocol';

/**
 * Discovery сессий Claude Code (spec 6.9, 6.2) по локальному каталогу
 * `~/.claude/projects/<закодированный-путь>/<id>.jsonl`. Модуль ничего не
 * запускает и не читает реальный `~/.claude` — каталог передаёт Bridge.
 *
 * Формат JSONL недокументирован целиком: читаем только те поля, без которых
 * discovery бессмысленен (cwd, первая реплика пользователя). Битые строки
 * пропускаются — сессия не должна исчезать из-за одной повреждённой записи.
 */

export interface ClaudeDiscoveryOptions {
  /** Проект Discord, к которому Bridge привязывает найденные сессии. */
  projectId: string;
  /** Уровни возможностей; по умолчанию — честные консервативные для Claude. */
  capabilities?: Capabilities;
}

export interface ClaudeSessionInfo extends SessionInfo {
  /** Время последнего изменения файла транскрипта. */
  updatedAt: string;
  /** Сколько ходов-реплик пользователя в сессии. */
  turns: number;
  /** Путь к JSONL, из которого собрана сессия. */
  transcriptPath: string;
}

/**
 * Discovery ещё не знает, запущена ли сессия с каналом и открыта ли она,
 * поэтому уровни консервативные: точные значения определяет спайк 0.3.
 */
export const claudeDiscoveryCapabilities: Capabilities = {
  deliverLive: 'best_effort',
  resumeClosed: 'best_effort',
  discoverSessions: 'enforced',
  events: 'best_effort',
  askUser: 'none',
  approveTool: 'none',
  stop: 'none',
  usage: 'none',
  spawnGate: 'none',
};

const TITLE_LIMIT = 80;
const JSONL = /\.jsonl$/;

/** Claude кодирует путь, заменяя разделители на `-`; обратное преобразование — приблизительное. */
export function decodeProjectDir(name: string): string {
  if (!name.startsWith('-')) return name;
  return name.replaceAll('-', '/');
}

interface TranscriptLine {
  type?: unknown;
  cwd?: unknown;
  message?: { content?: unknown };
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part !== 'object' || part === null) return '';
      const { type, text } = part as { type?: unknown; text?: unknown };
      return type === 'text' && typeof text === 'string' ? text : '';
    })
    .filter((text) => text.length > 0)
    .join('\n');
}

function summarizeTitle(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > TITLE_LIMIT ? normalized.slice(0, TITLE_LIMIT).trimEnd() : normalized;
}

function readTranscript(file: string): { cwd?: string; title?: string; turns: number } {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return { turns: 0 };
  }

  let cwd: string | undefined;
  let title: string | undefined;
  let turns = 0;

  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue;
    let record: TranscriptLine;
    try {
      record = JSON.parse(line) as TranscriptLine;
    } catch {
      // Обрезанная или битая строка: пропускаем, остальное читаем.
      continue;
    }
    if (cwd === undefined && typeof record.cwd === 'string' && record.cwd.length > 0) {
      cwd = record.cwd;
    }
    if (record.type === 'user') {
      const text = textOfContent(record.message?.content).trim();
      if (text.length > 0) {
        turns += 1;
        if (title === undefined) title = summarizeTitle(text);
      }
    }
  }

  return { cwd, title, turns };
}

/**
 * Возвращает сессии из каталога проектов Claude. Неизвестный/пустой каталог —
 * пустой список: discovery не выдумывает сессии.
 */
export function discoverClaudeSessions(
  rootDir: string,
  options: ClaudeDiscoveryOptions,
): ClaudeSessionInfo[] {
  const capabilities = options.capabilities ?? claudeDiscoveryCapabilities;

  let projectDirs: string[];
  try {
    projectDirs = readdirSync(rootDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }

  const sessions: ClaudeSessionInfo[] = [];

  for (const projectDir of projectDirs) {
    const projectPath = join(rootDir, projectDir);
    let files: string[];
    try {
      files = readdirSync(projectPath);
    } catch {
      continue;
    }

    for (const fileName of files) {
      if (!JSONL.test(fileName)) continue;
      const transcriptPath = join(projectPath, fileName);
      let updatedAt: string;
      try {
        updatedAt = statSync(transcriptPath).mtime.toISOString();
      } catch {
        continue;
      }

      const summary = readTranscript(transcriptPath);
      const id = fileName.replace(JSONL, '');
      sessions.push({
        id,
        kind: 'claude',
        projectId: options.projectId,
        cwd: summary.cwd ?? decodeProjectDir(projectDir),
        title: summary.title ?? id,
        state: 'closed',
        capabilities,
        updatedAt,
        turns: summary.turns,
        transcriptPath,
      });
    }
  }

  return sessions.sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
  );
}
