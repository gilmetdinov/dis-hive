import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';

/**
 * Что делает агент — по хвосту JSONL-транскрипта Claude Code. Общий код плагина (своя сессия)
 * и адаптера OpenRig (места рига): Hub получает одинаковый статус от любого «двигателя».
 */

export type AgentState =
  'working' | 'idle' | 'listening' | 'waiting' | 'compacting' | 'starting' | 'offline' | 'error';

export interface AgentActivity {
  state: AgentState;
  /** Человеческое описание текущего шага: «правит src/app.ts», «субагент: ревью». */
  activity?: string;
  model?: string;
  /** Токены контекста по последнему ответу модели (вход + кэш). */
  contextTokens?: number;
  /** Субагенты (Task/Agent), запущенные и ещё не вернувшие результат. */
  subagents?: number;
  /** Сколько токенов вывода за сессию (по видимому хвосту). */
  outputTokens?: number;
  /** Время последней записи в транскрипте (ISO). */
  lastAt?: string;
}

interface Entry {
  type?: string;
  timestamp?: string;
  isSidechain?: boolean;
  message?: {
    model?: string;
    stop_reason?: string | null;
    content?: unknown;
    usage?: Record<string, number | undefined>;
  };
}

interface Block {
  text?: string;
  type?: string;
  name?: string;
  id?: string;
  tool_use_id?: string;
  input?: Record<string, unknown>;
}

const TAIL_BYTES = 512 * 1024;

/** Последние ~512 КБ файла построчно (первая, возможно обрезанная строка отбрасывается). */
export function readTailLines(path: string, bytes = TAIL_BYTES): string[] {
  if (!existsSync(path)) return [];
  const size = statSync(path).size;
  const start = Math.max(0, size - bytes);
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return lines.filter((line) => line.trim().length > 0);
  } finally {
    closeSync(fd);
  }
}

function blocks(content: unknown): Block[] {
  return Array.isArray(content) ? (content as Block[]) : [];
}

