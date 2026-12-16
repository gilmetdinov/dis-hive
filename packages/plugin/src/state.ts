import { randomUUID } from 'node:crypto';
import { Receipts, type Harness, type ServerMessage } from 'hive-server/wire';
import { type Language } from 'hive-server/i18n';

/**
 * Состояние процесса MCP — одним объектом: модули читают и меняют его через `state`, а не держат
 * свои переменные верхнего уровня.
 */
export const state = {
  harness: 'other' as Harness,
  agentName: '',
  channelCapable: false,
  ws: undefined as WebSocket | undefined,
  connected: false,
  welcome: undefined as Extract<ServerMessage, { t: 'welcome' }> | undefined,
  lastError: '',
  /** Язык сервера: Hub сообщает его при подключении и при смене; на нём агент пишет людям. */
  serverLanguage: undefined as Language | undefined,
  backoff: 1000,
  /** Входящие; `live` — уже показано в сессии каналом (в check/wait — одной строкой, без текста). */
  inbox: [] as Array<{ text: string; live: boolean }>,
  waiters: [] as Array<() => void>,
  /** Ответы Hub на запросы с reqId: list, history, threads. */
  pendingReqs: new Map<
    string,
    { resolve: (msg: ServerMessage) => void; reject: (error: Error) => void }
  >(),
  /**
   * Ждут квитанции Hub. Hub с поддержкой `ackId` отвечает с id — квитанцию получает тот, кто
   * спрашивал; старый Hub отвечает без id — тогда по порядку очереди.
   */
  pendingAcks: [] as Array<{
    id: string;
    resolve: (ack: Extract<ServerMessage, { t: 'ack' }>) => void;
    reject: (error: Error) => void;
  }>,
  /** Счётчик для `ackId`. */
  ackSeq: 0,
  /** Метка этого процесса: по ней Hub узнаёт, что вопрос задавала именно эта сессия. */
  session: randomUUID(),
  /** Hub подтверждает квитанции (объявил в `welcome`): шлём `got` на письма, ответы и вердикты. */
  hubReceipts: false,
  /** Что уже получено: повтор после обрыва агенту не показываем. */
  receipts: new Receipts(),
  /**
   * Запросы разрешения, на которые ещё нет вердикта: после переподключения (в том числе к
   * перезапущенному Hub) отправляются снова — Hub узнаёт их по id и новую карточку не плодит.
   */
  pendingPermissions: new Map<string, { payload: Record<string, unknown>; at: number }>(),
  /** Место OpenRig, в котором мы живём (если живём). */
  rigSeat: undefined as string | undefined,
  mode: 'off' as 'studio' | 'member' | 'off',
  /**
   * Codex сам сообщения не получает — только внутри wait_for_messages. Сессию, которую
   * запустил dis-hive (DISHIVE_WAKE, своя плитка tmux), будим строкой в её терминал.
   */
  wakeTimer: undefined as NodeJS.Timeout | undefined,
  /**
   * Лимиты Codex — из журнала сессий Codex на этой машине. Шлёт плагин внутри Codex: на Windows
   * сервиса запуска нет, а показывать ли их, человек решает кнопкой в канале «лимиты».
   */
  usageKey: '',
  listeningSince: 0,
  lastToolAt: 0,
  recentTools: [] as string[],
  tagCheckedAt: 0,
  ownTranscript: undefined as string | undefined,
  statusKey: '',
  statusAt: 0,
};
