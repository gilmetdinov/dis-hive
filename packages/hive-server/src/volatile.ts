/**
 * Состояние в памяти, которое после рестарта теряется: связи сообщений с агентами и тредами, карточки
 * вопросов, разрешений, приёмки и предложений задач. Остальное такое же состояние лежит на записи
 * агента (`AgentEntry`: `queue`, `pending`, `docs`, `review`, `posts`) и меняется функциями
 * доставки и хендлерами — сохранение на диск должно собираться отсюда, в одном месте.
 */
import { BoundedMap, type AgentRef } from './hub-types.js';
import type {
  AskRef,
  GoalProposal,
  HubCtx,
  PermissionRef,
  ReviewRef,
  Volatile,
} from './hub-ctx.js';

/**
 * Пустое состояние в памяти. Здесь же — единственное место, где оно будет сохраняться на диск:
 * очередь писем агентов, вопросы, разрешения, приёмки, предложения задач, документы, ожидающие
 * ответа реплики и связи сообщений с агентами и тредами. Остальные модули ходят к нему только
 * через функции этого файла.
 */
export function createVolatile(): Volatile {
  return {
    messageAgent: new BoundedMap<AgentRef>(),
    threadAgent: new BoundedMap<AgentRef>(),
    messageThread: new BoundedMap<string>(),
    reviews: new BoundedMap<ReviewRef>(),
    docVersions: new BoundedMap<string>(),
    goalProposals: new BoundedMap<GoalProposal>(),
    asks: new BoundedMap<AskRef>(),
    permissions: new BoundedMap<PermissionRef>(),
  };
}

export function rememberMessageAgent(ctx: HubCtx, id: string, ref: AgentRef): void {
  ctx.mem.messageAgent.set(id, ref);
}
export function messageAgentOf(ctx: HubCtx, id: string): AgentRef | undefined {
  return ctx.mem.messageAgent.get(id);
}
export function rememberThreadAgent(ctx: HubCtx, id: string, ref: AgentRef): void {
  ctx.mem.threadAgent.set(id, ref);
}
export function threadAgentOf(ctx: HubCtx, id: string): AgentRef | undefined {
  return ctx.mem.threadAgent.get(id);
}
export function isThreadAgent(ctx: HubCtx, id: string): boolean {
  return ctx.mem.threadAgent.has(id);
}
export function rememberMessageThread(ctx: HubCtx, messageId: string, threadId: string): void {
  ctx.mem.messageThread.set(messageId, threadId);
}
export function messageThreadOf(ctx: HubCtx, messageId: string): string | undefined {
  return ctx.mem.messageThread.get(messageId);
}
export function rememberReview(ctx: HubCtx, key: string, review: ReviewRef): void {
  ctx.mem.reviews.set(key, review);
}
export function reviewOf(ctx: HubCtx, key: string): ReviewRef | undefined {
  return ctx.mem.reviews.get(key);
}
export function forgetReview(ctx: HubCtx, key: string): void {
  ctx.mem.reviews.delete(key);
}
export function rememberDocVersion(ctx: HubCtx, versionKey: string, messageId: string): void {
  ctx.mem.docVersions.set(versionKey, messageId);
}
export function docVersionOf(ctx: HubCtx, versionKey: string): string | undefined {
  return ctx.mem.docVersions.get(versionKey);
}
export function rememberProposal(ctx: HubCtx, key: string, proposal: GoalProposal): void {
  ctx.mem.goalProposals.set(key, proposal);
}
export function proposalOf(ctx: HubCtx, key: string): GoalProposal | undefined {
  return ctx.mem.goalProposals.get(key);
}
export function forgetProposal(ctx: HubCtx, key: string): void {
  ctx.mem.goalProposals.delete(key);
}
export function rememberAsk(ctx: HubCtx, key: string, ask: AskRef): void {
  ctx.mem.asks.set(key, ask);
}
export function askOf(ctx: HubCtx, key: string): AskRef | undefined {
  return ctx.mem.asks.get(key);
}
export function forgetAsk(ctx: HubCtx, key: string): void {
  ctx.mem.asks.delete(key);
}
export function rememberPermission(ctx: HubCtx, key: string, request: PermissionRef): void {
  ctx.mem.permissions.set(key, request);
}
export function permissionOf(ctx: HubCtx, key: string): PermissionRef | undefined {
  return ctx.mem.permissions.get(key);
}
export function forgetPermission(ctx: HubCtx, key: string): void {
  ctx.mem.permissions.delete(key);
}
