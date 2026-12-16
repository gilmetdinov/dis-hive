import type { limits as ru } from '../ru/limits.js';

export const limits: typeof ru = {
  titlePrefix: '**Subscription limits',
  head: '**Subscription limits** — usage so far, updated automatically.',
  empty:
    'Nothing yet. Figures come from the dis-hive service on each person’s computer after an agent first works.',
  hidden: (n: number) => `${n} more ${n === 1 ? 'person hides' : 'people hide'} their limits.`,
  foot: 'Show or hide yours with the buttons below. Everyone on the server can see them.',
  providerClaude: 'Claude',
  providerCodex: 'ChatGPT / Codex',
  session: 'session (5 h)',
  week: 'week',
  weekModel: (label: string) => `week, ${label}`,
  weekModelDefault: 'model',
  resetsAt: (ts: number) => ` · resets <t:${ts}:R>`,
  resetDone: ' · already reset',
  dataFrom: (provider: string, ts: number) => `-# ${provider}: figures from <t:${ts}:R>`,
  show: 'Show mine',
  hide: 'Hide mine',
  nowShown: 'Your limits are now visible on the server.',
  nowShownWait:
    ' Figures appear once the dis-hive service on your computer sends them (after an agent works).',
  nowHidden: 'Your limits are hidden.',
};
