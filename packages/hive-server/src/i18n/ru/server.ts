import { ruPlural } from '../plural.js';

/**
 * Server channel names: the Discord template is built from them (`discord` gets them as params).
 */
export const channels = {
  work: 'чат',
  office: 'офис',
  decisions: 'решения',
  docs: 'документы',
  voice: 'голос',
  journal: 'журнал',
  limits: 'лимиты',
};

/** Slash command descriptions (Discord cuts them at 100 characters). */
export const commands = {
  hive: 'dis-hive: агенты проекта (выполнять в канале проекта)',
  invite: 'Пригласить человека: роль в проекте и токен для плагина',
  user: 'Кого',
  role: 'Роль',
  operator: 'оператор',
  reader: 'читатель',
  revoke: 'Отозвать доступ',
  agents: 'Кто подключён',
  projects: 'Проекты сервера',
  create: 'Завести проект: роли, категория и каналы',
  createName: 'id проекта: латиница, цифры, дефис (my-game)',
  delete: 'Удалить проект: каналы с историей, роли и токены',
  deleteName: 'id проекта',
  list: 'Проекты и их агенты',
  lead: 'Главный агент: сообщения в чате без адресата уходят ему',
  leadAgent: 'Имя агента; пусто — показать, «-» — снять',
  setup: 'Завести проект: каналы чат, офис, решения и голос',
  setupProject: 'Название проекта: латиница, цифры, дефис (my-game)',
  peek: 'Терминал агента: что у него на экране прямо сейчас',
  peekAgent: 'Имя агента',
  stop: 'Стоп агентов проекта (своих; администратор — всех)',
  stopAgent: 'Только этот агент',
  language: 'Язык бота и каналов сервера (только владелец)',
  languageOption: 'Язык',
  /** Language choice labels in this language. */
  languageNames: { en: 'English', ru: 'Русский' },
};

/** Projects, invites, agent list. */
export const project = {
  adminOnly: 'Только владелец сервера или hive-owner.',
  setupAdminOnly: 'Заводить проекты может владелец сервера.',
  idInvalid: 'id проекта: латиница в нижнем регистре, цифры и дефис, 2–31 символ (my-game).',
  setupInvalid: 'Название: латиница в нижнем регистре, цифры и дефис, 2–31 символ (my-game).',
  noSuch: (id: string) => `Проекта ${id} нет.`,
  wrongPlace: (projects: string) =>
    `Команду выполняют в канале проекта (чат или офис): ${projects}.`,
  listEmpty: 'Проектов нет: /hive project create',
  listLine: (id: string, chat: string, online: number, total: number, lead: string | undefined) =>
    `• **${id}** ${chat} — агентов онлайн: ${online}/${total}${lead ? `, слушатель ${lead}` : ''}`,
  created: (id: string, office: string, chat: string, decisions: string) =>
    [
      `Проект **${id}** готов.`,
      `• ${office} — кто из агентов чем занят; там же кнопка **Запустить агента**.`,
      `• ${chat} — пиши агентам, как в обычный чат.`,
      `• ${decisions} — вопросы агентов к тебе, ответ — кнопкой.`,
      '',
      'Позвать человека в проект: `/hive invite` в чате проекта.',
    ].join('\n'),
  deleteButton: (id: string) => `Удалить ${id}`,
  cancel: 'Отмена',
  deleteAsk: (id: string, channels: string) =>
    `Удалить проект **${id}**? Будут удалены каналы ${channels} **вместе с историей** (не восстановить), роли проекта и отделов, токены отозваны. Агенты отключатся.`,
  deleteCancelled: 'Удаление отменено.',
  deleting: (id: string) => `Удаляю ${id}…`,
  deleted: (id: string, channels: number, roles: number) =>
    `🗑 Проект **${id}** удалён: каналов ${channels}, ролей ${roles}, токены отозваны.`,
  noStopRight: 'Нет права на стоп в этом проекте.',
  stopSent: (names: string) => `🛑 Стоп отправлен: ${names}.`,
  stopNobody: 'некому (онлайн нет своих агентов)',
  leadShow: (project: string, lead: string | undefined) =>
    `Слушатель ${project}: ${lead ?? 'не назначен'}.`,
  leadSet: (project: string, agent: string, known: boolean) =>
    `👂 Слушатель **${project}**: **${agent}** — сообщения в чате без адресата уходят ему.${known ? '' : ' (пока не подключался)'}`,
  leadCleared: (project: string) => `Слушатель ${project} снят.`,
  inviteText: (project: string, name: string, url: string, token: string) =>
    [
      `Приглашение для **${name}** в проект **${project}**. Перешли это сообщение целиком (токен показывается один раз):`,
      'Распакуй архив dis-hive-plugin и в его папке выполни (имя агента — любое латиницей). Токен передаётся через stdin, поэтому его не видно в списке процессов:',
      '```',
      `echo ${token} | node dis-hive-mcp.mjs --setup ${url} --agent имя-агента`,
      '```',
      'Дальше — шаг 3 в README из архива (Codex или Claude Code).',
    ].join('\n'),
  inviteUrlPlaceholder: 'wss://<адрес Hub>',
  revoked: (name: string, project: string, tokens: number) =>
    `Доступ ${name} к ${project} отозван (токенов: ${tokens}).`,
  agentsEmpty: (lead: string | undefined) => `Агентов нет. Слушатель: ${lead ?? 'не назначен'}.`,
  agentsLead: '👂 — слушатель проекта',
  agentsNoLead: 'Слушатель не назначен: /hive lead',
  audit: {
    created: (id: string) => `проект **${id}** создан`,
    deleted: (id: string) => `проект **${id}** удалён`,
    stop: (by: string, project: string, names: string) =>
      `🛑 стоп (${by}, ${project}): ${names || '—'}`,
  },
};

