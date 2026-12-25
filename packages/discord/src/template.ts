/**
 * The Discord server template as data.
 * No Discord API calls here: declaration only. `planGuild` turns the template into a concrete
 * plan for projects, `diffPlan` makes applying it idempotent.
 *
 * Note on Discord's permission model: `@everyone` by default has `SendMessages`, `Speak`,
 * `MentionEveryone` etc. at server level. So closed channels explicitly deny them to
 * `@everyone`, and roles get only what the permission matrix allows.
 */

/** Role access to a channel: `true`: allow, `false`: deny, absent: inherit. */
export interface ChannelAccess {
  view?: boolean;
  history?: boolean;
  send?: boolean;
  connect?: boolean;
  speak?: boolean;
  /** `@everyone`/`@here` and mentioning non-mentionable roles. Deny only. */
  mentionEveryone?: boolean;
  /** Write in threads and create public threads (agents reply in threads). */
  threads?: boolean;
}

export interface RoleTemplate {
  /** `{proj}` is replaced by the project id. */
  name: string;
  /** Server-level permissions: channel access is granted by overwrites, not here. */
  permissions: string[];
}

/** A logical product channel: the server language changes its name, not its nature or rights. */
export type ChannelKey = 'work' | 'office' | 'decisions' | 'docs' | 'voice' | 'journal' | 'limits';

/** Channel names in one language: the Hub dictionary passes them in; the package knows none. */
export type ChannelNames = Record<ChannelKey, string>;

export const CHANNEL_KEYS: readonly ChannelKey[] = [
  'work',
  'office',
  'decisions',
  'docs',
  'voice',
  'journal',
  'limits',
];

export interface ChannelTemplate {
  /** Logical channel: it has a name in the server language. A project category has no key. */
  key?: ChannelKey;
  name: string;
  type: 'category' | 'text' | 'voice';
  parentName?: string;
  /**
   * Key: role name; special keys: `@everyone` and `@bot` (the bot's own member, whose id the
   * applying code substitutes). Value: access.
   */
  access: Record<string, ChannelAccess>;
}

export interface GuildTemplate {
  /** Server roles: created once, without `{proj}`. */
  serverRoles: RoleTemplate[];
  /** Shared server channels (`#control`, `#audit`, `#usage`): once per server. */
  serverChannels: ChannelTemplate[];
  /** Project roles: for each project. */
  projectRoles: RoleTemplate[];
  /** Project category and channels: for each project. */
  projectChannels: ChannelTemplate[];
}

/** Old names (before simplification): `<proj>-work` etc., for migrating existing servers. */
export const LEGACY_CHANNEL_NAMES = {
  work: '{proj}-work',
  office: '{proj}-office',
  decisions: '{proj}-decisions',
  docs: '{proj}-docs',
  voice: '{proj}-voice',
  journal: 'audit',
  limits: 'usage',
} as const;

/** Channel key: "category/name", or just the name for channels outside a category. */
export function channelKey(channel: { name: string; parentName?: string | undefined }): string {
  return channel.parentName ? `${channel.parentName}/${channel.name}` : channel.name;
}

/** Special overwrite keys. */
export const EVERYONE = '@everyone';
export const BOT = '@bot';

const reader: ChannelAccess = { view: true, history: true };
const readerSend: ChannelAccess = { view: true, history: true, send: true, threads: true };
const silentVoice: ChannelAccess = { view: true, connect: true };
const speaking: ChannelAccess = { view: true, connect: true, speak: true };

/** Closed text channel: `@everyone` cannot see, write or ping everyone. */
const everyoneText: ChannelAccess = {
  view: false,
  send: false,
  mentionEveryone: false,
  threads: false,
};
/** Closed voice channel: `@everyone` cannot see, connect or speak. */
const everyoneVoice: ChannelAccess = { view: false, connect: false, speak: false, send: false };

