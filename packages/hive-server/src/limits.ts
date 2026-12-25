import type { Messages } from './i18n/index.js';
import type { UsageAccount } from './wire.js';

/**
 * "limits" channel: how much of their subscriptions the server's people have left (Claude: 5 h
 * session and week, Codex/ChatGPT: its windows). Only those who allowed theirs to be shown.
 */

export interface PersonUsage {
  name: string;
  accounts: UsageAccount[];
}

function bar(used: number): string {
  const n = Math.max(0, Math.min(10, Math.round(used / 10)));
  return `${'█'.repeat(n)}${'░'.repeat(10 - n)}`;
}

function windowLabel(w: UsageAccount['windows'][number], m: Messages): string {
  if (w.kind === 'session') return m.limits.session;
  if (w.kind === 'week') return m.limits.week;
  return m.limits.weekModel(w.label ?? m.limits.weekModelDefault);
}

export function limitsLines(person: PersonUsage, nowSec: number, m: Messages): string[] {
  const provider = { claude: m.limits.providerClaude, codex: m.limits.providerCodex };
  const lines = [`**${person.name}**`];
  for (const account of person.accounts) {
    for (const w of account.windows) {
      const used = Math.round(w.usedPct);
      const warn = used >= 90 ? ' ⚠️' : '';
      const reset =
        w.resetsAt && w.resetsAt > nowSec
          ? m.limits.resetsAt(w.resetsAt)
          : w.resetsAt
            ? m.limits.resetDone
            : '';
      lines.push(
        `${provider[account.provider]} · ${windowLabel(w, m)} \`${bar(used)}\` ${used}%${warn}${reset}`,
      );
    }
    const at = Math.floor(Date.parse(account.at) / 1000);
    if (Number.isFinite(at)) lines.push(m.limits.dataFrom(provider[account.provider], at));
  }
  return lines;
}

/** Full text of the panel message. */
export function renderLimits(
  people: PersonUsage[],
  hiddenCount: number,
  nowSec: number,
  m: Messages,
): string {
  const blocks = people
    .filter((p) => p.accounts.length > 0)
    .map((p) => limitsLines(p, nowSec, m).join('\n'));
  const foot = [hiddenCount > 0 ? m.limits.hidden(hiddenCount) : '', m.limits.foot]
    .filter(Boolean)
    .join(' ');
  return [m.limits.head, '', blocks.join('\n\n') || m.limits.empty, '', `-# ${foot}`]
    .join('\n')
    .slice(0, 1990);
}
