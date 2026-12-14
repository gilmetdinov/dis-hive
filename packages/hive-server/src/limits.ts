import type { UsageAccount } from './wire.js';

/**
 * Канал «лимиты»: сколько осталось по подпискам у людей сервера (Claude — сессия 5 ч и
 * неделя, Codex/ChatGPT — его окна). Только у тех, кто разрешил показывать свои.
 */

export interface PersonUsage {
  name: string;
  accounts: UsageAccount[];
}

const PROVIDER = { claude: 'Claude', codex: 'ChatGPT / Codex' } as const;

function bar(used: number): string {
  const n = Math.max(0, Math.min(10, Math.round(used / 10)));
  return `${'█'.repeat(n)}${'░'.repeat(10 - n)}`;
}

function windowLabel(w: UsageAccount['windows'][number]): string {
  if (w.kind === 'session') return 'сессия (5 ч)';
  if (w.kind === 'week') return 'неделя';
  return `неделя, ${w.label ?? 'модель'}`;
}

export function limitsLines(person: PersonUsage, nowSec: number): string[] {
  const lines = [`**${person.name}**`];
  for (const account of person.accounts) {
    for (const w of account.windows) {
      const used = Math.round(w.usedPct);
      const warn = used >= 90 ? ' ⚠️' : '';
      const reset =
        w.resetsAt && w.resetsAt > nowSec
          ? ` · сброс <t:${w.resetsAt}:R>`
          : w.resetsAt
            ? ' · уже сброшен'
            : '';
      lines.push(
        `${PROVIDER[account.provider]} · ${windowLabel(w)} \`${bar(used)}\` ${used}%${warn}${reset}`,
      );
    }
    const at = Math.floor(Date.parse(account.at) / 1000);
    if (Number.isFinite(at)) lines.push(`-# ${PROVIDER[account.provider]}: цифры от <t:${at}:R>`);
  }
  return lines;
}

/** Текст сообщения-панели целиком. */
export function renderLimits(people: PersonUsage[], hiddenCount: number, nowSec: number): string {
  const blocks = people
    .filter((p) => p.accounts.length > 0)
    .map((p) => limitsLines(p, nowSec).join('\n'));
  const head = '**Лимиты подписок** — сколько уже израсходовано; обновляется само.';
  const empty =
    'Пока пусто. Цифры приходят от сервиса dis-hive на компьютере каждого — после первой работы агента.';
  const foot = [
    hiddenCount > 0 ? `Ещё ${hiddenCount} чел. не показывают свои лимиты.` : '',
    'Показывать или скрыть свои — кнопкой ниже. Видно всем участникам сервера.',
  ]
    .filter(Boolean)
    .join(' ');
  return [head, '', blocks.join('\n\n') || empty, '', `-# ${foot}`].join('\n').slice(0, 1990);
}