/** The bot must see the closed channels it creates itself, or it loses access to them. */
const botText: ChannelAccess = { view: true, history: true, send: true, threads: true };
const botVoice: ChannelAccess = { view: true, connect: true, speak: true };

/**
 * Project roles per the permission matrix. The source of truth for control is the app's
 * permission list; roles are for visibility and convenience.
 *
 * Department roles are created from the Hub config with `mentionable: true`, so
 * operator-text can mention them without the broad `MentionEveryone`.
 */
export const projectRoles: RoleTemplate[] = [
  // Watches: reads project channels and listens to voice, neither writes nor speaks.
  { name: '{proj}-reader', permissions: [] },
  // Participant: writes in chat, speaks in voice, starts and runs their own agents.
  { name: '{proj}-operator-text', permissions: [] },
];

/**
 * Roles of earlier versions: Hub deletes them on startup (listener/speaker/approver/
 * operator-voice were never granted; reader and operator-text replaced them).
 */
export const obsoleteProjectRoleSuffixes = ['listener', 'speaker', 'operator-voice', 'approver'];
export const obsoleteServerRoles = ['guest', 'hive-control', 'hive-usage'];

/**
 * Server roles. `hive-owner` is the owner (sees `#audit`); `hive-control` holds `emergency_stop`
 * in at least one project (stop panel in `#control`);
 * `hive-usage` is the `view_usage` right. Granted by the app from the permission list.
 */
export const serverRoles: RoleTemplate[] = [
  { name: 'hive-owner', permissions: [] },
  // Everyone invited to any project of the hive: they see the "limits" channel.
  { name: 'hive-member', permissions: [] },
];

const projectText = (
  key: ChannelKey,
  names: ChannelNames,
  operatorText: ChannelAccess,
): ChannelTemplate => ({
  key,
  name: names[key],
  type: 'text',
  parentName: '{proj}',
  access: {
    [EVERYONE]: everyoneText,
    [BOT]: botText,
    '{proj}-reader': reader,
    '{proj}-operator-text': operatorText,
  },
});

/**
 * Server template for one language's channel names. Project channels sit in a category named by
 * project id and have short names, so a channel is identified by "category/name" (`channelKey`).
 */
export const guildTemplate = (names: ChannelNames): GuildTemplate => ({
  serverRoles,
  projectRoles,
  projectChannels: [
    {
      name: '{proj}',
      type: 'category',
      access: {
        [EVERYONE]: everyoneText,
        [BOT]: { view: true },
        '{proj}-reader': { view: true },
        '{proj}-operator-text': { view: true },
      },
    },
    projectText('work', names, readerSend),
    // Office is the bot's board: nobody but the bot can write in it.
    projectText('office', names, reader),
    // Decisions are made with approvers' buttons; only operators may write here.
    projectText('decisions', names, readerSend),
    // Documents: agents' reports, comparisons, screenshots: a bot post + a thread for discussion.
    projectText('docs', names, readerSend),
    {
      key: 'voice',
      name: names.voice,
      type: 'voice',
      parentName: '{proj}',
      access: {
        [EVERYONE]: everyoneVoice,
        [BOT]: botVoice,
        // Reader explicitly without Speak: otherwise it inherits it from server permissions.
        '{proj}-reader': { ...silentVoice, speak: false },
        '{proj}-operator-text': speaking,
      },
    },
  ],
  serverChannels: [
    {
      // Journal: events of all projects, so owner only (the owner sees refusals).
      key: 'journal',
      name: names.journal,
      type: 'text',
      access: {
        [EVERYONE]: everyoneText,
        [BOT]: botText,
        'hive-owner': reader,
      },
    },
    {
      // Subscription limits: only for hive members (owner and invitees), only the bot writes;
      // only those who opted in are shown.
      key: 'limits',
      name: names.limits,
      type: 'text',
      access: {
        [EVERYONE]: everyoneText,
        [BOT]: botText,
        'hive-owner': reader,
        'hive-member': reader,
      },
    },
  ],
});
