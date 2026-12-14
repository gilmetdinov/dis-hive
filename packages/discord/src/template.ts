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

export interface ChannelTemplate {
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
  { name: '{proj}-reader', permissions: [] },
  { name: '{proj}-listener', permissions: [] },
  { name: '{proj}-speaker', permissions: [] },
  { name: '{proj}-operator-text', permissions: [] },
  { name: '{proj}-operator-voice', permissions: [] },
  { name: '{proj}-approver', permissions: [] },
];

/**
 * Роли сервера. `hive-owner` — владелец (видит `#audit`, 9.1); `hive-control` —
 * держатели `emergency_stop` хотя бы в одном проекте (панель стопа в `#control`, 9.2);
 * `hive-usage` — право `view_usage` (10.1). Выдаются приложением по списку прав.
 */
export const serverRoles: RoleTemplate[] = [
  { name: 'guest', permissions: [] },
  { name: 'hive-owner', permissions: [] },
  { name: 'hive-control', permissions: [] },
  { name: 'hive-usage', permissions: [] },
];

const projectText = (name: string, operatorText: ChannelAccess): ChannelTemplate => ({
  name,
  type: 'text',
  parentName: '{proj}',
  access: {
    [EVERYONE]: everyoneText,
    [BOT]: botText,
    '{proj}-reader': reader,
    '{proj}-listener': reader,
    '{proj}-speaker': reader,
    '{proj}-operator-text': operatorText,
    '{proj}-approver': reader,
  },
});

export const defaultGuildTemplate: GuildTemplate = {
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
        '{proj}-listener': { view: true },
        '{proj}-speaker': { view: true },
        '{proj}-operator-text': { view: true },
        '{proj}-operator-voice': { view: true },
        '{proj}-approver': { view: true },
      },
    },
    projectText('{proj}-work', readerSend),
    // Решения — кнопками утверждающих (8.4); писать сюда могут только операторы.
    projectText('{proj}-decisions', readerSend),
    projectText('{proj}-artifacts', readerSend),
    {
      name: '{proj}-voice',
      type: 'voice',
      parentName: '{proj}',
      access: {
        [EVERYONE]: everyoneVoice,
        [BOT]: botVoice,
        // Listener явно без Speak: иначе он унаследует его от прав сервера.
        '{proj}-listener': { ...silentVoice, speak: false },
        '{proj}-speaker': speaking,
        '{proj}-operator-voice': speaking,
      },
    },
  ],
  serverChannels: [
    {
      name: 'control',
      type: 'text',
      access: {
        [EVERYONE]: everyoneText,
        [BOT]: botText,
        'hive-owner': reader,
        'hive-control': reader,
      },
    },
    {
      // Аудит — всех проектов, поэтому только владельцу (9.1 «отказы видны владельцу»).
      name: 'audit',
      type: 'text',
      access: {
        [EVERYONE]: everyoneText,
        [BOT]: botText,
        'hive-owner': reader,
      },
    },
    {
      // Read-only, бот — единственный автор (10.1).
      name: 'usage',
      type: 'text',
      access: {
        [EVERYONE]: everyoneText,
        [BOT]: botText,
        'hive-usage': reader,
      },
    },
  ],
};
