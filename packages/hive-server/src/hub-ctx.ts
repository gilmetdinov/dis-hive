/** Общий контекст Hub (`HubCtx`) и формы состояния, которыми владеют отдельные модули. */
import type { Client, Guild, Message, TextChannel, Webhook } from 'discord.js';
import type { WebSocket } from 'ws';
import type { DeptDesk } from './dept-desk.js';
import type { AgentRef, Connection, ControlResult, HubOptions, Project } from './hub-types.js';
import type { Language, Messages } from './i18n/index.js';
import type { PersonUsage } from './limits.js';
import type { ChannelRenamer } from './rename.js';
import type { Store } from './store.js';
import type { TrafficMeter } from './traffic.js';
import type { VoiceRoom } from './voice.js';
import type { TimedMap } from './volatile.js';

/** Карточка приёмки: чья сдача и какие документы к ней относятся. */
export type ReviewRef = AgentRef & { docs?: string[] };
/** Предложение супер-гранта от лида. */
export type GoalProposal = AgentRef & { title: string; summary: string; budgetPct: number };
/** Где карточка в Discord: чтобы поправить её позже (спросили заново, сессия завершилась). */
interface CardPlace {
  channelId?: string;
  messageId?: string;
  /** Метка процесса спросившей сессии (`AgentDecl.session`). */
  session?: string;
}
/** Вопрос агента человеку с вариантами-кнопками. `question` — отпечаток вопроса, не текст. */
export type AskRef = AgentRef & CardPlace & { options: string[]; askId: string; question?: string };
/** Запрос разрешения у человека. `fingerprint` — отпечаток запроса (инструмент, описание). */
export type PermissionRef = AgentRef &
  CardPlace & { requestId: string; tool: string; fingerprint?: string };
/** Карточка закрыта: почему — чтобы нажавшему позже сказать причину, а не «уже закрыто». */
export interface ClosedCard {
  why: 'answered' | 'superseded' | 'gone' | 'owner';
  agent: string;
  /** Кто ответил (`answered`). */
  by?: string;
  /** Ссылка на новую карточку (`superseded`). */
  link?: string;
}

/**
 * Оперативное состояние Hub: связи сообщений с агентами и тредами, карточки с вопросами,
 * разрешениями, приёмкой и предложениями задач. Владелец — `volatile.ts`: остальные модули ходят
 * через его функции, а он же сохраняет это (вместе с почтой и карточками агентов) на диск и
 * поднимает после рестарта.
 */
export interface Volatile {
  /** Сообщение вебхука → агент (ответ человека reply'ем уходит ему). */
  messageAgent: TimedMap<AgentRef>;
  /** Тред → агент, за которым он закреплён. */
  threadAgent: TimedMap<AgentRef>;
  /** Сообщение людей, доставленное агенту → тред, где на него отвечать. */
  messageThread: TimedMap<string>;
  /** Карточки приёмки: ключ → агент. */
  reviews: TimedMap<ReviewRef>;
  /** Последняя версия документа: проект/агент/название → id сообщения (старой ставим 🗄). */
  docVersions: TimedMap<string>;
  /** Предложения супер-гранта от лида: ключ → задача на утверждение. */
  goalProposals: TimedMap<GoalProposal>;
  asks: TimedMap<AskRef>;
  permissions: TimedMap<PermissionRef>;
  /** Закрытые карточки (вопросы, разрешения, приёмка, предложения): ключ → почему. */
  closed: TimedMap<ClosedCard>;
  /** Запись на диск: файл, отложенная запись, последнее записанное. */
  saver: {
    file: string;
    timer?: NodeJS.Timeout;
    /** Последний записанный текст: без изменений файл не переписываем. */
    written?: string;
    /** Hub остановлен (или упал в тесте): больше не пишем — файл уже может читать новый Hub. */
    stopped: boolean;
  };
}

/** Канал «лимиты»: панель лимитов подписок (владелец — `limits-panel.ts`). */
interface LimitsState {
  channel?: TextChannel;
  message?: Message;
  key?: string;
  timer?: NodeJS.Timeout;
  /** Последние цифры по людям (от их сервисов запуска). */
  byUser: Map<string, PersonUsage>;
}

/**
 * Голосовой разговор (владелец — `voice-session.ts`). Один бот — одно голосовое подключение на
 * сервер: голос держит тот проект, в чей канал зашли первым.
 */
export interface VoiceState {
  current?: { project: Project; room: VoiceRoom; threadId?: string };
  /** Модель озвучки, которой нет: о чём уже сказали людям в этом разговоре (язык). */
  noticed?: Language;
  ttsSeen?: { at: number; languages: Set<string> | undefined };
}

/** Карточка вопроса сессии, которая ещё не подключилась (владелец — `alerts.ts`). */
export interface HostAlert {
  id: string;
  key: string;
  goneAt?: number;
  done?: boolean;
  timer?: NodeJS.Timeout;
}

/**
 * Общий контекст Hub: состояние и клиент Discord, которые модули получают явно первым аргументом.
 * Каждая часть состояния принадлежит одному модулю (комментарий у поля), остальные работают с ней
 * через его функции; общие для всех — `options`, `client`, `store`, `projects`, `connections`,
 * `guild`, `journal`, `lang`, `t` — читаются напрямую.
 */
export interface HubCtx {
  readonly options: HubOptions;
  readonly client: Client;
  readonly store: Store;
  readonly log: NonNullable<HubOptions['log']>;
  readonly projects: Map<string, Project>;
  readonly connections: Map<WebSocket, Connection>;
  /** Сообщения бота в Discord за минуту: доска, карточки, лимиты, прочее (`hub.ts`). */
  readonly traffic: TrafficMeter;
  /** Переименование каналов под язык: отказ Discord по лимиту — ошибка и повтор по таймеру (`guild-setup.ts`). */
  readonly renamer: ChannelRenamer;
  /** Отделы: закрытия, сверка, worktree (`dept-desk.ts`, `departments.ts`). */
  readonly desk: DeptDesk;
  /** Состояние в памяти (`volatile.ts`). */
  readonly mem: Volatile;
  readonly limits: LimitsState;
  readonly voice: VoiceState;
  /** Карточки вопросов сессий, ключ — проект/имя (`alerts.ts`). */
  readonly hostAlerts: Map<string, HostAlert>;
  /** Запросы подключениям, ждущие ответа, ключ — reqId (`agent-control.ts`). */
  readonly controls: Map<string, { conn: Connection; resolve: (r: ControlResult) => void }>;
  /** Вебхуки каналов, ключ — id канала (`discord-io.ts`). */
  readonly webhooks: Map<string, Webhook>;
  /** Треды отделов, которые открываются прямо сейчас: двое пишут разом — тред один (`discord-io.ts`). */
  readonly deptThreads: Record<string, Promise<string>>;
  /** Сервер Discord, журнал и язык ставит `guild-setup.ts`. */
  guild?: Guild;
  /** Журнал сервера: события всех проектов (только владельцу). */
  journal?: TextChannel;
  /** Язык сервера и его тексты: один на всех, меняет владелец (`/language`). */
  lang: Language;
  t: Messages;
}
