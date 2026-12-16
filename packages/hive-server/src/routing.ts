import type { AgentDecl } from './wire.js';

/**
 * Чистая маршрутизация сообщения человека к агентам (spec 8.4, MVP). Без Discord и сети:
 * на вход — что известно о сообщении, на выход — адресаты и причины отказа.
 */

export interface OnlineAgent extends AgentDecl {
  ownerId: string;
  ownerName: string;
}

export interface IncomingContext {
  text: string;
  authorId: string;
  /** Автор может ставить задачи в проекте (владелец сервера, hive-owner, operator-text). */
  authorIsOperator: boolean;
  /** Имена ролей, упомянутых в сообщении (`mention_roles`). */
  mentionedRoles: string[];
  /** Агент, чьё сообщение-вебхук процитировано reply'ем. */
  replyToAgent?: string;
  /** Агент, за которым закреплён тред, где написано сообщение. */
  threadAgent?: string;
  /** Тред внутренней переписки отдела: сообщение — всем его сотрудникам. */
  threadTeam?: string[];
  /** Упомянут ли сам бот. */
  botMentioned: boolean;
  /**
   * Слушатель проекта по умолчанию (лид). Hub передаёт его только для сообщения верхнего уровня
   * в `<проект>-work` без упоминаний людей: такое сообщение без адресата уходит лиду.
   */
  defaultAgent?: string;
}

export interface Routing {
  targets: string[];
  /** Отказ: `operator` — у автора нет права ставить задачи; `owner` — чужая закрытая сессия (её владелец — `owner`). */
  denied: Array<{ agent: string; reason: 'operator' | 'owner'; owner: string }>;
  /** Сообщение адресовано агентам, но ни одного не нашлось. */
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

/** Владелец агента или открытый агент; чужую закрытую сессию задачей не тронуть (M10). */
export function canTask(agent: OnlineAgent, authorId: string): boolean {
  return agent.ownerId === authorId || agent.open;
}

export function route(
  ctx: IncomingContext,
  agents: OnlineAgent[],
  project: string,
  /** Отделы из нескольких сотрудников: имя → сотрудники. */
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
 * «Все», «всем», «совещание», «планёрка», «everyone», «all hands», «meeting» в начале — сообщение
 * всем агентам (своим и открытым). Слова обоих языков понимаются на любом языке сервера.
 */
export function isMeeting(text: string): boolean {
  // \b в JS не видит границ кириллических слов — граница задана явно.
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

/** Как английское имя произносят: c→k, ti(on)→sh, gn→n, ea→i. */
function spelled(name: string): string {
  return name
    .replace(/-/g, '')
    .replace(/ti(?=o)/g, 'sh')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/gn/g, 'n')
    .replace(/ph/g, 'f');
}

/** Согласные без гласных и удвоений; z≈s. */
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
 * Голосом агента зовут как слышит Whisper — кириллицей и с ошибками: «лид, …», «комбат, …».
 * «Лид/лида/лиду» в любом месте фразы — слушатель; отдел — транслит, похожий на имя, в первых 8 словах.
 */
export function spokenAgent(text: string, agents: string[], lead?: string): string | undefined {
  const all = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}-]+/u)
    .filter(Boolean);
  // «Лид» в любом месте фразы — слушателю: обращаются и после «нет-нет-нет, лид, …».
  if (lead && all.some((word) => /^(лид|лида|лиду|лидер|лидом|lead|leader)$/.test(word)))
    return lead;
  // Отделы — по имени в начале фразы (первые 8 слов), чтобы не цепляться за случайные слова.
  const words = all.slice(0, 8);
  for (const word of words) {
    const latin = [...word].map((c) => TRANSLIT[c] ?? c).join('');
    for (const name of agents) {
      const base = name.replace(/\.[a-z0-9-]+$/, '');
      if (base.length < 3) continue;
      const stem = latin.replace(/(a|u|e|om|y)$/, '');
      const limit = Math.max(1, Math.floor(base.length / 4));
      if (distance(latin, base) <= limit || distance(stem, base) <= limit) return name;
      // Английское имя на слух: design → «дизайн», motion → «моушен» — сверяем согласные.
      const said = skeleton(latin);
      if (said.length >= 3 && said === skeleton(spelled(base))) return name;
    }
  }
  return undefined;
}

/** Реплика человека, на которую агент ещё может ответить без `reply_to`. */
export interface PendingAnswer {
  threadId: string;
  at: number;
  /** Сказано голосом. */
  voice: boolean;
}

const VOICE_TALK_MS = 10 * 60_000;
const TEXT_ANSWER_MS = 30 * 60_000;

/**
 * Куда уходит сообщение агента без явного канала:
 * - `reply_to` на известное сообщение — в его тред;
 * - идёт голосовой разговор и человек недавно говорил с агентом — в тред голоса (его озвучивают);
 * - первое сообщение после реплики человека в чате — ответ, в её тред;
 * - остальное — в общий чат (`threadId` нет).
 * `answer` — это ответ человеку: частоту не ограничиваем. `consume` — реплика отвечена.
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
  // Человек мог перезайти в голос: отвечаем в текущий разговор, а не в прошлый тред.
  if (liveVoiceThread && (pending.voice || pending.threadId === liveVoiceThread))
    return age <= VOICE_TALK_MS
      ? { threadId: liveVoiceThread, answer: true, consume: false }
      : { answer: false, consume: true };
  if (age <= TEXT_ANSWER_MS) return { threadId: pending.threadId, answer: true, consume: true };
  return { answer: false, consume: true };
}