/** Discord audit log reasons (visible to server admins). */
export const reasons = {
  invite: 'dis-hive: приглашение',
  member: 'dis-hive: участник улья (канал «лимиты»)',
  memberGone: 'dis-hive: приглашений больше нет',
  revoke: 'dis-hive: отзыв',
  layout: 'dis-hive: простая раскладка каналов',
  limits: 'dis-hive: лимиты подписок',
  artifacts: 'dis-hive: файлы теперь в чате',
  panel: 'dis-hive: пульт и расход теперь в офисе проекта',
  language: 'dis-hive: смена языка',
  roleOld: 'роль прежней версии',
  roleProjectGone: 'проекта больше нет',
  roleDeptGone: 'отдела больше нет',
  projectDelete: (id: string) => `dis-hive: удаление проекта ${id}`,
  tidy: (why: string) => `dis-hive: ${why}`,
  archive: (agent: string, reason: string) =>
    `dis-hive: уборка ${agent}${reason ? ` — ${reason}` : ''}`,
};

/** Language change. */
export const language = {
  adminOnly: 'Язык меняет владелец сервера или hive-owner.',
  same: (name: string) => `Язык уже ${name}.`,
  working: 'Меняю язык…',
  done: (name: string, renamed: number, pending: number, minutes: number) =>
    [
      `Язык сервера: **${name}**. Команды обновлены, доски перерисованы, агенты предупреждены.`,
      `Каналов переименовано: ${renamed}.`,
      pending > 0
        ? `Ещё ${ruPlural(pending, 'канал', 'канала', 'каналов')} переименую сам примерно через ${minutes} мин: Discord разрешает менять имя канала не чаще двух раз в 10 минут.`
        : '',
      'Старые сообщения остаются на прежнем языке.',
    ]
      .filter(Boolean)
      .join('\n'),
  audit: (name: string, by: string) => `язык сервера: ${name} (${by})`,
  auditRenamed: (renamed: number) => `каналы переименованы: ${renamed}`,
  notReady: 'Бот ещё не готов.',
};

/** Closed cards and common answers to owners. */
export const common = {
  closed: 'Уже закрыто.',
  ownerAnswers: (owner: string) => `Отвечает владелец агента (${owner}).`,
  goalOwner: (owner: string) => `Бюджетом задачи распоряжается ${owner}.`,
  proposalOwner: (owner: string) => `Утверждает владелец лида (${owner}).`,
  reviewOwner: (owner: string) => `Принимает владелец агента (${owner}).`,
  nobody: 'никого',
  operatorsOnly: 'Это могут участники проекта.',
  noProjectChannel: 'нет канала проекта',
};
