/**
 * Текстовая адресация (spec 8.4). Адресация — только настоящее упоминание
 * (`mentions`/`mention_roles` из события Discord), не текст. Сообщения ботов
 * и вебхуков не считаются обращением. Cross-project запрещён.
 */

export interface DiscordMention {
  /** Discord id из события: пользователь или роль. */
  id: string;
  kind: 'user' | 'role';
}

/** Минимальная фикстура сообщения: только то, что нужно роутеру. */
export interface DiscordMessageLike {
  id: string;
  authorId: string;
  authorIsBot?: boolean;
  webhookId?: string | null;
  content: string;
  mentions?: DiscordMention[];
  mentionRoleIds?: string[];
}

export interface AddressDepartment {
  id: string;
  name: string;
  /** Discord-роль департамента: её упоминание — адресация (вариант A, 8.4). */
  discordRoleId?: string;
}

export interface AddressAgent {
  /** Discord id пользователя-агента или сессии (вариант B, 8.4). */
  id: string;
  projectId: string;
  departmentId?: string;
}

export interface AddressConfig {
  projectId: string;
  departments: AddressDepartment[];
  /** Реестр агентов сервера — чтобы отличать чужой проект от случайного упоминания. */
  agents: AddressAgent[];
}

export type Addressee =
  | { kind: 'department'; departmentId: string; name: string }
  | { kind: 'session'; sessionId: string; departmentId?: string };

export type AddresseeResult =
  | { kind: 'none'; reason: 'bot_or_webhook' | 'no_real_mention' | 'text_only_mention' }
  | { kind: 'reject'; reason: 'foreign_project'; foreignIds: string[] }
  | { kind: 'address'; addressees: Addressee[] };

const MENTION_IN_TEXT = /(^|\s)@[\w.-]+/;

/**
 * Разрешает адресата сообщения в проекте канала. Упоминание агента другого
 * проекта отклоняет сообщение целиком: cross-project не поддерживается.
 */
export function resolveAddressee(
  message: DiscordMessageLike,
  config: AddressConfig,
): AddresseeResult {
  if (message.authorIsBot || message.webhookId) {
    return { kind: 'none', reason: 'bot_or_webhook' };
  }

  const mentioned = new Set<string>();
  for (const mention of message.mentions ?? []) mentioned.add(mention.id);
  for (const roleId of message.mentionRoleIds ?? []) mentioned.add(roleId);

  if (mentioned.size === 0) {
    return {
      kind: 'none',
      reason: MENTION_IN_TEXT.test(message.content) ? 'text_only_mention' : 'no_real_mention',
    };
  }

  const addressees: Addressee[] = [];
  const foreignIds: string[] = [];

  for (const id of mentioned) {
    const department = config.departments.find((candidate) => candidate.discordRoleId === id);
    if (department) {
      addressees.push({ kind: 'department', departmentId: department.id, name: department.name });
      continue;
    }

    const agent = config.agents.find((candidate) => candidate.id === id);
    if (agent) {
      if (agent.projectId !== config.projectId) {
        foreignIds.push(id);
        continue;
      }
      addressees.push({
        kind: 'session',
        sessionId: agent.id,
        departmentId: agent.departmentId,
      });
    }
    // Обычный участник, не агент: упоминание не адресация агенту.
  }

  if (foreignIds.length > 0) return { kind: 'reject', reason: 'foreign_project', foreignIds };
  if (addressees.length === 0) return { kind: 'none', reason: 'no_real_mention' };
  return { kind: 'address', addressees };
}
