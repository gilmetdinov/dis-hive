import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import { MAX_TEAM, type AgentListing } from 'hive-server/wire';
import { LANGUAGE_NAME_FOR_AGENTS } from 'hive-server/i18n';
import { readRegistry, REGISTRY_FILE } from 'hive-server/sessions';
import { addReported, canonical, listWorktrees } from 'hive-server/worktrees';
import { state } from './state.js';
import { HUB_URL, type Json, VERSION } from './config.js';
import { liveChannel, requestHub, sendHub, settleTask } from './hub-link.js';
import { departments } from './departments.js';
import { reportStatus } from './status.js';

/** Agent list as lines: who, where, busy with what, and how to write to them. */
export function agentLines(agents: AgentListing[]): string {
  if (agents.length === 0) return 'no agents in the project';
  const lines = agents.map((a) => {
    const where = a.lead ? 'lead' : a.dept ? `department ${a.dept}` : (a.role ?? 'no department');
    const now = a.online
      ? `${a.state ?? 'online'}${a.activity ? `: ${a.activity}` : ''}`
      : 'offline';
    return `${a.name}${a.name === state.agentName ? ' (you)' : ''} · ${where} · ${now} · ${a.harness} · owner ${a.owner}`;
  });
  return `${lines.join('\n')}\n\nWrite with send_to_agent to="<name>" (a department name reaches all its members); offline agents get mail when they are back. Agents of other owners: send_note.`;
}

/**
 * Take the inbox. What the channel already showed is a one-line header: the text is in the
 * conversation above, and repeating it only bloats the context.
 */
function takeInbox(): string {
  return state.inbox
    .splice(0)
    .map((m) => (m.live ? `(already shown above) ${m.text.split('\n')[0] ?? ''}` : m.text))
    .join('\n\n');
}

function noMessages(what: string): string {
  return liveChannel()
    ? `${what}. In this session messages arrive by themselves as <channel source="dis-hive"> events: you do not need to poll.`
    : what;
}

export function text(content: string, isError = false): Json {
  return { content: [{ type: 'text', text: content }], ...(isError ? { isError: true } : {}) };
}

/** Files for discord_post: paths → base64 (up to 5 files of 8 MB). */
function readFiles(paths: unknown): Array<{ name: string; data: string }> {
  if (!Array.isArray(paths)) return [];
  return paths.slice(0, 5).map((raw) => {
    const path = String(raw);
    if (!existsSync(path)) throw new Error(`no such file: ${path}`);
    const size = statSync(path).size;
    if (size > 8 * 1024 * 1024) throw new Error(`${path}: over 8 MB (the Discord limit)`);
    return { name: basename(path), data: readFileSync(path).toString('base64') };
  });
}

/**
 * The lead asks for a department: a grant request from the task budget. Hub starts the department
 * via the owner's host service only after "Approve" in "decisions". Same name tops up the grant.
 */
