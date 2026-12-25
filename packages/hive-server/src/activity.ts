import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { coded, renderCode, type Coded } from './i18n/codes.js';
import { en } from './i18n/en/index.js';

/**
 * What an agent is doing, from the tail of the Claude Code JSONL transcript. Shared by the plugin
 * (own session) and the OpenRig adapter (rig seats): Hub gets the same status from any "engine".
 */

export type AgentState =
  'working' | 'idle' | 'listening' | 'waiting' | 'compacting' | 'starting' | 'offline' | 'error';

export interface AgentActivity {
  state: AgentState;
  /** Current step as English text ("editing src/app.ts"): a fallback for an older Hub. */
  activity?: string;
  /** The same step as a code: Hub words it in the server language. */
  act?: Coded;
  model?: string;
  /** Context tokens per the model's latest response (input + cache). */
  contextTokens?: number;
  /** Subagents (Task/Agent) that were started and have not returned a result yet. */
  subagents?: number;
  /** Output tokens for the session (over the visible tail). */
  outputTokens?: number;
  /** Time of the last transcript entry (ISO). */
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

/** Last ~512 KB of the file line by line (the first, possibly truncated, line is dropped). */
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

/** What a tool call does: step code with parameters. */
export function describeTool(name: string, input: Record<string, unknown> = {}): Coded {
  const bare = name.replace(/^mcp__[^_]+(?:_[^_]+)*__/, '');
  if (name.startsWith('mcp__dis-hive__') || name.startsWith('mcp__plugin_dis-hive')) {
    if (bare === 'wait_for_messages' || bare === 'check_messages')
      return coded('act.waitMessages', {});
    if (bare === 'discord_post') return coded('act.post', {});
    if (bare === 'ask_user') return coded('act.ask', {});
    if (bare === 'send_to_agent' || bare === 'send_note') return coded('act.sendAgent', {});
    if (bare === 'spawn_department') return coded('act.spawn', {});
    return coded('act.discord', {});
  }
  switch (name) {
    case 'Read':
      return coded('act.read', { file: file(input.file_path) });
    case 'Edit':
    case 'MultiEdit':
      return coded('act.edit', { file: file(input.file_path) });
    case 'Write':
      return coded('act.write', { file: file(input.file_path) });
    case 'Bash':
      return coded('act.bash', { what: short(input.description ?? input.command, 80) });
    case 'Grep':
      return coded('act.grep', { what: short(input.pattern, 40) });
    case 'Glob':
      return coded('act.glob', { what: short(input.pattern, 40) });
    case 'Task':
    case 'Agent':
      return coded('act.delegate', { what: short(input.description ?? input.prompt, 60) });
    case 'WebSearch':
      return coded('act.webSearch', { what: short(input.query, 50) });
    case 'WebFetch':
      return coded('act.webFetch', { what: short(input.url, 60) });
    case 'TodoWrite':
      return coded('act.todo', {});
    default:
      return coded('act.tool', {
        name: name.startsWith('mcp__') ? (name.split('__')[1] ?? '') : name,
      });
  }
}

/** Step as English text: fallback on the wire and the transcript screen before translation. */
export function actText(act: Coded): string {
  return renderCode(en.codes, act.code, act.params) ?? act.code;
}

/** Parses the transcript tail: state, step, model, context, subagents. */
export function parseActivity(lines: string[]): AgentActivity {
  let state: AgentState = 'idle';
  let act: Coded | undefined;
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
    // The log cannot show compaction: `compact_boundary` is written AFTER it. A running compaction
    // is detected from the terminal screen (`screenCompacting`).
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
        act = lastTool ? describeTool(lastTool.name, lastTool.input) : undefined;
      } else if (msg.stop_reason === 'end_turn' || msg.stop_reason === 'stop_sequence') {
        state = 'idle';
        act = undefined;
      } else {
        state = 'working';
        act = coded('act.thinking', {});
      }
    } else {
      for (const block of content)
        if (block.type === 'tool_result' && block.tool_use_id)
          pendingAgents.delete(block.tool_use_id);
      // Interrupted (Esc, budget stop): the session is idle and waiting, not working.
      if (content.some((b) => b.type === 'text' && b.text?.startsWith('[Request interrupted'))) {
        state = 'idle';
        act = undefined;
        pendingAgents.clear();
        continue;
      }
      const isToolResult = content.some((b) => b.type === 'tool_result');
      state = 'working';
      act = isToolResult ? (act ?? coded('act.thinking', {})) : coded('act.reading', {});
    }
  }
  if (state === 'working' && act?.code === 'act.waitMessages') {
    state = 'listening';
    act = undefined;
  }
  return {
    state,
    ...(act ? { activity: actText(act), act } : {}),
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

/** Transcript as a "screen": latest messages and steps when no terminal (Windows, herdr). */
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
          out.push(`${time}   ⎿ ${actText(describeTool(block.name, block.input ?? {}))}`);
      }
    }
  }
  return out.slice(-max).join('\n');
}
