import { type Harness, type ServerMessage } from 'hive-server/wire';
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
  inbox: [] as string[],
  waiters: [] as Array<() => void>,
  /** Ответы Hub на запросы с reqId: list, history, threads. */
  pendingReqs: new Map<string, (msg: ServerMessage) => void>(),
  pendingAcks: [] as Array<(ack: Extract<ServerMessage, { t: 'ack' }>) => void>,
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
