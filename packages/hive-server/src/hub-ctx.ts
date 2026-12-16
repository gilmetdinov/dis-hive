/** Общий контекст Hub (`HubCtx`) и формы состояния, которыми владеют отдельные модули. */
import type { Client, Guild, Message, TextChannel, Webhook } from 'discord.js';
import type { WebSocket } from 'ws';
import type { DeptDesk } from './dept-desk.js';
import type {
  AgentRef,
  BoundedMap,
  Connection,
  ControlResult,
  HubOptions,
  Project,
} from './hub-types.js';
import type { Language, Messages } from './i18n/index.js';
import type { PersonUsage } from './limits.js';
import type { ChannelRenamer } from './rename.js';
import type { Store } from './store.js';
import type { TrafficMeter } from './traffic.js';
import type { VoiceRoom } from './voice.js';

/** Карточка приёмки: чья сдача и какие документы к ней относятся. */
export type ReviewRef = AgentRef & { docs?: string[] };
/** Предложение супер-гранта от лида. */
export type GoalProposal = AgentRef & { title: string; summary: string; budgetPct: number };
/** Вопрос агента человеку с вариантами-кнопками. */
export type AskRef = AgentRef & { options: string[]; askId: string };
/** Запрос разрешения у человека. */
export type PermissionRef = AgentRef & { requestId: string; tool: string };

/**
 * Состояние, которое живёт только в памяти и после рестарта теряется: связи сообщений с агентами и
 * тредами, карточки с вопросами, разрешениями, приёмкой и предложениями задач. Владелец —
 * `volatile.ts`: остальные модули ходят через его функции, поэтому сохранение на диск делается
 * в одном месте.
 */
export interface Volatile {
  /** Сообщение вебхука → агент (ответ человека reply'ем уходит ему). */
  messageAgent: BoundedMap<AgentRef>;
  /** Тред → агент, за которым он закреплён. */
  threadAgent: BoundedMap<AgentRef>;
  /** Сообщение людей, доставленное агенту → тред, где на него отвечать. */
  messageThread: BoundedMap<string>;
  /** Карточки приёмки: ключ → агент. */
  reviews: BoundedMap<ReviewRef>;
  /** Последняя версия документа: проект/агент/название → id сообщения (старой ставим 🗄). */
  docVersions: BoundedMap<string>;
  /** Предложения супер-гранта от лида: ключ → задача на утверждение. */
  goalProposals: BoundedMap<GoalProposal>;
  asks: BoundedMap<AskRef>;
  permissions: BoundedMap<PermissionRef>;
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
interface HostAlert {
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
