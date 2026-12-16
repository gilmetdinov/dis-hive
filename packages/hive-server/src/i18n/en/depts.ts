import { enPlural } from '../plural.js';
import type { depts as ruDepts } from '../ru/depts.js';

export const depts: typeof ruDepts = {
  reason: {
    goal_done: 'the owner finished the task',
    lead: 'the lead closed it',
    human: 'closed from the office',
    grant_over: 'the grant ran out and was not extended within 30 minutes',
    dead: 'every session was down for over 15 minutes',
    orphan: 'no open task or grant',
  },
  summary: (dept: string, reason: string, stopped: number, details: string) =>
    `🏁 Department **${dept}** closed: ${reason}. Stopped ${enPlural(stopped, 'session')}.${details ? `\n${details}` : ''}`,
  summaryPart: (dept: string, names: string, reason: string) =>
    `🏁 Closed in department **${dept}**: ${names} (${reason}).`,
  removed: (list: string) => `Clean worktrees removed: ${list}.`,
  kept: (n: number) =>
    `${enPlural(n, 'worktree')} still ${n === 1 ? 'has' : 'have'} work in ${n === 1 ? 'it' : 'them'} — your call in decisions.`,
  button: 'Close department',
  confirm: (dept: string, people: string) =>
    `Close department **${dept}** (${people})? Live members get up to 2 minutes to commit and report, then the sessions stop and leave the office. Clean merged worktrees go away; anything with work in it, I’ll ask you first.`,
  confirmYes: 'Yes, close it',
  closing: (dept: string) =>
    `Closing department **${dept}**: up to 2 minutes to save work, the wrap-up lands in its thread.`,
  notDept: (name: string) =>
    `**${name}** isn’t a department member — only departments close this way.`,
  audit: {
    requested: (dept: string, reason: string, by: string) =>
      `closing department **${dept}**: ${reason}${by ? ` (${by})` : ''}`,
    done: (dept: string, stopped: number, removed: number, kept: number) =>
      `department **${dept}** closed: ${stopped} sessions, ${removed} worktrees removed, ${kept} kept`,
    failed: (dept: string, error: string, attempts: number) =>
      `department **${dept}** did not close (attempt ${attempts}): ${error}`,
    worktree: (path: string, verdict: string, by: string) => `worktree ${path}: ${verdict} (${by})`,
  },
  wt: {
    card: (owner: string, dept: string, path: string, branch: string, what: string) =>
      `🌿 <@${owner}>, department **${dept}** is closed but left work in its worktree.\n\`${path}\`${branch ? ` · branch \`${branch}\`` : ''}\n${what}`,
    changed: (n: number) => `${enPlural(n, 'file')} changed`,
    untracked: (n: number) => `${enPlural(n, 'new file')} not in git`,
    unmerged: (n: number) => `${enPlural(n, 'commit')} on no other branch`,
    busy: 'something is still running there',
    keep: 'Keep',
    remove: 'Delete',
    confirm: (path: string, what: string) =>
      `Delete \`${path}\` and its branch? You lose: ${what}. No undo.`,
    confirmYes: 'Yes, delete — work is lost',
    kept: (by: string) => `📌 kept — ${by}`,
    removed: (by: string) => `🗑 deleted — ${by}`,
    gone: 'This card is already closed.',
    ownerOnly: (owner: string) => `The department’s owner decides (${owner}).`,
    hostOffline: 'The owner’s launch service is offline — try again once it reconnects.',
    verdictKept: 'kept',
    verdictRemoved: 'deleted',
  },
};
