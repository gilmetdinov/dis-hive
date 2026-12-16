import type {
  ctl as ruCtl,
  effort as ruEffort,
  launch as ruLaunch,
  manage as ruManage,
  peek as ruPeek,
  prune as ruPrune,
  rig as ruRig,
  route as ruRoute,
} from '../ru/control.js';

export const ctl: typeof ruCtl = {
  notConnected: 'the agent is not connected',
  timeout: 'did not answer in time (update dis-hive on the agent’s computer)',
  gone: 'This agent is gone.',
  ownerOnly: (owner: string) => `Only the agent’s owner can control it (${owner}).`,
  stopAsked: (name: string) => `${name}: asked to stop working.`,
  stopSentTo: (name: string) => `🛑 Stop sent to ${name}.`,
  failed: (text: string) => `Failed: ${text}`,
  unavailable: 'This action is not available right now.',
  noRestartHere:
    'Cannot restart from here: this session was started by hand in a terminal. Start agents with the “Start an agent” button — then you can manage them from Discord.',
  restartingDefault: 'restarting',
  confirmed: 'confirmed',
  cancelled: 'cancelled',
  done: (label: string, by: string) => `✅ ${label} — ${by}`,
  confirm: {
    restart: {
      ask: (name: string) =>
        `Restart **${name}**? The current action is interrupted; the conversation is kept and the agent picks up where it left off.`,
      yes: 'Yes, restart',
    },
    shutdown: {
      ask: (name: string) =>
        `Shut down **${name}**? The session ends. The agent stays in the office, turned off — start it again with a button; the conversation is kept.`,
      yes: 'Yes, shut down',
    },
    forget: {
      ask: (name: string) =>
        `Remove **${name}** from the office? The session and its record are deleted; project files are not touched.`,
      yes: 'Yes, remove',
    },
  },
  button: {
    show: 'Show screen',
    refresh: 'Refresh',
    enter: 'Confirm (Enter)',
    escape: 'Cancel (Esc)',
    interrupt: 'Interrupt (Esc)',
    start: 'Start',
    restart: 'Restart',
    shutdown: 'Shut down',
    forget: 'Remove from office',
  },
  audit: {
    interrupt: (name: string, by: string) => `interrupt: **${name}** (${by})`,
    answerLaunch: (name: string, label: string, by: string) =>
      `answer at launch of **${name}**: ${label} (${by})`,
    answerTerminal: (name: string, label: string, by: string) =>
      `answer in the terminal of **${name}**: ${label} (${by})`,
    forget: (name: string, by: string, result: string) => `remove **${name}** (${by}): ${result}`,
    action: (action: string, name: string, by: string, result: string) =>
      `${action} **${name}** (${by}): ${result}`,
    restart: (name: string, by: string, result: string) => `restart **${name}** (${by}): ${result}`,
    effort: (name: string, level: string, by: string, result: string) =>
      `effort of **${name}** → ${level} (${by}): ${result}`,
    ok: 'ok',
    fail: 'error',
  },
};

export const peek: typeof ruPeek = {
  notIn: (name: string, project: string) => `There is no agent ${name} in project ${project}.`,
  membersOnly: 'Only project members can view agent screens.',
  empty: '(empty)',
  caption: '-# The agent’s screen right now.',
  off: 'The session is off. **Start** continues the same conversation; **Remove from office** forgets it.',
  manual:
    'The agent is not connected: its session was started by hand in a terminal and cannot be started from here.',
};

export const effort: typeof ruEffort = {
  hint: {
    low: 'Fast and cheap, no deliberation',
    medium: 'Everyday tasks',
    high: 'Thinks thoroughly',
    xhigh: 'Very thorough, slower',
    max: 'Maximum thinking, burns limits',
  },
  placeholder: (current: string | undefined, note: string) =>
    `Effort: ${current ?? 'default'}${note}`,
  restartNote: ' · changing it restarts the agent',
  formLabel: 'Effort — how much to think',
  formHint: 'Empty — as set in Claude. Change later from the agent’s screen in the office.',
};

