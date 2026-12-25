/** Voice conversation: joining the channel, speech transcription, agents' spoken answers. */
import type { VoiceState } from 'discord.js';
import { LANGUAGE_NAME_FOR_AGENTS } from './i18n/index.js';
import { canTask, route, spokenAgent, isMeeting } from './routing.js';
import {
  ANNOUNCER,
  TTS_MODEL_FILE,
  VoiceRoom,
  speakerFor,
  ttsLanguages,
  voiceVocabulary,
} from './voice.js';
import { isOperator } from './access.js';
import { MEETING_HINT, meetingRoute, teams } from './roster.js';
import { rememberMessageThread } from './volatile.js';
import { deliver } from './delivery.js';
import { type AgentEntry, type Project, live } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';
import { background } from './process-guard.js';

export async function onVoiceState(
  ctx: HubCtx,
  before: VoiceState,
  after: VoiceState,
): Promise<void> {
  if (!ctx.options.voice || after.member?.user.bot) return;
  const current = ctx.voice.current;
  if (current) {
    const humans = current.room.channel.members.filter((m) => !m.user.bot).size;
    if (humans === 0) {
      current.room.leave();
      delete ctx.voice.current;
      const thread = current.threadId
        ? await ctx.client.channels.fetch(current.threadId).catch(() => null)
        : null;
      if (thread?.isThread()) await thread.send(ctx.t.voice.ended).catch(() => undefined);
    }
    return;
  }
  if (!after.channelId || after.channelId === before.channelId) return;
  const project = [...ctx.projects.values()].find((p) => p.voiceChannel?.id === after.channelId);
  if (!project?.voiceChannel) return;
  if (!(await isOperator(ctx, after.member ?? null, project.id))) return;
  const room = new VoiceRoom(project.voiceChannel, {
    ...ctx.options.voice,
    log: ctx.log,
    language: () => ctx.lang,
    vocabulary: () => voiceVocabulary(project.id, [...project.agents.keys()], ctx.t),
    onUtterance: (userId, text) =>
      void onUtterance(ctx, userId, text).catch((error) =>
        ctx.log('voice_route_error', { error: String(error) }),
      ),
    // Voice by speaker: listen only to those who have own (or open) agents in the project.
    listens: (userId) => [...project.agents.values()].some((a) => canTask(a, userId)),
  });
  ctx.voice.current = { project, room };
  try {
    await room.join();
  } catch (error) {
    ctx.log('voice_join_error', { error: String(error) });
    delete ctx.voice.current;
    return;
  }
  const work = project.channels.work;
  if (work) {
    const lead = ctx.store.lead(project.id);
    const head = await work.send({
      content: ctx.t.voice.started(project.voiceChannel.id, lead),
      allowedMentions: { parse: [] },
    });
    const thread = await head.startThread({
      name: ctx.t.voice.threadName(new Date().toISOString().slice(11, 16)),
    });
    ctx.voice.current.threadId = thread.id;
  }
  delete ctx.voice.noticed;
  const lead = ctx.store.lead(project.id);
  const greeting = ctx.t.voice.greeting;
  await voiceSay(
    ctx,
    !lead
      ? greeting.noLead
      : (() => {
          const agent = project.agents.get(lead);
          return agent && live(agent) ? greeting.ready(lead) : greeting.away(lead);
        })(),
  );
}

/** Thread of the ongoing voice conversation (of project `projectId`, if given). */
export function voiceThreadOf(ctx: HubCtx, projectId?: string): string | undefined {
  const voice = ctx.voice.current;
  return voice && (projectId === undefined || voice.project.id === projectId)
    ? voice.threadId
    : undefined;
}

/** Language changed: if a conversation is on, warn that the new language has no speech. */
export function recheckVoice(ctx: HubCtx): void {
  if (ctx.voice.current)
    background(
      ctx.log,
      'voice_error',
      warnNoVoice(ctx, ctx.voice.current.project, ctx.voice.current.threadId),
    );
}

/** An agent's answer in the voice conversation thread: speak it aloud. */
export function echoToVoice(
  ctx: HubCtx,
  agent: AgentEntry,
  threadId: string | undefined,
  text: string,
): void {
  const voice = ctx.voice.current;
  if (voice && threadId && threadId === voice.threadId && voice.project.id === agent.project)
    if (text.trim()) background(ctx.log, 'voice_error', voiceSay(ctx, text, agent.name));
}

/** Whether speech exists in the server language: the synthesiser needs a model for it. */
async function voiceSpeaks(ctx: HubCtx): Promise<boolean> {
  const url = ctx.options.voice?.ttsUrl;
  if (!url) return true;
  const now = Date.now();
  if (!ctx.voice.ttsSeen || now - ctx.voice.ttsSeen.at > 30_000)
    ctx.voice.ttsSeen = { at: now, languages: await ttsLanguages(url) };
  // Synthesiser not responding: try (errors go to the log) rather than declare speech unavailable.
  return ctx.voice.ttsSeen.languages === undefined || ctx.voice.ttsSeen.languages.has(ctx.lang);
}

