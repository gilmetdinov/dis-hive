import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Субагенты сессии Claude Code. На каждого он держит `<сессия>/subagents/agent-<id>.meta.json`:
 * задача, модель и — когда субагент закончил — `finished: true`. По журналу самой сессии фоновых
 * не посчитать: вызов сразу возвращает «запущен», хотя субагент ещё работает.
 */

export interface SubagentInfo {
  /** Что делает — подпись, которую дал агент. */
  task: string;
  model?: string;
  /** Когда запущен, секунды. */
  since: number;
}

export interface Subagents {
  running: SubagentInfo[];
  /** Из работающих — фоновые: они же попадают в счётчик фоновых задач на экране. */
  background: number;
  /** Сколько субагентов сессия запустила за всё время. */
  total: number;
}

/** Молчит дольше — считаем брошенным (сессию убили, отметки о конце не будет). */
const SILENT_MS = 60 * 60_000;

/**
 * @param sessionDir папка сессии: `~/.claude/projects/<папка>/<id>`
 * @param startedAt когда запущен нынешний процесс сессии (мс): всё, что раньше, уже не работает
 */
export function readSubagents(sessionDir: string, startedAt: number, now = Date.now()): Subagents {
  const out: Subagents = { running: [], background: 0, total: 0 };
  const dir = join(sessionDir, 'subagents');
  let names: string[] = [];
  try {
    names = readdirSync(dir, { recursive: true, encoding: 'utf8' });
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.meta.json')) continue;
    out.total += 1;
    const path = join(dir, name);
    try {
      const meta = JSON.parse(readFileSync(path, 'utf8')) as {
        finished?: unknown;
        description?: unknown;
        agentType?: unknown;
        model?: unknown;
        requestShape?: unknown;
      };
      if (meta.finished === true) continue;
      const born = statSync(path).birthtimeMs;
      if (born < startedAt - 5000) continue;
      const log = path.replace(/\.meta\.json$/, '.jsonl');
      const lastAt = statSync(log, { throwIfNoEntry: false })?.mtimeMs ?? born;
      if (now - lastAt > SILENT_MS) continue;
      const task = [meta.description, meta.agentType].find(
        (v): v is string => typeof v === 'string' && v.trim() !== '',
      );
      out.running.push({
        task: (task ?? 'субагент').slice(0, 80),
        ...(typeof meta.model === 'string' && meta.model !== 'inherit'
          ? { model: meta.model.slice(0, 40) }
          : {}),
        since: Math.round(born / 1000),
      });
      if (meta.requestShape === 'background') out.background += 1;
    } catch {
      // файл пишется прямо сейчас — посчитаем в следующий раз
    }
  }
  out.running.sort((a, b) => a.since - b.since);
  return out;
}
