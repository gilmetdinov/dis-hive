import type { AgentDecl } from './wire.js';

/**
 * Pure routing of a human's message to agents. No Discord or network: in goes what is known about
 * the message, out come the recipients and the reasons for refusal.
 */

export interface OnlineAgent extends AgentDecl {
  ownerId: string;
  ownerName: string;
}

export interface IncomingContext {
  text: string;
  authorId: string;
  /** The author may assign work in the project (server owner, hive-owner, operator-text). */
  authorIsOperator: boolean;
  /** Names of the roles mentioned in the message (`mention_roles`). */
  mentionedRoles: string[];
  /** Agent whose webhook message is quoted by the reply. */
  replyToAgent?: string;
  /** Agent the thread of the message is bound to. */
  threadAgent?: string;
  /** Thread of a department's internal chat: the message goes to all its staff. */
  threadTeam?: string[];
  /** Whether the bot itself is mentioned. */
  botMentioned: boolean;
  /**
   * The project's default listener (lead). The Hub passes it only for a top-level message in
   * `<project>-work` with no mentions of people: such a message without a recipient goes to the
   * lead.
   */
  defaultAgent?: string;
}

export interface Routing {
  targets: string[];
  /**
   * Refusal: `operator` — the author may not assign work; `owner` — someone else's closed session
   * (owned by `owner`).
   */
  denied: Array<{ agent: string; reason: 'operator' | 'owner'; owner: string }>;
  /** The message is addressed to agents, but none was found. */
  unknown: string[];
}

const NAME_PREFIX = /(?:^|\s)@([a-z0-9][a-z0-9._-]{1,39})\b/g;
const LEADING_NAME = /^([a-z0-9][a-z0-9._-]{1,39})[:,]\s/;

export function addressedNames(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(NAME_PREFIX)) if (match[1]) names.add(match[1]);
  const leading = LEADING_NAME.exec(text);
  if (leading?.[1]) names.add(leading[1]);
  return [...names];
}

/** The agent's owner or an open agent; someone else's closed session can't be tasked. */
export function canTask(agent: OnlineAgent, authorId: string): boolean {
  return agent.ownerId === authorId || agent.open;
}

export function route(
  ctx: IncomingContext,
  agents: OnlineAgent[],
  project: string,
  /** Departments with several staff: name → staff. */
  teams: ReadonlyMap<string, string[]> = new Map(),
): Routing {
  const byName = new Map(agents.map((agent) => [agent.name, agent]));
  const wanted = new Set<string>();
  const unknown: string[] = [];

  if (ctx.replyToAgent) wanted.add(ctx.replyToAgent);
  else if (ctx.threadAgent) wanted.add(ctx.threadAgent);
  else for (const name of ctx.threadTeam ?? []) wanted.add(name);

  const deptPrefix = `${project}-dept-`;
  for (const role of ctx.mentionedRoles) {
    if (!role.startsWith(deptPrefix)) continue;
    const dept = role.slice(deptPrefix.length);
    const matched = agents.filter((agent) => agent.role === dept);
    if (matched.length === 0) unknown.push(role);
    for (const agent of matched) wanted.add(agent.name);
  }

  for (const name of addressedNames(ctx.text)) {
    if (byName.has(name)) wanted.add(name);
    else if (teams.has(name)) for (const member of teams.get(name) ?? []) wanted.add(member);
    else if (ctx.text.includes(`@${name}`)) unknown.push(name);
  }

  if (wanted.size === 0 && unknown.length === 0 && ctx.defaultAgent) wanted.add(ctx.defaultAgent);

  const targets: string[] = [];
  const denied: Routing['denied'] = [];
  for (const name of wanted) {
    const agent = byName.get(name);
    if (!agent) {
      unknown.push(name);
      continue;
    }
    if (!ctx.authorIsOperator) denied.push({ agent: name, reason: 'operator', owner: '' });
    else if (!canTask(agent, ctx.authorId))
      denied.push({ agent: name, reason: 'owner', owner: agent.ownerName });
    else targets.push(name);
  }
  return { targets, denied, unknown };
}

/**
 * «Все», «всем», «совещание», «планёрка» (everyone, meeting), "everyone", "all hands", "meeting" at
 * the start — a message to all agents (own and open). Both languages work on any server language.
 */