async function requestDepartment(args: Json): Promise<Json> {
  const name = String(args['name'] ?? '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(name))
    return text('name: latin letters, digits, . _ -', true);
  const pct = Number(args['budget_pct']);
  if (!Number.isFinite(pct) || pct <= 0)
    return text('budget_pct: share of the weekly limit, %', true);
  const payload: Json = {
    t: 'grant',
    agent: state.agentName,
    name,
    pct,
    reason: String(args['reason'] ?? '').slice(0, 600) || 'not given',
    brief: String(args['brief'] ?? '').slice(0, 4000),
  };
  const parts = Array.isArray(args['parts'])
    ? args['parts'].map((part) => String(part).slice(0, 600)).slice(0, MAX_TEAM)
    : [];
  if (parts.length > 0) payload['parts'] = parts;
  const size = Number(args['sessions'] ?? (parts.length || NaN));
  if (Number.isFinite(size)) {
    if (!Number.isInteger(size) || size < 1 || size > MAX_TEAM)
      return text(`sessions: from 1 to ${MAX_TEAM}`, true);
    if (parts.length > size)
      return text('parts has more entries than there are members (sessions)', true);
    payload['sessions'] = size;
  }
  if (args['role'])
    payload['role'] = String(args['role'])
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .slice(0, 24);
  if (args['model']) payload['model'] = String(args['model']);
  if (args['effort']) payload['effort'] = String(args['effort']);
  const ack = await sendHub(payload);
  return ack.ok
    ? text(
        `Request for ${name} (${pct}%) went to the owner in #decisions. The answer will arrive as a dis-hive message; there is no department until it is approved — do not wait for it, carry on with your work.`,
      )
    : text(ack.error ?? 'error', true);
}

export async function callTool(name: string, args: Json): Promise<Json> {
  state.lastToolAt = Date.now();
  if (name !== 'wait_for_messages') {
    state.recentTools.unshift(`Discord: ${name.replace(/_/g, ' ')}`);
    state.recentTools.splice(5);
  }
  try {
    switch (name) {
      case 'discord_post': {
        const payload: Json = {
          t: 'post',
          agent: state.agentName,
          text: String(args['text'] ?? ''),
        };
        if (args['reply_to']) payload['replyTo'] = String(args['reply_to']);
        if (args['channel']) payload['channel'] = String(args['channel']);
        const files = readFiles(args['files']);
        if (files.length > 0) payload['files'] = files;
        if (!payload['text'] && files.length === 0) return text('empty message', true);
        const ack = await sendHub(payload);
        if (ack.ok && args['reply_to']) settleTask({ id: String(args['reply_to']) });
        return ack.ok ? text('published') : text(ack.error ?? 'error', true);
      }
      case 'ask_user': {
        const askId = `q${Date.now().toString(36)}`;
        const options = Array.isArray(args['options']) ? args['options'].map(String) : [];
        const ack = await sendHub({
          t: 'ask',
          agent: state.agentName,
          askId,
          question: String(args['question'] ?? ''),
          options,
        });
        return ack.ok
          ? text(`question ${askId} sent; the answer will arrive as a dis-hive message`)
          : text(ack.error ?? 'error', true);
      }
      case 'send_to_agent': {
        const ack = await sendHub({
          t: 'send',
          agent: state.agentName,
          to: String(args['to'] ?? ''),
          text: String(args['text'] ?? ''),
        });
        if (ack.ok) settleTask({ from: String(args['to'] ?? '') });
        return ack.ok
          ? text(ack.error ? `sent (${ack.error})` : 'delivered')
          : text(ack.error ?? 'error', true);
      }
      case 'list_agents': {
        const reply = await requestHub({ t: 'list' });
        if (reply.t !== 'list') return text('unexpected reply from Hub', true);
        return text(agentLines(reply.agents));
      }
      case 'send_note': {
        const ack = await sendHub({
          t: 'note',
          agent: state.agentName,
          to: String(args['to'] ?? ''),
          text: String(args['text'] ?? ''),
        });
        return ack.ok
          ? text(ack.error ? `note sent (${ack.error})` : 'note delivered')
          : text(ack.error ?? 'error', true);
      }
      case 'read_history': {
        const reply = await requestHub({
          t: 'history',
          agent: state.agentName,
          where: String(args['where'] ?? 'work'),
          limit: Math.min(Math.max(Number(args['limit'] ?? 30) || 30, 1), 100),
        });
        if (reply.t !== 'history') return text('unexpected reply from Hub', true);
        if (!reply.ok) return text(reply.error ?? 'not found', true);
        const lines = reply.messages.map(
          (m) =>
            `[${m.at.slice(0, 16).replace('T', ' ')}] ${m.kind === 'agent' ? '🤖 ' : ''}${m.author}: ${m.text}`,
        );
        return text(
          `#${reply.where ?? ''} — ${reply.messages.length} messages.\n\n${lines.join('\n')}`,
        );
      }
      case 'list_threads': {
        const reply = await requestHub({ t: 'threads', agent: state.agentName });
        if (reply.t !== 'threads') return text('unexpected reply from Hub', true);
        return text(
          reply.threads
            .map(
              (th) =>
                `${th.id} · #${th.parent} · ${th.name} · ${th.messages} msgs${th.lastActive ? ` · ${th.lastActive.slice(0, 16).replace('T', ' ')}` : ''}${th.archived ? ' · archived' : ''}`,
            )
            .join('\n') || 'no threads',
        );
      }
      case 'archive_threads': {
        const ids = Array.isArray(args['thread_ids']) ? args['thread_ids'].map(String) : [];
        const reply = await requestHub({
          t: 'archive',
          agent: state.agentName,
          threadIds: ids,
          reason: String(args['reason'] ?? '').slice(0, 200),
        });
        if (reply.t !== 'archived') return text('unexpected reply from Hub', true);
        return text(
          `archived: ${reply.archived.length}${reply.failed.length ? `; failed: ${reply.failed.map((f) => `${f.id} (${f.error})`).join(', ')}` : ''}`,
        );
      }
      case 'propose_goal': {
        const ack = await sendHub({
          t: 'goal',
          agent: state.agentName,
          title: String(args['title'] ?? '').slice(0, 100),
          summary: String(args['summary'] ?? '').slice(0, 1500),
          plan: String(args['plan'] ?? '').slice(0, 1500),
          budgetPct: Number(args['budget_pct']),
          links: Array.isArray(args['links']) ? args['links'].map(String).slice(0, 5) : [],
        });
        return ack.ok
          ? text(
              'the task went to the owner for approval in the decisions channel; the answer will arrive as a dis-hive message',
            )
          : text(ack.error ?? 'error', true);
      }
      case 'spawn_department':
        return await requestDepartment(args);
      case 'publish_doc': {
        let markdown = String(args['markdown'] ?? '');
        if (args['markdown_file']) {
          const path = String(args['markdown_file']);
          if (!existsSync(path)) return text(`no such file: ${path}`, true);
          markdown = readFileSync(path, 'utf8');
        }
        const reply = await requestHub({
          t: 'doc',
          agent: state.agentName,
          title: String(args['title'] ?? '').slice(0, 100),
          summary: String(args['summary'] ?? '').slice(0, 400),
          markdown: markdown.slice(0, 200_000),
          files: readFiles(args['files']),
        });
        if (reply.t !== 'reply') return text('unexpected reply from Hub', true);
        return reply.ok
          ? text(`document published: ${reply.text ?? ''}`)
          : text(reply.error ?? 'error', true);
      }
      case 'request_review': {
        const ack = await sendHub({
          t: 'review',
          agent: state.agentName,
          summary: String(args['summary'] ?? '').slice(0, 600),
          links: Array.isArray(args['links']) ? args['links'].map(String).slice(0, 5) : [],
          files: readFiles(args['files']),
        });
        return ack.ok
          ? text(
              "handed in for review: stop and wait for the owner's decision — it will arrive as a dis-hive message",
            )
          : text(ack.error ?? 'error', true);
      }
      case 'retire_department': {
        const name = String(args['name'] ?? '').toLowerCase();
        if (name === state.agentName) return text('you cannot close yourself', true);
        // Hub closes it via the owner's host service: time to save work, registry, worktrees.
        const reply = await requestHub({ t: 'retire', agent: state.agentName, name });
        if (reply.t !== 'reply') return text('unexpected reply from Hub', true);
        return reply.ok ? text(reply.text ?? 'closing') : text(reply.error ?? 'error', true);
      }
      case 'report_worktree': {
        const project = state.welcome?.project;
        if (!process.env['DISHIVE_MANAGED'] || !project)
          return text('only for department sessions started by dis-hive', true);
        const raw = String(args['path'] ?? '').replace(/^~(?=\/|$)/, homedir());
        const path = canonical(resolve(raw));
        const worktrees = listWorktrees(path);
        const wt = worktrees?.find((w) => path === w.path || path.startsWith(`${w.path}/`));
        if (!worktrees || !wt) return text(`${path} is not inside a git worktree`, true);
        if (wt.main) return text(`${wt.path} is the main worktree, not yours to register`, true);
        addReported(REGISTRY_FILE, project, state.agentName, wt.path);
        return text(
          `registered ${wt.path}${wt.branch ? ` (branch ${wt.branch})` : ''}: when the department closes, dis-hive removes it if everything there is committed and merged; otherwise the owner decides`,
        );
      }
      case 'list_departments': {
        const alive = departments();
        const teams = new Map<string, string[]>();
        for (const d of readRegistry()) {
          if (d.project !== state.welcome?.project || d.name === state.agentName) continue;
          const dept = d.dept ?? d.name;
          const suffix = alive.includes(d.session) ? '' : ' (stopped)';
          teams.set(dept, [...(teams.get(dept) ?? []), `${d.name}${suffix}`]);
        }
        return text(
          [...teams]
            .map(([dept, names]) => `${dept} — ${names.length}: ${names.join(', ')}`)
            .join('\n') || 'no departments',
        );
      }
      case 'check_messages':
        return text(state.inbox.length ? takeInbox() : noMessages('no new messages'));
      case 'wait_for_messages': {
        const timeout = Math.min(Number(args['timeout_sec'] ?? 50) || 50, 1800) * 1000;
        if (state.inbox.length === 0) {
          state.listeningSince = Date.now();
          reportStatus();
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, timeout);
            state.waiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        state.listeningSince = 0;
        state.lastToolAt = Date.now();
        return text(
          state.inbox.length ? takeInbox() : noMessages('no messages arrived while waiting'),
        );
      }
      case 'dis_hive_status':
        return text(
          JSON.stringify(
            {
              version: VERSION,
              agent: state.agentName,
              harness: state.harness,
              hub: HUB_URL || null,
              connected: state.connected,
              project: state.welcome?.project ?? null,
              language: state.serverLanguage
                ? LANGUAGE_NAME_FOR_AGENTS[state.serverLanguage]
                : null,
              user: state.welcome?.user.name ?? null,
              liveChannel: state.channelCapable,
              inbox: state.inbox.length,
              error: state.lastError || null,
            },
            null,
            2,
          ),
        );
      default:
        return text(`unknown tool ${name}`, true);
    }
  } catch (error) {
    return text(error instanceof Error ? error.message : String(error), true);
  }
}