/** No speech in this language: say so once per language in the conversation thread. */
async function warnNoVoice(ctx: HubCtx, project: Project, threadId?: string): Promise<void> {
  if (await voiceSpeaks(ctx)) {
    delete ctx.voice.noticed;
    return;
  }
  if (ctx.voice.noticed === ctx.lang) return;
  ctx.voice.noticed = ctx.lang;
  ctx.log('voice_no_model', { project: project.id, language: ctx.lang });
  const thread = threadId ? await ctx.client.channels.fetch(threadId).catch(() => null) : null;
  if (thread?.isThread())
    await thread
      .send({ content: ctx.t.voice.noModel(TTS_MODEL_FILE[ctx.lang]) })
      .catch(() => undefined);
}

/**
 * Say aloud in the conversation. No model for the server language: don't read with another
 * language's model; say it as text in the thread (and explain once why).
 */
async function voiceSay(ctx: HubCtx, text: string, agent?: string): Promise<void> {
  const voice = ctx.voice.current;
  if (!voice) return;
  if (!(await voiceSpeaks(ctx))) {
    await warnNoVoice(ctx, voice.project, voice.threadId);
    const thread = voice.threadId
      ? await ctx.client.channels.fetch(voice.threadId).catch(() => null)
      : null;
    if (thread?.isThread() && !agent)
      await thread.send({ content: `-# 🎙 ${text}` }).catch(() => undefined);
    return;
  }
  voice.room.say(text, agent ? speakerFor(agent, ctx.lang) : ANNOUNCER[ctx.lang], ctx.lang);
}

async function onUtterance(ctx: HubCtx, userId: string, text: string): Promise<void> {
  const voice = ctx.voice.current;
  if (!voice || !ctx.guild) return;
  const { project, threadId } = voice;
  const member = await ctx.guild.members.fetch(userId).catch(() => null);
  const name = member?.displayName ?? ctx.t.voice.someone;
  const lead = ctx.store.lead(project.id);
  // Voice by speaker: whoever has no own agents in the project isn't heard (background, guests).
  const mine = [...project.agents.values()].filter((a) => canTask(a, userId));
  if (mine.length === 0) {
    ctx.log('voice_ignored', { project: project.id, userId, chars: text.length });
    return;
  }
  // Named an agent (in Cyrillic, as Whisper hears it): to it; otherwise to their default agent:
  // the lead if it's theirs, else their only connected agent.
  const leadAgent = lead ? project.agents.get(lead) : undefined;
  const spoken = spokenAgent(text, [...project.agents.keys()], lead);
  const online = mine.filter((a) => live(a));
  const fallback =
    leadAgent && canTask(leadAgent, userId)
      ? leadAgent.name
      : online.length === 1
        ? online[0]?.name
        : undefined;
  const defaultAgent = spoken ?? fallback;
  const meeting = isMeeting(text);
  const result = meeting
    ? meetingRoute(project, userId)
    : route(
        {
          text: text.toLowerCase(),
          authorId: userId,
          authorIsOperator: await isOperator(ctx, member, project.id),
          mentionedRoles: [],
          botMentioned: false,
          ...(defaultAgent ? { defaultAgent } : {}),
        },
        [...project.agents.values()],
        project.id,
        teams(ctx, project),
      );
  ctx.log('voice_route', {
    project: project.id,
    targets: result.targets,
    chars: text.length,
    ...(result.denied.length > 0 ? { denied: result.denied.map((d) => d.agent) } : {}),
  });
  const thread = threadId ? await ctx.client.channels.fetch(threadId).catch(() => null) : null;
  // Addressed to nobody or to someone else's: the bot stays silent (people also talk among
  // themselves), but keeps notable speech as a grey line in the transcript; short remarks, noise:
  // no.
  if (result.targets.length === 0) {
    if (text.length >= 80 && thread?.isThread())
      await thread.send({
        content: ctx.t.voice.unrouted(name, text).slice(0, 1990),
        allowedMentions: { parse: [] },
      });
    return;
  }
  if (thread?.isThread())
    await thread.send({
      content: ctx.t.voice.heard(name, text),
      allowedMentions: { parse: [] },
    });
  const offline: string[] = [];
  for (const target of result.targets) {
    const agent = project.agents.get(target);
    if (!agent) continue;
    const voiceId = `voice-${Date.now().toString(36)}`;
    if (threadId) {
      rememberMessageThread(ctx, voiceId, threadId);
      agent.pending = { threadId, at: Date.now(), voice: true };
    }
    const delivered = deliver(agent, {
      id: voiceId,
      kind: 'human',
      author: name,
      authorId: userId,
      text: `${text}\n\n${meeting ? `${MEETING_HINT} ` : ''}(This was said by voice in the voice channel. Answer through discord_post without channel — the answer is read aloud: short and conversational, 1-3 sentences, no markdown or lists. Put anything long in a separate message in work. Speak in ${LANGUAGE_NAME_FOR_AGENTS[ctx.lang]}.)`,
      channel: `${project.id}-voice`,
      ...(threadId ? { threadId } : {}),
    });
    if (!delivered) offline.push(target);
  }
  if (offline.length > 0) await voiceSay(ctx, ctx.t.voice.offline(offline.join(', ')));
}
