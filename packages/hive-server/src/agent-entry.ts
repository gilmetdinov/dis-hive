/** Agent record on entry (new or continued) and its mail delivery acknowledgements. */
import type { AgentDecl, ClientMessage } from './wire.js';
import { owns } from './roster.js';
import { closeSessionCards } from './questions.js';
import { agentChanged, newOutbox } from './volatile.js';
import type { AgentEntry, Connection } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

/**
 * An agent joined. A reconnect (including after a Hub restart, when the record is loaded from disk)
 * is the same agent: mail, reply, review, chat limit and "waiting for a reply" card are not reset,
 * or a second card would appear next to the old one. If another session process connected (a
 * different `session` mark), the old one's questions and permissions have no asker: close cards.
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
    // The card closing timer holds the previous record: the next status will decide anew.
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

/** The client acknowledged receipt: remove from the mailbox (and write to disk at once). */
export function onGot(conn: Connection, msg: Extract<ClientMessage, { t: 'got' }>): void {
  owns(conn, msg.agent).outbox.take(msg.ids);
}