function short(value: unknown, max = 70): string {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function file(value: unknown): string {
  const path = String(value ?? '');
  const parts = path.split('/').filter(Boolean);
  return parts.slice(-2).join('/') || path;
}

/** Описание вызова инструмента по-человечески. */
export function describeTool(name: string, input: Record<string, unknown> = {}): string {
  const bare = name.replace(/^mcp__[^_]+(?:_[^_]+)*__/, '');
  if (name.startsWith('mcp__dis-hive__') || name.startsWith('mcp__plugin_dis-hive')) {
    if (bare === 'wait_for_messages' || bare === 'check_messages') return 'ждёт сообщений';
    if (bare === 'discord_post') return 'пишет в Discord';
    if (bare === 'ask_user') return 'задаёт вопрос';
    if (bare === 'send_to_agent' || bare === 'send_note') return 'пишет другому агенту';
    if (bare === 'spawn_department') return 'запускает отдел';
    return 'работает с Discord';
  }
  switch (name) {
    case 'Read':
      return `читает ${file(input.file_path)}`;
    case 'Edit':
    case 'MultiEdit':
      return `правит ${file(input.file_path)}`;
    case 'Write':
      return `пишет ${file(input.file_path)}`;
    case 'Bash':
      return `выполняет: ${short(input.description ?? input.command, 80)}`;
    case 'Grep':
      return `ищет «${short(input.pattern, 40)}»`;
    case 'Glob':
      return `ищет файлы ${short(input.pattern, 40)}`;
    case 'Task':
    case 'Agent':
      return `поручил помощнику: ${short(input.description ?? input.prompt, 60)}`;
    case 'WebSearch':
      return `ищет в интернете «${short(input.query, 50)}»`;
    case 'WebFetch':
      return `читает ${short(input.url, 60)}`;
    case 'TodoWrite':
      return 'обновляет план';
    default:
      return name.startsWith('mcp__')
        ? `инструмент ${name.split('__')[1] ?? ''}`
        : `инструмент ${name}`;
  }
}

/** Разбор хвоста транскрипта: состояние, шаг, модель, контекст, субагенты. */
export function parseActivity(lines: string[]): AgentActivity {
  let state: AgentState = 'idle';
  let activity: string | undefined;
  let model: string | undefined;
  let contextTokens: number | undefined;
  let outputTokens = 0;
  let lastAt: string | undefined;
  const pendingAgents = new Set<string>();
  let lastTool: { name: string; input: Record<string, unknown> } | undefined;

  for (const line of lines) {
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      continue;
    }
    // Сжатие по журналу не определить: `compact_boundary` пишется ПОСЛЕ него. Идущее сжатие —
    // по экрану терминала (`screenCompacting`).
    if (entry.type !== 'assistant' && entry.type !== 'user') continue;
    if (entry.timestamp) lastAt = entry.timestamp;
    if (entry.isSidechain) continue;
    const content = blocks(entry.message?.content);
    if (entry.type === 'assistant') {
      const msg = entry.message ?? {};
      if (msg.model && !msg.model.startsWith('<')) model = msg.model;
      const usage = msg.usage ?? {};
      const context =
        (usage.input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0);
      if (context > 0) contextTokens = context;
      outputTokens += usage.output_tokens ?? 0;
      for (const block of content) {
        if (block.type !== 'tool_use' || !block.name) continue;
        lastTool = { name: block.name, input: block.input ?? {} };
        if ((block.name === 'Task' || block.name === 'Agent') && block.id)
          pendingAgents.add(block.id);
      }
      const toolCall = content.some((b) => b.type === 'tool_use');
      if (toolCall) {
        state = 'working';
        activity = lastTool ? describeTool(lastTool.name, lastTool.input) : undefined;
      } else if (msg.stop_reason === 'end_turn' || msg.stop_reason === 'stop_sequence') {
        state = 'idle';
        activity = undefined;
      } else {
        state = 'working';
        activity = 'думает';
      }
    } else {
      for (const block of content)
        if (block.type === 'tool_result' && block.tool_use_id)
          pendingAgents.delete(block.tool_use_id);
      // Прервали (Esc, стоп по бюджету) — сессия стоит и ждёт, а не работает.
      if (content.some((b) => b.type === 'text' && b.text?.startsWith('[Request interrupted'))) {
        state = 'idle';
        activity = undefined;
        pendingAgents.clear();
        continue;
      }
      const isToolResult = content.some((b) => b.type === 'tool_result');
      state = 'working';
      activity = isToolResult ? (activity ?? 'думает') : 'читает сообщение';
    }
  }
  if (state === 'working' && activity === 'ждёт сообщений') {
    state = 'listening';
    activity = undefined;
  }
  return {
    state,
    ...(activity ? { activity } : {}),
    ...(model ? { model } : {}),
    ...(contextTokens ? { contextTokens } : {}),
    ...(pendingAgents.size > 0 ? { subagents: pendingAgents.size } : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
    ...(lastAt ? { lastAt } : {}),
  };
}

export function activityOf(transcriptPath: string): AgentActivity {
  return parseActivity(readTailLines(transcriptPath));
}

/** Транскрипт как «экран»: последние реплики и шаги — когда терминала не видно (Windows, herdr). */
export function transcriptScreen(lines: string[], max = 25): string {
  const out: string[] = [];
  for (const line of lines) {
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      continue;
    }
    if (entry.isSidechain) continue;
    const time = entry.timestamp?.slice(11, 16) ?? '';
    const content = entry.message?.content;
    if (entry.type === 'user') {
      if (typeof content === 'string') out.push(`${time} › ${short(content, 160)}`);
      else
        for (const block of blocks(content))
          if (block.type === 'text' && block.text) out.push(`${time} › ${short(block.text, 160)}`);
    } else if (entry.type === 'assistant') {
      for (const block of blocks(content)) {
        if (block.type === 'text' && block.text) out.push(`${time} ● ${short(block.text, 200)}`);
        if (block.type === 'tool_use' && block.name)
          out.push(`${time}   ⎿ ${describeTool(block.name, block.input ?? {})}`);
      }
    }
  }
  return out.slice(-max).join('\n');
}
