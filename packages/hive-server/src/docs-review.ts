/** Agent documents in "docs" and human review of the work (Accept / Rework). */
import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
  type ButtonInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { Messages } from './i18n/index.js';
import type { ClientMessage } from './wire.js';
import { audit, postAs, webhook } from './discord-io.js';
import {
  agentChanged,
  docVersionOf,
  forgetReview,
  rememberClosed,
  rememberDocVersion,
  rememberReview,
  rememberThreadAgent,
  reviewOf,
} from './volatile.js';
import { scheduleOffice } from './office-board.js';
import { checkRef } from './roster.js';
import { closeForGone, explainClosed } from './card-closing.js';
import { deliver } from './delivery.js';
import type { AgentEntry, Project } from './hub-types.js';
import type { HubCtx, ReviewRef } from './hub-ctx.js';

export async function publishDoc(
  ctx: HubCtx,
  project: Project,
  agent: AgentEntry,
  msg: Extract<ClientMessage, { t: 'doc' }>,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const docs = project.channels.docs;
  if (!docs)
    return {
      ok: false,
      error: `there is no "${ctx.t.channels.docs}" channel: the server owner should run /setup project:${project.id}`,
    };
  const files = [...(msg.files ?? [])];
  if (msg.markdown.trim()) {
    const slug =
      msg.title
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 60) || 'doc';
    files.unshift({
      name: `${slug}.md`,
      data: Buffer.from(msg.markdown, 'utf8').toString('base64'),
    });
  }
  const sent = await postAs(
    ctx,
    agent,
    `${docHeader(msg.title, 'fresh', ctx.t)}\n${msg.summary}`,
    { channel: docs },
    files.slice(0, 10),
  );
  if (!sent) return { ok: false, error: 'the document was not published' };
  const thread = await docs.threads
    .create({ name: ctx.t.docs.threadName(msg.title).slice(0, 90), startMessage: sent.id })
    .catch(() => undefined);
  if (thread)
    rememberThreadAgent(ctx, thread.id, {
      project: project.id,
      agent: agent.name,
      owner: agent.ownerId,
    });
  // A new version of the same document: mark the old one "outdated".
  const versionKey = `${project.id}/${agent.name}/${msg.title.toLowerCase()}`;
  const previous = docVersionOf(ctx, versionKey);
  rememberDocVersion(ctx, versionKey, sent.id);
  if (previous) void setDocStatus(ctx, project, previous, 'old');
  agent.docs = [...(agent.docs ?? []).filter((id) => id !== previous), sent.id].slice(-10);
  agentChanged(ctx);
  const work = project.channels.work;
  if (work) await postAs(ctx, agent, ctx.t.docs.chatLine(msg.title, sent.url), { channel: work });
  ctx.log('doc', { project: project.id, agent: agent.name, files: files.length });
  return { ok: true, text: sent.url };
}

/** Status emoji in the document heading and in its thread name. */
async function setDocStatus(
  ctx: HubCtx,
  project: Project,
  id: string,
  status: DocStatus,
): Promise<void> {
  const docs = project.channels.docs;
  if (!docs) return;
  try {
    const message = await docs.messages.fetch(id);
    const [first = '', ...rest] = message.content.split('\n');
    const title = /\*\*(.+?)\*\*/.exec(first)?.[1];
    if (!title) return;
    const hook = await webhook(ctx, docs);
    await hook.editMessage(id, {
      content: [docHeader(title, status, ctx.t), ...rest].join('\n'),
    });
    const thread = message.thread ?? (await docs.threads.fetch(id).catch(() => null));
    if (thread) {
      const name = `${DOC_ICON[status]} ${title}`.slice(0, 90);
      if (thread.name !== name) await thread.setName(name).catch(() => undefined);
    }
  } catch (error) {
    ctx.log('doc_status_error', { project: project.id, id, error: String(error) });
  }
}

export async function requestReview(
  ctx: HubCtx,
  project: Project,
  agent: AgentEntry,
  msg: Extract<ClientMessage, { t: 'review' }>,
): Promise<void> {
  const channel = project.channels.decisions ?? project.channels.work;
  if (!channel) throw new Error(ctx.t.common.noProjectChannel);
  const key = randomUUID().slice(0, 8);
  // Documents of this submission: "docs" links in the request + those published since the last one.
  const docsId = project.channels.docs?.id;
  const linked = msg.links.flatMap((link) => {
    const m = /channels\/\d+\/(\d+)\/(\d+)/.exec(link);
    return m && m[1] === docsId && m[2] ? [m[2]] : [];
  });
  const docs = [...new Set([...linked, ...(agent.docs ?? [])])].slice(0, 10);
  delete agent.docs;
  agent.review = key;
  rememberReview(ctx, key, { project: project.id, agent: agent.name, owner: agent.ownerId, docs });
  for (const id of docs) void setDocStatus(ctx, project, id, 'review');
  const links = msg.links.length > 0 ? `\n${msg.links.map((l) => `• ${l}`).join('\n')}` : '';
  await channel.send({
    content: ctx.t.review.card(agent.name, agent.ownerId, `${msg.summary}${links}`).slice(0, 1990),
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`rev:${key}:ok`)
          .setLabel(ctx.t.review.accept)
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`rev:${key}:redo`)
          .setLabel(ctx.t.review.redo)
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`rev:${key}:no`)
          .setLabel(ctx.t.review.reject)
          .setStyle(ButtonStyle.Danger),
      ),
    ],
    files: (msg.files ?? []).map((f) => ({
      attachment: Buffer.from(f.data, 'base64'),
      name: f.name.replace(/[^\p{L}\p{N}._ -]/gu, '_'),
    })),
    allowedMentions: { users: [agent.ownerId] },
  });
  void audit(ctx, ctx.t.review.audit.submitted(agent.name, project.id));
  scheduleOffice(ctx, project);
}

