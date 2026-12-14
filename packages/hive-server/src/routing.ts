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
  denied: Array<{ agent: string; reason: string }>;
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

export function route(ctx: IncomingContext, agents: OnlineAgent[], project: string): Routing {
  const byName = new Map(agents.map((agent) => [agent.name, agent]));
  const wanted = new Set<string>();
  const unknown: string[] = [];

  if (ctx.replyToAgent) wanted.add(ctx.replyToAgent);
  else if (ctx.threadAgent) wanted.add(ctx.threadAgent);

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
    if (!ctx.authorIsOperator)
      denied.push({ agent: name, reason: 'нет права ставить задачи в проекте' });
    else if (!canTask(agent, ctx.authorId)) {
      denied.push({
        agent: name,
        reason: `сессия ${agent.ownerName}: задачи принимает только владелец`,
      });
    } else targets.push(name);
  }
  return { targets, denied, unknown };
}

/** «Все», «всем», «совещание», «планёрка» в начале — сообщение всем агентам (своим и открытым). */
export function isMeeting(text: string): boolean {
  // \b в JS не видит границ кириллических слов — граница задана явно.
  return /^\s*@?(?:все|всем|всех|совещание|планерка|планёрка|летучка|собрание)(?=$|[\s,.:;!?—-])/i.test(
    text,
  );
}