export const launch: typeof ruLaunch = {
  membersOnly: 'Only project members can start agents.',
  noHost: [
    'Agents start on your computer, and the dis-hive service is not running there right now.',
    'Start it once with `dis-hive up` — after that it starts itself when you log in.',
  ].join('\n'),
  unavailable: (why: string) => `Starting agents is not available on your computer: ${why}.`,
  noTmux: 'tmux is not installed',
  hostGone: 'The dis-hive service on your computer disconnected.',
  options: {
    fable: 'The strongest — hard and subtle work',
    opus: 'Lead agent and complex tasks',
    sonnet: 'Everyday work — the best balance',
    haiku: 'Quick simple tasks, cheap',
    codex: 'An agent on your ChatGPT subscription',
    again: (name: string) => `Start again: ${name}`,
    againHint: 'Continues the same conversation',
  },
  prompt: 'Which agent should start? It works in the project folder on your computer.',
  placeholder: 'Pick an agent…',
  enabling: (name: string) => `Starting **${name}**…`,
  enabled: (text: string) => `${text}. It shows up in the office in about half a minute.`,
  formTitle: 'Start an agent',
  formName: 'Name (latin letters, used in chat)',
  formCwd: 'Project folder on your computer',
  formTask: 'Task (optional, or write it in chat)',
  nameInvalid: (name: string) =>
    `The name “${name}” is not valid: latin letters, digits, dot, hyphen, underscore; 2–40 characters.`,
  alreadyRunning: (name: string) => `**${name}** is already running.`,
  started: (name: string, text: string, lead: boolean, decisions: string) =>
    [
      `Starting **${name}**: ${text}.`,
      'It appears in the office and says hello in chat in about half a minute.',
      lead
        ? 'It is the lead: it gets chat messages not addressed to anyone.'
        : `Talk to it in chat by mentioning **${name}**.`,
      `If it asks something (for example, whether to trust the folder), the card arrives in ${decisions}.`,
    ].join('\n'),
  audit: (name: string, what: string, by: string, result: string) =>
    `start **${name}** (${what}, ${by}): ${result}`,
  auditEnable: (name: string, by: string, result: string) =>
    `start again **${name}** (${by}): ${result}`,
};

export const manage: typeof ruManage = {
  interruptInfo:
    '**Interrupt my agents** — all your agents in the project drop what they are doing and report briefly in chat. Sessions stay on.',
  interrupt: 'Interrupt my agents',
  pruneInfo: (names: string) =>
    `**Remove stopped agents** — ${names}: they leave the office for good.`,
  prune: (n: number) => `Remove stopped agents (${n})`,
  rigRestartInfo: (name: string) =>
    `**Restart team ${name}** — all OpenRig seats restart and continue their conversations.`,
  rigDownInfo: (name: string) =>
    `**Shut down team ${name}** — all OpenRig seats stop; conversations are kept until the next start.`,
  rigUpInfo: (name: string) => `**Start team ${name}** — brings up all OpenRig seats.`,
  rigRestart: (name: string) => `Restart team ${name}`,
  rigDown: (name: string) => `Shut down team ${name}`,
  rigUp: (name: string) => `Start team ${name}`,
  footer:
    'To start, restart or shut down a single agent, open its screen from the “See an agent’s screen” menu on the board.',
  interrupted: (names: string) => `Asked to stop working: ${names}.`,
  noneOnline: 'None of your agents are online.',
  audit: (by: string, project: string, names: string) =>
    `interrupt all of own (${by}, ${project}): ${names || '—'}`,
};

export const prune: typeof ruPrune = {
  none: 'You have no stopped agents.',
  ask: (names: string) =>
    `Remove from the office: **${names}**? You will not be able to start them with a button again; project files are not touched.`,
  yes: 'Yes, remove',
  done: (n: number) => `Removed: ${n}.`,
  failed: (list: string) => `Failed — ${list}`,
  removed: (name: string) => `${name} removed`,
  audit: (by: string, names: string) => `stopped agents removed (${by}): ${names}`,
};

export const rig: typeof ruRig = {
  noLink: 'No connection to OpenRig right now (the dis-hive service for the team is not running).',
  ownerOnly: (owner: string) => `Only the team’s owner can control it (${owner}).`,
  ask: (down: boolean, name: string, busy: string) =>
    `${down ? 'Shut down' : 'Restart'} team **${name}**?${busy ? ` Working right now: ${busy} — their current action is interrupted.` : ''} Seat conversations are kept.`,
  yes: (down: boolean) => (down ? 'Yes, shut down' : 'Yes, restart'),
  noSeats: 'The team has no seats.',
  doing: (action: 'rig_up' | 'rig_down' | 'rig_restart', name: string) =>
    `${{ rig_up: 'Starting', rig_down: 'Shutting down', rig_restart: 'Restarting' }[action]} team **${name}**… this takes up to a couple of minutes.`,
  done: (action: 'rig_up' | 'rig_down' | 'rig_restart', name: string) =>
    `Done: team **${name}** ${{ rig_up: 'started', rig_down: 'shut down', rig_restart: 'restarted' }[action]}.`,
  failed: (output: string) => `Failed.${output ? `\n\`\`\`\n${output}\n\`\`\`` : ''}`,
  audit: (name: string, action: string, by: string, ok: boolean) =>
    `team ${name}: ${action} (${by}) — ${ok ? 'ok' : 'error'}`,
};

export const route: typeof ruRoute = {
  denied: {
    operator: 'you are not allowed to give tasks in this project',
    owner: (owner: string) => `${owner}’s session: only its owner can give it tasks`,
  },
  deniedLine: (agent: string, reason: string) => `⛔ ${agent}: ${reason}`,
  unknown: (names: string, online: string) =>
    `No agent named ${names} in this project. Here now: ${online}.`,
  offline: (names: string, office: string) =>
    `Off right now: ${names}. I will pass the message on once they start; you can start them in ${office}.`,
  meeting: '🗣 meeting',
  taskFallback: 'task',
  officeFallback: 'the office',
};