/** Review decision: a message to the agent, the outcome on the card. */
function resolveReview(
  ctx: HubCtx,
  key: string,
  ref: ReviewRef,
  agent: AgentEntry,
  verdict: 'ok' | 'redo' | 'no',
  by: { id: string; name: string },
  comment: string,
): string {
  if (agent.review === key) delete agent.review;
  forgetReview(ctx, key);
  rememberClosed(ctx, key, { why: 'answered', agent: agent.name, by: by.name });
  const note = comment ? ` ${comment}` : '';
  const text = {
    ok: `✅ Review: the owner accepted the work.${note}`,
    redo: `🔁 Review: rework needed. The owner's notes:${note}\nFix it, show the result (screenshots/document) and submit again with request_review.`,
    no: `❌ Review: the owner rejected the work.${note}\nDo not continue in this direction without the owner's new word.`,
  }[verdict];
  deliver(agent, {
    id: `review-${key}`,
    kind: 'human',
    author: by.name,
    authorId: by.id,
    text,
    channel: `${ref.project} · decisions`,
  });
  const project = ctx.projects.get(ref.project);
  if (project) {
    scheduleOffice(ctx, project, 0);
    for (const id of ref.docs ?? []) void setDocStatus(ctx, project, id, verdict);
  }
  void audit(ctx, ctx.t.review.audit.decided(agent.name, verdict, by.name));
  return ctx.t.review.result(ctx.t.review.verdict[verdict], by.name, note);
}

/** Review card and its agent; if missing, the presser is told why and we return `undefined`. */
async function openReview(
  ctx: HubCtx,
  interaction: ButtonInteraction | ModalSubmitInteraction,
  key: string,
): Promise<{ ref: ReviewRef; agent: AgentEntry } | undefined> {
  const ref = reviewOf(ctx, key);
  if (!ref) {
    await explainClosed(ctx, interaction, key);
    return undefined;
  }
  const check = checkRef(ctx, ref);
  if ('why' in check) {
    if (ref.owner && interaction.user.id !== ref.owner) {
      await interaction.reply({
        content: ctx.t.common.reviewOwner(`<@${ref.owner}>`),
        flags: MessageFlags.Ephemeral,
      });
      return undefined;
    }
    forgetReview(ctx, key);
    await closeForGone(ctx, interaction, key, ref.agent, check.why);
    return undefined;
  }
  if (interaction.user.id !== check.agent.ownerId) {
    await interaction.reply({
      content: ctx.t.common.reviewOwner(check.agent.ownerName),
      flags: MessageFlags.Ephemeral,
    });
    return undefined;
  }
  return { ref, agent: check.agent };
}

export async function onReviewButton(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  key: string,
  verdict: string,
) {
  const open = await openReview(ctx, interaction, key);
  if (!open) return;
  if (verdict === 'ok') {
    const result = resolveReview(
      ctx,
      key,
      open.ref,
      open.agent,
      'ok',
      { id: interaction.user.id, name: interaction.user.username },
      '',
    );
    await interaction.update({
      content: `${interaction.message.content}\n\n${result}`.slice(0, 1990),
      components: [],
    });
    return;
  }
  await interaction.showModal(
    new ModalBuilder()
      .setCustomId(`revform:${key}:${verdict === 'redo' ? 'redo' : 'no'}`)
      .setTitle(verdict === 'redo' ? ctx.t.review.modalRedo : ctx.t.review.modalNo)
      .addLabelComponents(
        new LabelBuilder().setLabel(ctx.t.review.modalLabel).setTextInputComponent(
          new TextInputBuilder()
            .setCustomId('comment')
            .setStyle(TextInputStyle.Paragraph)
            .setMaxLength(1500)
            .setRequired(verdict === 'redo'),
        ),
      ),
  );
}

export async function onReviewForm(
  ctx: HubCtx,
  interaction: ModalSubmitInteraction,
  key: string,
  verdict: 'redo' | 'no',
): Promise<void> {
  const open = await openReview(ctx, interaction, key);
  if (!open) return;
  const result = resolveReview(
    ctx,
    key,
    open.ref,
    open.agent,
    verdict,
    { id: interaction.user.id, name: interaction.user.username },
    interaction.fields.getTextInputValue('comment').trim(),
  );
  if (interaction.isFromMessage())
    await interaction.update({
      content: `${interaction.message.content}\n\n${result}`.slice(0, 1990),
      components: [],
    });
  else await interaction.reply({ content: result, flags: MessageFlags.Ephemeral });
}

/** Document status: emoji in the heading and thread name; label in the server language. */
type DocStatus = 'fresh' | 'review' | 'redo' | 'ok' | 'no' | 'old';

const DOC_ICON: Record<DocStatus, string> = {
  fresh: '📄',
  review: '⏳',
  redo: '🔁',
  ok: '✅',
  no: '❌',
  old: '🗄',
};

const docHeader = (title: string, status: DocStatus, m: Messages): string => {
  const label = m.docs.status[status];
  return `${DOC_ICON[status]} **${title}**${label ? ` · ${label}` : ''}`;
};
