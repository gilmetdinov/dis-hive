/**
 * Шаблон Discord-сервера как данные (spec 8.1, 8.5, 9.1).
 * Здесь нет обращений к Discord API: только декларация. `planGuild` превращает
 * шаблон в конкретный план для проекта, `diffPlan` делает применение идемпотентным.
 */

/** Доступ роли к каналу; отсутствующий флаг — «не выдаём». */
export interface ChannelAccess {
  view?: boolean;
  history?: boolean;
  send?: boolean;
  connect?: boolean;
  speak?: boolean;
  mentionRoles?: boolean;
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
  /** Ключ — имя роли (`@everyone` — особый случай), значение — доступ. */
  access: Record<string, ChannelAccess>;
}

export interface GuildTemplate {
  roles: RoleTemplate[];
  channels: ChannelTemplate[];
}

const reader: ChannelAccess = { view: true, history: true };
const readerSend: ChannelAccess = { view: true, history: true, send: true };
const silentVoice: ChannelAccess = { view: true, connect: true };
const speaking: ChannelAccess = { view: true, connect: true, speak: true };

/**
 * Роли проекта по матрице 9.1. `guest` — общая роль сервера, поэтому без `{proj}`.
 * Источник истины для управления — список разрешений приложения (9.1), роли нужны
 * для видимости и удобства.
 */
export const projectRoles: RoleTemplate[] = [
  { name: '{proj}-reader', permissions: [] },
  { name: '{proj}-listener', permissions: [] },
  { name: '{proj}-speaker', permissions: [] },
  { name: '{proj}-operator-text', permissions: [] },
  { name: '{proj}-operator-voice', permissions: [] },
  { name: '{proj}-approver', permissions: [] },
  { name: '{proj}-usage', permissions: [] },
];

/**
 * Каналы проекта 8.1 и общие каналы 9.1/10.1. `#usage` виден только роли
 * `{proj}-usage` (право `view_usage`, 10.1); `#control` и `#audit` — утверждающим.
 */
export const defaultGuildTemplate: GuildTemplate = {
  roles: [{ name: 'guest', permissions: [] }, ...projectRoles],
  channels: [
    {
      name: '{proj}',
      type: 'category',
      access: {
        '@everyone': { view: false },
        '{proj}-reader': { view: true },
        '{proj}-listener': { view: true },
        '{proj}-speaker': { view: true },
        '{proj}-operator-text': { view: true },
        '{proj}-operator-voice': { view: true },
        '{proj}-approver': { view: true },
      },
    },
    {
      name: '{proj}-work',
      type: 'text',
      parentName: '{proj}',
      access: {
        '@everyone': { view: false },
        '{proj}-reader': reader,
        '{proj}-listener': reader,
        '{proj}-speaker': reader,
        '{proj}-operator-text': { ...readerSend, mentionRoles: true },
        '{proj}-approver': reader,
      },
    },
    {
      name: '{proj}-decisions',
      type: 'text',
      parentName: '{proj}',
      access: {
        '@everyone': { view: false },
        '{proj}-reader': reader,
        '{proj}-listener': reader,
        '{proj}-speaker': reader,
        '{proj}-operator-text': readerSend,
        '{proj}-approver': reader,
      },
    },
    {
      name: '{proj}-artifacts',
      type: 'text',
      parentName: '{proj}',
      access: {
        '@everyone': { view: false },
        '{proj}-reader': reader,
        '{proj}-listener': reader,
        '{proj}-speaker': reader,
        '{proj}-operator-text': readerSend,
        '{proj}-approver': reader,
      },
    },
    {
      name: '{proj}-voice',
      type: 'voice',
      parentName: '{proj}',
      access: {
        '@everyone': { view: false, connect: false },
        '{proj}-listener': silentVoice,
        '{proj}-speaker': speaking,
        '{proj}-operator-voice': speaking,
      },
    },
    {
      name: 'control',
      type: 'text',
      access: {
        '@everyone': { view: false },
        '{proj}-approver': reader,
      },
    },
    {
      name: 'audit',
      type: 'text',
      access: {
        '@everyone': { view: false },
        '{proj}-approver': reader,
      },
    },
    {
      name: 'usage',
      type: 'text',
      access: {
        '@everyone': { view: false },
        '{proj}-usage': { view: true, history: true },
      },
    },
  ],
};
