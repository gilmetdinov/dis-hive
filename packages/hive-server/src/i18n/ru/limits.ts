/** The "limits" channel: subscription limits panel. */
export const limits = {
  /** Panel start: it is found in the channel by this (in any language, also before a change). */
  titlePrefix: '**Лимиты',
  head: '**Лимиты подписок** — сколько уже израсходовано; обновляется само.',
  empty:
    'Пока пусто. Цифры приходят от сервиса dis-hive на компьютере каждого — после первой работы агента.',
  hidden: (n: number) => `Ещё ${n} чел. не показывают свои лимиты.`,
  foot: 'Показывать или скрыть свои — кнопкой ниже. Видно всем участникам сервера.',
  providerClaude: 'Claude',
  providerCodex: 'ChatGPT / Codex',
  session: 'сессия (5 ч)',
  week: 'неделя',
  weekModel: (label: string) => `неделя, ${label}`,
  weekModelDefault: 'модель',
  resetsAt: (ts: number) => ` · сброс <t:${ts}:R>`,
  resetDone: ' · уже сброшен',
  dataFrom: (provider: string, ts: number) => `-# ${provider}: цифры от <t:${ts}:R>`,
  show: 'Показывать мои',
  hide: 'Скрыть мои',
  nowShown: 'Твои лимиты теперь видны на сервере.',
  nowShownWait:
    ' Цифры появятся, когда сервис dis-hive на твоём компьютере их пришлёт (после работы агента).',
  nowHidden: 'Твои лимиты скрыты.',
};
