import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { type ServerMessage } from 'hive-server/wire';
import { activityOf, readTailLines, transcriptScreen } from 'hive-server/activity';
import {
  chooseOption,
  ownTerminal,
  pressKey,
  readScreen,
  screenCompacting,
  screenDialog,
} from 'hive-server/terminal';
import { CodedError, said, type Said } from 'hive-server/i18n';
import { hasTmux, claudeProjectDir } from 'hive-server/sessions';
import { readSubagents } from 'hive-server/subagents';
import { state } from './state.js';
import { children, findDepartment, leadSessionId, restartDepartment } from './departments.js';
import { type Json, STARTED_AT, log } from './config.js';

/**
 * This Claude session's transcript: a department knows its id, the lead by channel tag or recency.
 */
function transcriptPath(): string | undefined {
  if (state.harness !== 'claude' || state.rigSeat) return undefined;
  const dir = claudeProjectDir(process.cwd());
  const sid = process.env['DISHIVE_SESSION_ID'];
  if (sid) return join(dir, `${sid}.jsonl`);
  if (state.ownTranscript) return state.ownTranscript;
  if (Date.now() - state.tagCheckedAt > 30_000) {
    state.tagCheckedAt = Date.now();
    const id = leadSessionId();
    if (id) return (state.ownTranscript = join(dir, `${id}.jsonl`));
  }
  // No tag until the first channel message: take the newest transcript since plugin start.
  if (!existsSync(dir)) return undefined;
  const skip = new Set(children());
  const fresh = readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && !skip.has(f.slice(0, -6)))
    .map((f) => ({ f, at: statSync(join(dir, f)).mtimeMs }))
    .filter((x) => x.at >= STARTED_AT - 60_000)
    .sort((a, b) => b.at - a.at)[0];
  return fresh ? join(dir, fresh.f) : undefined;
}

function computeStatus(): Json {
  const term = ownTerminal();
  const controls = ['peek'];
  if (term) controls.push('keys');
  if (findDepartment(state.agentName) && hasTmux()) controls.push('restart');
  const status: Json = { agent: state.agentName, state: 'idle', controls };
  const path = transcriptPath();
  if (path && existsSync(path)) {
    const activity = activityOf(path);
    Object.assign(status, activity);
    // Background subagents don't show in the log: count them by their files.
    const subs = readSubagents(path.replace(/\.jsonl$/, ''), STARTED_AT).running.length;
    if (subs > 0) status['subagents'] = subs;
    else delete status['subagents'];
    if (typeof activity.activity === 'string') status['activity'] = activity.activity.slice(0, 200);
  } else if (state.listeningSince) {
    status['state'] = 'listening';
  } else if (Date.now() - state.lastToolAt < 120_000) {
    status['state'] = 'working';
    if (state.recentTools[0]) status['activity'] = state.recentTools[0];
  }
  if (term) {
    try {
      const screen = readScreen(term, 120);
      const dialog = screenDialog(screen);
      if (dialog) {
        status['state'] = 'waiting';
        status['reason'] = dialog.reason.slice(0, 300);
        if (dialog.reasonCode) status['reasonCode'] = dialog.reasonCode;
        status['dialog'] = { question: dialog.question, options: dialog.options };
      } else if (screenCompacting(screen)) {
        status['state'] = 'compacting';
      }
    } catch {
      // screen unreadable: status from the transcript
    }
  }
  return status;
}

export function reportStatus(): void {
  if (!state.ws || !state.connected || state.rigSeat) return;
  let status: Json;
  try {
    status = computeStatus();
  } catch (error) {
    log(`status: ${String(error)}`);
    return;
  }
  const key = JSON.stringify(status);
  if (key === state.statusKey && Date.now() - state.statusAt < 30_000) return;
  state.statusKey = key;
  state.statusAt = Date.now();
  state.ws.send(JSON.stringify({ t: 'status', agents: [status] }));
}

/** Agent screen for "peek": text and a note above it (its source) if not the terminal itself. */
function peekText(): { text: string; note?: Said; result?: Said } {
  const term = ownTerminal();
  if (term) return { text: readScreen(term, 45) };
  const path = transcriptPath();
  if (path && existsSync(path))
    return {
      text: transcriptScreen(readTailLines(path), 30),
      note: said('seat.screenViaTranscript', {}),
    };
  const calls = said('seat.recentCalls', { calls: state.recentTools.join(' · ') || '—' });
  return {
    text: calls.text,
    result: calls,
    note: said('seat.noScreen', {
      harness: state.harness,
      windows: process.platform === 'win32' ? 1 : 0,
    }),
  };
}

export async function onControl(msg: Extract<ServerMessage, { t: 'control' }>): Promise<void> {
  let ok = true;
  let out = '';
  let result: Said | undefined;
  let note: Said | undefined;
  let after: (() => void) | undefined;
  try {
    switch (msg.action) {
      case 'peek': {
        const screen = peekText();
        out = screen.text;
        note = screen.note;
        result = screen.result;
        break;
      }
      case 'enter':
      case 'escape': {
        const term = ownTerminal();
        if (!term) throw new CodedError('seat.noTerminal', {});
        pressKey(term, msg.action);
        result = said('seat.pressed', {});
        break;
      }
      case 'key': {
        const term = ownTerminal();
        if (!term) throw new CodedError('seat.noTerminal', {});
        if (!msg.target || !/^p?\d$/.test(msg.target)) throw new CodedError('host.needOption', {});
        chooseOption(term, msg.target);
        result = said('seat.chosen', { key: msg.target });
        break;
      }
      case 'restart': {
        const target = msg.target ?? state.agentName;
        if (target === state.agentName && !findDepartment(state.agentName))
          throw new CodedError('seat.startedByHuman', {});
        // We restart ourselves after replying: respawn-pane will kill this process too.
        if (target === state.agentName) {
          result = said('seat.restartingSelf', { name: state.agentName });
          after = () => restartDepartment(target);
        } else {
          restartDepartment(target);
          result = said('seat.restartingOther', { name: target });
        }
        break;
      }
      default:
        throw new CodedError('seat.unsupported', { action: msg.action });
    }
    if (result && msg.action !== 'peek') out = result.text;
  } catch (error) {
    ok = false;
    out = error instanceof Error ? error.message : String(error);
    if (error instanceof CodedError) result = { text: out, coded: error.coded };
  }
  state.ws?.send(
    JSON.stringify({
      t: 'control_result',
      reqId: msg.reqId,
      ok,
      text: out.slice(-6000),
      ...(result ? { result: result.coded } : {}),
      ...(note ? { note: note.coded } : {}),
    }),
  );
  if (after) setTimeout(after, 500);
}
