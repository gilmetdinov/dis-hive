/**
 * Шаблон Discord-сервера как данные (spec 8.1, 8.5, 9.1, 10.1).
 * Здесь нет обращений к Discord API: только декларация. `planGuild` превращает
 * шаблон в конкретный план для проектов, `diffPlan` делает применение идемпотентным.
 *
 * Важно про модель прав Discord: у `@everyone` на уровне сервера по умолчанию есть
 * `SendMessages`, `Speak`, `MentionEveryone` и т.п. Поэтому закрытые каналы явно
 * запрещают их `@everyone`, а роли получают только то, что разрешено матрицей 9.1.
 */

/** Доступ роли к каналу: `true` — allow, `false` — deny, отсутствие — наследовать. */
export interface ChannelAccess {
  view?: boolean;
  history?: boolean;
  send?: boolean;
  connect?: boolean;
  speak?: boolean;
  /** `@everyone`/`@here` и упоминание неупоминаемых ролей. Только для deny. */
  mentionEveryone?: boolean;
  /** Писать в треды и создавать публичные треды (ответы агентов — в тредах, 8.4). */
  threads?: boolean;
}

export interface RoleTemplate {
  /** `{proj}` подставляется идентификатором проекта. */
  name: string;
  /** Права уровня сервера: доступ к каналам выдаётся overwrites, не здесь. */
  permissions: string[];
}

/** Логический канал продукта: язык сервера меняет его имя, но не суть и права. */
export type ChannelKey = 'work' | 'office' | 'decisions' | 'docs' | 'voice' | 'journal' | 'limits';

/** Имена каналов на одном языке: словарь Hub передаёт их параметром, пакет языков не знает. */
export type ChannelNames = Record<ChannelKey, string>;

export const CHANNEL_KEYS: readonly ChannelKey[] = [
  'work',
  'office',
  'decisions',
  'docs',
  'voice',
  'journal',
  'limits',
];

export interface ChannelTemplate {
  /** Логический канал: у него есть имя на языке сервера. У категории проекта ключа нет. */
  key?: ChannelKey;
  name: string;
  type: 'category' | 'text' | 'voice';
  parentName?: string;
  /**
   * Ключ — имя роли; особые ключи: `@everyone` и `@bot` (собственный участник бота,
   * применяющий код подставляет его id). Значение — доступ.
   */
  access: Record<string, ChannelAccess>;
}

export interface GuildTemplate {
  /** Роли сервера: создаются один раз, без `{proj}`. */
  serverRoles: RoleTemplate[];
  /** Общие каналы сервера (`#control`, `#audit`, `#usage`): один раз на сервер. */
  serverChannels: ChannelTemplate[];
  /** Роли проекта: на каждый проект. */
  projectRoles: RoleTemplate[];
  /** Категория и каналы проекта: на каждый проект. */
  projectChannels: ChannelTemplate[];
}

/** Старые имена (до упрощения): `<proj>-work` и т.д. — для переезда существующих серверов. */
export const LEGACY_CHANNEL_NAMES = {
  work: '{proj}-work',
  office: '{proj}-office',
  decisions: '{proj}-decisions',
  docs: '{proj}-docs',
  voice: '{proj}-voice',
  journal: 'audit',
  limits: 'usage',
} as const;

/** Ключ канала: «категория/имя» или просто имя для каналов вне категории. */
export function channelKey(channel: { name: string; parentName?: string | undefined }): string {
  return channel.parentName ? `${channel.parentName}/${channel.name}` : channel.name;
}

/** Особые ключи overwrites. */
export const EVERYONE = '@everyone';
export const BOT = '@bot';

const reader: ChannelAccess = { view: true, history: true };
const readerSend: ChannelAccess = { view: true, history: true, send: true, threads: true };
const silentVoice: ChannelAccess = { view: true, connect: true };
const speaking: ChannelAccess = { view: true, connect: true, speak: true };

/** Закрытый текстовый канал: `@everyone` не видит, не пишет и не зовёт всех. */
const everyoneText: ChannelAccess = {
  view: false,
  send: false,
  mentionEveryone: false,
  threads: false,
};
/** Закрытый голосовой канал: `@everyone` не видит, не подключается и не говорит. */
const everyoneVoice: ChannelAccess = { view: false, connect: false, speak: false, send: false };