export function isMeeting(text: string): boolean {
  // \b in JS doesn't see Cyrillic word boundaries — the boundary is spelled out.
  return /^\s*@?(?:все|всем|всех|совещание|планерка|планёрка|летучка|собрание|all(?:\s+hands)?|everyone|everybody|meeting|stand-?up|huddle)(?=$|[\s,.:;!?—-])/i.test(
    text,
  );
}

const TRANSLIT: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'i',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'c',
  ч: 'ch',
  ш: 'sh',
  щ: 'sch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
};

/** How an English name is pronounced: c→k, ti(on)→sh, gn→n, ea→i. */
function spelled(name: string): string {
  return name
    .replace(/-/g, '')
    .replace(/ti(?=o)/g, 'sh')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/gn/g, 'n')
    .replace(/ph/g, 'f');
}

/** Consonants without vowels and doublings; z≈s. */
function skeleton(word: string): string {
  return word
    .replace(/z/g, 's')
    .replace(/[aeiouy]+/g, '')
    .replace(/(.)\1+/g, '$1');
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cur = row[j] ?? 0;
      row[j] = Math.min(cur + 1, (row[j - 1] ?? 0) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length] ?? 0;
}

/**
 * By voice an agent is called as Whisper hears it, in Cyrillic with errors: «лид, …», «комбат, …».
 * «Лид/лида/лиду» (lead) anywhere: the listener; a department: a translit near its name, 8 words
 * in.
 */
export function spokenAgent(text: string, agents: string[], lead?: string): string | undefined {
  const all = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}-]+/u)
    .filter(Boolean);
  // «Лид» anywhere goes to the listener: people also say «нет-нет-нет, лид, …» ("no, no, lead").
  if (lead && all.some((word) => /^(лид|лида|лиду|лидер|лидом|lead|leader)$/.test(word)))
    return lead;
  // Departments by name at the start of the phrase (first 8 words), to skip accidental matches.
  const words = all.slice(0, 8);
  for (const word of words) {
    const latin = [...word].map((c) => TRANSLIT[c] ?? c).join('');
    for (const name of agents) {
      const base = name.replace(/\.[a-z0-9-]+$/, '');
      if (base.length < 3) continue;
      const stem = latin.replace(/(a|u|e|om|y)$/, '');
      const limit = Math.max(1, Math.floor(base.length / 4));
      if (distance(latin, base) <= limit || distance(stem, base) <= limit) return name;
      // English name by ear: design → «дизайн», motion → «моушен» — compare consonants.
      const said = skeleton(latin);
      if (said.length >= 3 && said === skeleton(spelled(base))) return name;
    }
  }
  return undefined;
}

/** A human's remark that an agent can still answer without `reply_to`. */
export interface PendingAnswer {
  threadId: string;
  at: number;
  /** Said by voice. */
  voice: boolean;
}

const VOICE_TALK_MS = 10 * 60_000;
const TEXT_ANSWER_MS = 30 * 60_000;

/**
 * Where an agent's message with no explicit channel goes:
 * - `reply_to` a known message — into its thread;
 * - a voice conversation is on and the human recently spoke to the agent — the voice thread (read
 *   aloud);
 * - the first message after a human's remark in chat — an answer, into its thread;
 * - the rest — the common chat (no `threadId`).
 * `answer` means a reply to a human: frequency isn't limited. `consume` — the remark is answered.
 */
export function replyPlace(input: {
  replyTo?: string | undefined;
  replyThread?: string | undefined;
  pending?: PendingAnswer | undefined;
  liveVoiceThread?: string | undefined;
  now: number;
}): { threadId?: string; answer: boolean; consume: boolean } {
  const { replyTo, replyThread, pending, liveVoiceThread, now } = input;
  if (replyTo?.startsWith('voice-') && liveVoiceThread)
    return { threadId: liveVoiceThread, answer: true, consume: false };
  if (replyThread) {
    const answered = pending?.threadId === replyThread;
    return {
      threadId: replyThread,
      answer: answered || replyThread === liveVoiceThread,
      consume: answered && !pending.voice,
    };
  }
  if (!pending) return { answer: false, consume: false };
  const age = now - pending.at;
  // The human may have rejoined voice: answer into the current conversation, not the old thread.
  if (liveVoiceThread && (pending.voice || pending.threadId === liveVoiceThread))
    return age <= VOICE_TALK_MS
      ? { threadId: liveVoiceThread, answer: true, consume: false }
      : { answer: false, consume: true };
  if (age <= TEXT_ANSWER_MS) return { threadId: pending.threadId, answer: true, consume: true };
  return { answer: false, consume: true };
}
