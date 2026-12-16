import { enPlural } from '../plural.js';
import type { channels as ruChannels, commands as ruCommands } from '../ru/server.js';
import type {
  common as ruCommon,
  language as ruLanguage,
  project as ruProject,
  reasons as ruReasons,
} from '../ru/server.js';

export const channels: typeof ruChannels = {
  work: 'chat',
  office: 'office',
  decisions: 'decisions',
  docs: 'docs',
  voice: 'voice',
  journal: 'hive-log',
  limits: 'hive-limits',
};

export const commands: typeof ruCommands = {
  hive: 'dis-hive: project agents (use in a project channel)',
  invite: 'Invite someone: a project role and a plugin token',
  user: 'Person',
  role: 'Role',
  operator: 'operator',
  reader: 'reader',
  revoke: 'Revoke access',
  agents: 'List connected agents',
  projects: 'Manage projects',
  create: 'Create a project: roles, category and channels',
  createName: 'Project id: lowercase latin letters, digits, hyphens (my-game)',
  delete: 'Delete a project with its channels, history, roles and tokens',
  deleteName: 'Project id',
  list: 'List projects and their agents',
  lead: 'Show or set the lead: it gets chat messages not addressed to anyone',
  leadAgent: 'Agent name; leave empty to show the lead, “-” to remove it',
  setup: 'Create a project with chat, office, decisions, docs and voice channels',
  setupProject: 'Project id: lowercase latin letters, digits, hyphens (my-game)',
  peek: 'See what is on an agent’s screen right now',
  peekAgent: 'Agent name',
  stop: 'Stop your agents in this project (admins stop everyone’s)',
  stopAgent: 'Only this agent',
  language: 'Change the language of the bot and channels (server owner only)',
  languageOption: 'Language',
  languageNames: { en: 'English', ru: 'Russian' },
};

export const project: typeof ruProject = {
  adminOnly: 'Only the server owner or a hive-owner can do this.',
  setupAdminOnly: 'Only the server owner can create projects.',
  idInvalid: 'Project id: 2–31 lowercase latin letters, digits and hyphens (my-game).',
  setupInvalid: 'Project id: 2–31 lowercase latin letters, digits and hyphens (my-game).',
  noSuch: (id: string) => `There is no project ${id}.`,
  wrongPlace: (projects: string) => `Run this in a project channel (chat or office): ${projects}.`,
  listEmpty: 'No projects yet: /hive project create',
  listLine: (id: string, chat: string, online: number, total: number, lead: string | undefined) =>
    `• **${id}** ${chat} — agents online: ${online}/${total}${lead ? `, lead: ${lead}` : ''}`,
  created: (id: string, office: string, chat: string, decisions: string) =>
    [
      `Project **${id}** is ready.`,
      `• ${office} — what each agent is doing; the **Start an agent** button is there too.`,
      `• ${chat} — talk to agents like in a normal chat.`,
      `• ${decisions} — questions from agents; answer with a button.`,
      '',
      'To add a person to the project, run `/hive invite` in the project chat.',
    ].join('\n'),
  deleteButton: (id: string) => `Delete ${id}`,
  cancel: 'Cancel',
  deleteAsk: (id: string, channels: string) =>
    `Delete project **${id}**? This removes ${channels} **together with their history** (it cannot be restored), the project and department roles, and revokes the tokens. Agents will disconnect.`,
  deleteCancelled: 'Deletion cancelled.',
  deleting: (id: string) => `Deleting ${id}…`,
  deleted: (id: string, channels: number, roles: number) =>
    `🗑 Project **${id}** deleted: ${enPlural(channels, 'channel')}, ${enPlural(roles, 'role')}, tokens revoked.`,
  noStopRight: 'You are not allowed to stop agents in this project.',
  stopSent: (names: string) => `🛑 Stop sent to: ${names}.`,
  stopNobody: 'nobody (none of your agents are online)',
  leadShow: (project: string, lead: string | undefined) =>
    `Lead of ${project}: ${lead ?? 'not set'}.`,
  leadSet: (project: string, agent: string, known: boolean) =>
    `👂 Lead of **${project}**: **${agent}** — it gets chat messages not addressed to anyone.${known ? '' : ' (not connected yet)'}`,
  leadCleared: (project: string) => `Lead of ${project} removed.`,
  inviteText: (project: string, name: string, url: string, token: string) =>
    [
      `Invite for **${name}** to project **${project}**. Forward this whole message (the token is shown once):`,
      'Unpack the dis-hive-plugin archive and run this in its folder (pick any agent name in latin letters). The token goes through stdin, so it never shows up in the process list:',
      '```',
      `echo ${token} | node dis-hive-mcp.mjs --setup ${url} --agent agent-name`,
      '```',
      'Then follow step 3 of the README in the archive (Codex or Claude Code).',
    ].join('\n'),
  inviteUrlPlaceholder: 'wss://<hub address>',
  revoked: (name: string, project: string, tokens: number) =>
    `${name}’s access to ${project} is revoked (tokens: ${tokens}).`,
  agentsEmpty: (lead: string | undefined) => `No agents. Lead: ${lead ?? 'not set'}.`,
  agentsLead: '👂 — project lead',
  agentsNoLead: 'No lead set: /hive lead',
  audit: {
    created: (id: string) => `project **${id}** created`,
    deleted: (id: string) => `project **${id}** deleted`,
    stop: (by: string, project: string, names: string) =>
      `🛑 stop (${by}, ${project}): ${names || '—'}`,
  },
};

