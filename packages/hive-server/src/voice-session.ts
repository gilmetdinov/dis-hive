/** Голосовой разговор: вход в канал, расшифровка речи, ответы агентов голосом. */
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
    // Голос по говорящему: слушаем только тех, у кого в проекте есть свои (или открытые) агенты.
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

/** Тред идущего голосового разговора (проекта `projectId`, если указан). */
export function voiceThreadOf(ctx: HubCtx, projectId?: string): string | undefined {
  const voice = ctx.voice.current;
  return voice && (projectId === undefined || voice.project.id === projectId)
    ? voice.threadId
    : undefined;
}

/** Язык сменился: если идёт разговор, предупредить, что на новом языке озвучки нет. */
export function recheckVoice(ctx: HubCtx): void {
  if (ctx.voice.current)
    background(
      ctx.log,
      'voice_error',
      warnNoVoice(ctx, ctx.voice.current.project, ctx.voice.current.threadId),
    );
}

/** Ответ агента в треде голосового разговора — озвучиваем его голосом. */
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

/** Озвучена ли речь на языке сервера: у синтезатора должна быть модель этого языка. */
async function voiceSpeaks(ctx: HubCtx): Promise<boolean> {
  const url = ctx.options.voice?.ttsUrl;
  if (!url) return true;
  const now = Date.now();
  if (!ctx.voice.ttsSeen || now - ctx.voice.ttsSeen.at > 30_000)
    ctx.voice.ttsSeen = { at: now, languages: await ttsLanguages(url) };
  // Синтезатор не отвечает: пробуем (ошибки пойдут в лог), а не объявляем озвучку недоступной.
  return ctx.voice.ttsSeen.languages === undefined || ctx.voice.ttsSeen.languages.has(ctx.lang);
}

/** Нет озвучки на этом языке: один раз за язык сказать об этом в треде разговора. */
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
 * Сказать голосом в разговоре. Модели на языке сервера нет — не читаем чужой моделью: говорим
 * текстом в треде (и один раз объясняем почему).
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
  // Голос — по говорящему: у кого в проекте нет своих агентов, того не слушаем (фон, гости).
  const mine = [...project.agents.values()].filter((a) => canTask(a, userId));
  if (mine.length === 0) {
    ctx.log('voice_ignored', { project: project.id, userId, chars: text.length });
    return;
  }
  // Назвал агента (кириллицей, как слышит Whisper) — ему; не назвал — своему агенту по
  // умолчанию: лиду, если он его, иначе единственному своему агенту на связи.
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
  // Никому не адресовано или адресат чужой — бот молчит (люди говорят и между собой), но
  // заметную речь не теряем: серой строкой в тред расшифровки; короткие реплики и шум — нет.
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
