/** Типы и мелочи, общие для всех частей Hub: проект, агент, подключение, ограниченная карта и «на связи ли агент». */
import type { Client, ClientOptions, Message, TextChannel, VoiceBasedChannel } from 'discord.js';
import type { WebSocket } from 'ws';
import type { OnlineAgent, PendingAnswer } from './routing.js';
import type { Invite } from './store.js';
import type { Outbox } from './delivery.js';
import type { AgentStatus, CloseReport, HostInfo, ManagedSessionInfo } from './wire.js';
import type { OfficeRig } from './office.js';

export interface HubOptions {
  token: string;
  guildId: string;
  /** Проекты, которые обслуживает этот Hub (у каждого — категория с каналами чат/офис/решения/голос). */
  projects: string[];
  port: number;
  stateFile: string;
  /** Адрес, который выдаётся в приглашениях (wss://… туннеля). */
  publicUrl?: () => string | undefined;
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Голос: локальные whisper-server и tts-server. Без них бот в голосовой канал не заходит. */
  voice?: { sttUrl: string; ttsUrl: string; silenceMs?: number };
  /** Подмена клиента Discord (тесты): по умолчанию настоящий `Client`. */
  clientFactory?: (options: ClientOptions) => Client;
}

export type ChannelKind = 'work' | 'decisions' | 'docs';

export const KINDS: ChannelKind[] = ['work', 'decisions', 'docs'];

export interface Project {
  id: string;
  channels: Partial<Record<ChannelKind, TextChannel>>;
  agents: Map<string, AgentEntry>;
  voiceChannel?: VoiceBasedChannel;
  office?: TextChannel;
  officeMessage?: Message;
  officeKey?: string;
  officeTimer?: NodeJS.Timeout;
  /** Когда взведён таймер доски. */
  officeDueAt?: number;
  /** Когда доску в последний раз правили в Discord (темп обычных изменений). */
  officeEditedAt?: number;
  /** Среди запросов к взведённому таймеру были срочные. */
  officeUrgent?: boolean;
  /** Таймер сработал, пока доска рисовалась: повторить после неё (срочно или обычным темпом). */
  officeAgain?: 'calm' | 'urgent';
  /** Доска обновляется прямо сейчас: второе обновление подождёт, иначе выйдет две доски. */
  officeBusy?: boolean;
  /** Риги проекта: подключение адаптера → имя и состояние. */
  rigs?: Map<Connection, OfficeRig>;
  /** Сервисы запуска на компьютерах людей: что умеют и какие сессии держат. */
  hosts?: Map<Connection, HostState>;
}

/** Итог команды подключению: `text` — на языке сервера, `note` — пометка над экраном агента. */
export interface ControlResult {
  ok: boolean;
  text: string;
  note?: string;
  /** Итог закрытия отдела (сервис запуска). */
  closed?: CloseReport;
}

export interface HostState {
  info: HostInfo;
  /** Когда подключился (мс): сразу после подключения сверка отделов его картине не верит. */
  since: number;
  /** Сколько долларов весит 1% недельного лимита Claude владельца. */
  usdPerPct?: number;
  sessions: ManagedSessionInfo[];
}

export interface Connection {
  ws: WebSocket;
  invite: Invite;
  project: Project;
  agents: Set<string>;
  alive: boolean;
  /** Ник владельца в Discord (подпись агентов, «владелец …»). */
  ownerName: string;
  /** Клиент подтверждает доставку (`got`): письма держим у себя, пока не подтвердит. */
  receipts: boolean;
}

export interface AgentEntry extends OnlineAgent {
  project: string;
  conn?: Connection;
  /** Подключения-«руки» (attach): инструменты от имени агента без доставки. */
  hands?: Set<Connection>;
  /**
   * Почта агенту: письма, ответы на вопросы и вердикты, которые ещё не дошли (агент не на связи)
   * или не подтверждены клиентом с квитанциями. Переживает рестарт Hub (`volatile.ts`).
   */
  outbox: Outbox;
  status?: AgentStatus;
  statusAt?: number;
  /** Сообщение тревоги в decisions (ждёт/упал) — снимаем кнопки, когда прошло. */
  alert?: {
    id: string;
    kind: 'waiting' | 'error';
    key: string;
    goneAt?: number;
    /** Человек ответил кнопкой: сообщение уже обновлено. */
    done?: boolean;
  };
  /** Таймер закрытия карточки: вопрос пропал, ждём, не мигание ли это. */
  alertTimer?: NodeJS.Timeout;
  /** Тревоги агента идут по очереди: два статуса подряд не должны выпустить две карточки. */
  alertChain?: Promise<void>;
  /** Сессию закрыли насовсем (её больше нет у сервиса запуска): отключится — убрать. */
  retired?: boolean;
  /** Время последних сообщений в чат (лимит частоты). */
  posts?: number[];
  /** Сдал работу на приёмку: ключ карточки. */
  review?: string;
  /** Последняя реплика человека этому агенту: сюда уходит ответ без reply_to. */
  pending?: PendingAnswer;
  /** Документы, опубликованные после последней сдачи (id сообщений в «документах»). */
  docs?: string[];
}

/** Ссылка на агента из Discord-объекта (сообщение вебхука, тред, вопрос). */
export interface AgentRef {
  project: string;
  agent: string;
  /**
   * Чей это был агент (Discord id владельца). Имя могло освободиться и достаться агенту другого
   * человека — тогда ссылка ему не принадлежит. Нет у ссылок, созданных до появления поля.
   */
  owner?: string;
}

/**
 * Агент на связи: подключение есть и само подключение не говорит, что он выключен. Адаптер
 * OpenRig подключён, даже когда риг выключен, — его места тогда приходят со статусом offline.
 */
export function live(agent: { conn?: unknown; status?: { state: string } }): boolean {
  return agent.conn !== undefined && agent.status?.state !== 'offline';
}
