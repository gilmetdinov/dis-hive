import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Subagents of a Claude Code session. For each it keeps `<session>/subagents/agent-<id>.meta.json`:
 * task, model and, once the subagent finishes, `finished: true`. Background ones can't be counted
 * from the session log: the call returns "launched" at once while the subagent is still working.
 */

export interface SubagentInfo {
  /** What it does: the label the agent gave. */
  task: string;
  model?: string;
  /** When launched, seconds. */
  since: number;
}

export interface Subagents {
  running: SubagentInfo[];
  /** Of the running ones, background ones: they also appear in the on-screen background counter. */
  background: number;
  /** How many subagents the session has launched in total. */
  total: number;
}

/** Silent longer than this: treat as abandoned (session killed, no end mark will come). */
const SILENT_MS = 60 * 60_000;

/**
 * @param sessionDir session folder: `~/.claude/projects/<folder>/<id>`
 * @param startedAt when the session's current process started (ms): anything earlier isn't running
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
        task: (task ?? '').slice(0, 80),
        ...(typeof meta.model === 'string' && meta.model !== 'inherit'
          ? { model: meta.model.slice(0, 40) }
          : {}),
        since: Math.round(born / 1000),
      });
      if (meta.requestShape === 'background') out.background += 1;
    } catch {
      // the file is being written right now: count it next time
    }
  }
  out.running.sort((a, b) => a.since - b.since);
  return out;
}
