/** Запись агента при входе (новая или продолжение прежней) и квитанции о доставке его почты. */
import type { AgentDecl, ClientMessage } from './wire.js';
import { owns } from './roster.js';
import { closeSessionCards } from './questions.js';
import { agentChanged, newOutbox } from './volatile.js';
import type { AgentEntry, Connection } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

/**
 * Агент вошёл. Переподключение (в том числе после рестарта Hub, когда запись поднята с диска) —
 * тот же агент: почта, ответ, приёмка, лимит чата и карточка «ждёт ответа» не сбрасываются, иначе
 * рядом со старой карточкой появилась бы вторая. Подключился другой процесс сессии (другая метка
 * `session`) — вопросы и разрешения прежнего уже некому отвечать: их карточки закрываются.
 */
export function enterAgent(
  ctx: HubCtx,
  conn: Connection,
  decl: AgentDecl,
  existing: AgentEntry | undefined,
): AgentEntry {
  const project = conn.project;
  const ownerId = conn.invite.userId;
  if (existing) {
    // Таймер закрытия карточки держит прежнюю запись: следующий статус решит заново.
    clearTimeout(existing.alertTimer);
    if (existing.session && existing.session !== decl.session)
      closeSessionCards(ctx, project, decl.name, ownerId, decl.session);
  }
  const entry: AgentEntry = {
    ...decl,
    project: project.id,
    ownerId,
    ownerName: conn.ownerName,
    conn,
    outbox: existing?.outbox ?? newOutbox(ctx, project.id, decl.name),
    ...(existing?.pending ? { pending: existing.pending } : {}),
    ...(existing?.posts ? { posts: existing.posts } : {}),
    ...(existing?.review ? { review: existing.review } : {}),
    ...(existing?.docs ? { docs: existing.docs } : {}),
    ...(existing?.alert ? { alert: existing.alert } : {}),
  };
  agentChanged(ctx);
  return entry;
}

/** Клиент подтвердил получение: убрать из ящика (на диск — сразу). */
export function onGot(conn: Connection, msg: Extract<ClientMessage, { t: 'got' }>): void {
  owns(conn, msg.agent).outbox.take(msg.ids);
}