/** Бот должен видеть закрытые каналы, которые сам создаёт, иначе потеряет к ним доступ. */
const botText: ChannelAccess = { view: true, history: true, send: true, threads: true };
const botVoice: ChannelAccess = { view: true, connect: true, speak: true };

/**
 * Роли проекта по матрице 9.1. Источник истины для управления — список разрешений
 * приложения (9.1), роли нужны для видимости и удобства.
 *
 * Роли департаментов (вариант A, 8.4) создаются из конфига Hub с `mentionable: true`:
 * тогда operator-text упоминает их без широкого `MentionEveryone`.
 */
export const projectRoles: RoleTemplate[] = [
  // Смотрит: читает каналы проекта и слушает голос, сам не пишет и не говорит.
  { name: '{proj}-reader', permissions: [] },
  // Участник: пишет в чат, говорит в голосе, запускает и ведёт своих агентов.
  { name: '{proj}-operator-text', permissions: [] },
];

/**
 * Роли прежних версий: Hub удаляет их при старте (listener/speaker/approver/operator-voice
 * никто не выдавал — их заменили reader и operator-text).
 */
export const obsoleteProjectRoleSuffixes = ['listener', 'speaker', 'operator-voice', 'approver'];
export const obsoleteServerRoles = ['guest', 'hive-control', 'hive-usage'];

/**
 * Роли сервера. `hive-owner` — владелец (видит `#audit`, 9.1); `hive-control` —
 * держатели `emergency_stop` хотя бы в одном проекте (панель стопа в `#control`, 9.2);
 * `hive-usage` — право `view_usage` (10.1). Выдаются приложением по списку прав.
 */
export const serverRoles: RoleTemplate[] = [
  { name: 'hive-owner', permissions: [] },
  // Все, кого пригласили в любой проект улья: видят канал «лимиты».
  { name: 'hive-member', permissions: [] },
];

const projectText = (
  key: ChannelKey,
  names: ChannelNames,
  operatorText: ChannelAccess,
): ChannelTemplate => ({
  key,
  name: names[key],
  type: 'text',
  parentName: '{proj}',
  access: {
    [EVERYONE]: everyoneText,
    [BOT]: botText,
    '{proj}-reader': reader,
    '{proj}-operator-text': operatorText,
  },
});

/**
 * Шаблон сервера для имён каналов одного языка. Каналы проекта лежат в категории с id проекта
 * и называются коротко — поэтому канал определяется парой «категория/имя» (`channelKey`).
 */
export const guildTemplate = (names: ChannelNames): GuildTemplate => ({
  serverRoles,
  projectRoles,
  projectChannels: [
    {
      name: '{proj}',
      type: 'category',
      access: {
        [EVERYONE]: everyoneText,
        [BOT]: { view: true },
        '{proj}-reader': { view: true },
        '{proj}-operator-text': { view: true },
      },
    },
    projectText('work', names, readerSend),
    // Офис — доска бота: писать в него не может никто, кроме бота.
    projectText('office', names, reader),
    // Решения — кнопками утверждающих (8.4); писать сюда могут только операторы.
    projectText('decisions', names, readerSend),
    // Документы — отчёты, сравнения, скриншоты агентов: пост бота + тред для обсуждения.
    projectText('docs', names, readerSend),
    {
      key: 'voice',
      name: names.voice,
      type: 'voice',
      parentName: '{proj}',
      access: {
        [EVERYONE]: everyoneVoice,
        [BOT]: botVoice,
        // Reader явно без Speak: иначе он унаследует его от прав сервера.
        '{proj}-reader': { ...silentVoice, speak: false },
        '{proj}-operator-text': speaking,
      },
    },
  ],
  serverChannels: [
    {
      // Журнал — события всех проектов, поэтому только владельцу (9.1 «отказы видны владельцу»).
      key: 'journal',
      name: names.journal,
      type: 'text',
      access: {
        [EVERYONE]: everyoneText,
        [BOT]: botText,
        'hive-owner': reader,
      },
    },
    {
      // Лимиты подписок — только участникам улья (владелец и приглашённые), пишет только бот;
      // показываются только те, кто сам разрешил.
      key: 'limits',
      name: names.limits,
      type: 'text',
      access: {
        [EVERYONE]: everyoneText,
        [BOT]: botText,
        'hive-owner': reader,
        'hive-member': reader,
      },
    },
  ],
});