export const reasons: typeof ruReasons = {
  invite: 'dis-hive: invitation',
  member: 'dis-hive: hive member (limits channel)',
  memberGone: 'dis-hive: no invitations left',
  revoke: 'dis-hive: revoked',
  layout: 'dis-hive: simple channel layout',
  limits: 'dis-hive: subscription limits',
  artifacts: 'dis-hive: files now live in chat',
  panel: 'dis-hive: controls and spend now live in the project office',
  language: 'dis-hive: language change',
  roleOld: 'role from an older version',
  roleProjectGone: 'the project no longer exists',
  roleDeptGone: 'the department no longer exists',
  projectDelete: (id: string) => `dis-hive: deleting project ${id}`,
  tidy: (why: string) => `dis-hive: ${why}`,
  archive: (agent: string, reason: string) =>
    `dis-hive: cleanup by ${agent}${reason ? ` — ${reason}` : ''}`,
};

export const language: typeof ruLanguage = {
  adminOnly: 'Only the server owner or hive-owner can change the language.',
  same: (name: string) => `The language is already ${name}.`,
  working: 'Changing the language…',
  done: (name: string, renamed: number, pending: number, minutes: number) =>
    [
      `Server language: **${name}**. Commands updated, boards redrawn, agents notified.`,
      `Channels renamed: ${renamed}.`,
      pending > 0
        ? `${pending} more ${pending === 1 ? 'channel' : 'channels'} will be renamed automatically in about ${minutes} min: Discord allows renaming a channel only twice per 10 minutes.`
        : '',
      'Older messages stay in their original language.',
    ]
      .filter(Boolean)
      .join('\n'),
  audit: (name: string, by: string) => `server language: ${name} (${by})`,
  auditRenamed: (renamed: number) => `channels renamed: ${renamed}`,
  notReady: 'The bot is not ready yet.',
};

export const common: typeof ruCommon = {
  closed: 'Already closed.',
  ownerAnswers: (owner: string) => `Only the agent’s owner can answer (${owner}).`,
  goalOwner: (owner: string) => `Only ${owner} can manage this task’s budget.`,
  proposalOwner: (owner: string) => `Only the lead’s owner can approve this (${owner}).`,
  reviewOwner: (owner: string) => `Only the agent’s owner can review this (${owner}).`,
  nobody: 'nobody',
  operatorsOnly: 'Project members only.',
  noProjectChannel: 'no project channel',
};
