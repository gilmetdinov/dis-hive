import type { goals as ru } from '../ru/goals.js';

export const goals: typeof ru = {
  grantUsed: (spent: number, pct: number) => `~${spent}% of ${pct}%`,
  grantStopped: ' · ⏸ grant used up',
  grantAsks: (pct: number) => ` · asks for +${pct}%`,
  paused: '⏸ **budget used up — agents are stopped**',
  done: '✅ done',
  head: (title: string, owner: string, status: string) =>
    `🎯 **${title}** · ${owner}${status ? ` · ${status}` : ''}`,
  budget: (bar: string, spent: number, total: number, free: number) =>
    `budget \`${bar}\` ${spent}% of ${total}% of the week · ${free}% free for departments`,
  pending: (agent: string, people: string, pct: number) =>
    `· ${agent} (${people}): waiting for approval, ${pct}%`,
  active: (agent: string, people: string, text: string) => `· ${agent} (${people}): ${text}`,
  noGrant: (list: string) => `-# no grant: ${list}`,
  notCounted:
    '-# Spend is not counted yet: figures arrive from the launch service after agents work.',
};
