import { z } from 'zod';
import { capabilitiesSchema, type Capabilities } from './capabilities.js';
import type { Ack, DeliverMessage, DeliveryMode } from './delivery.js';
import type { StopReport, StopRequest } from './stop.js';
import type { UiEvent } from './ui-event.js';

/** Харнесы, сессии которых умеет подключать Bridge (spec 6.2, 6.10). */
export const sessionKindSchema = z.enum(['claude', 'codex', 'openrig']);

export type SessionKind = z.infer<typeof sessionKindSchema>;

/** Открыта ли сессия в приложении: от этого зависит `live`/`resume`/`queue`. */
export const sessionStateSchema = z.enum(['live', 'closed']);

/**
 * Подключённая сессия (spec 6.2, 6.4). Хранятся только метаданные:
 * содержимое сессии остаётся на устройстве и в Hub не уходит.
 */
export const sessionInfoSchema = z.object({
  id: z.string().min(1),
  kind: sessionKindSchema,
  /** Проект Discord, к которому привязана сессия. */
  projectId: z.string().min(1),
  /** Рабочий каталог сессии на устройстве владельца. */
  cwd: z.string().min(1),
  title: z.string().min(1),
  state: sessionStateSchema,
  /** Роль/департамент проекта (Lead, Backend, …) — назначает владелец. */
  role: z.string().min(1).optional(),
  capabilities: capabilitiesSchema,
});

export type SessionInfo = z.infer<typeof sessionInfoSchema>;

/** Отписка от потока событий коннектора. */
export type Unsubscribe = () => void;

/**
 * Событие коннектора всегда привязано к сессии: один коннектор ведёт несколько
 * сессий, а формат 8.3 этого поля не содержит. Добавлено в F7 по контракту
 * `event{sessionId, ui.event}` (spec 6.2).
 */
export interface SessionEvent {
  sessionId: string;
  event: UiEvent;
}

/**
 * Минимальные данные о расходе на одно окно провайдера (spec 10.1).
 * Интерфейс не пересчитывает лимиты из локальной телеметрии: только то,
 * что сообщил источник.
 */
export interface UsageWindow {
  id: string;
  usedPercent: number;
  resetsAt: string;
  durationMins?: number;
}

export interface UsageInfo {
  /** Например `claude_statusline_snapshot`, `codex_app_server`, `openrig_provider`. */
  source: string;
  capturedAt: string;
  windows?: UsageWindow[];
  stale?: boolean;
}

/**
 * Коннектор сессий внутри Bridge (spec 6.2). Методы синхронные, как в спеке;
 * асинхронная упаковка (CLI, app-server, транскрипты) — дело реализации Bridge,
 * а не контракта. `capabilities()` обязан быть честным: `none` — тоже ответ.
 */
export interface SessionConnector {
  readonly kind: SessionKind;
  capabilities(): Capabilities;
  discover(): SessionInfo[];
  attach(sessionId: string): Ack;
  deliver(sessionId: string, message: DeliverMessage, mode: DeliveryMode): Ack;
  events(handler: (event: SessionEvent) => void): Unsubscribe;
  answer?(questionRef: string, answer: string, author: string): Ack;
  approve?(requestRef: string, decision: 'approve' | 'deny', author: string): Ack;
  /**
   * Останавливает только сессии в `request` (spec 9.2): `project` — сессии этого
   * проекта, `session` — одну сессию, `global` — все. Чужое не трогает.
   */
  stop?(request: StopRequest): StopReport;
  usage?(): UsageInfo;
}
