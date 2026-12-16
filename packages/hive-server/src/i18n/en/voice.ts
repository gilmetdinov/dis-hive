import type { codes as ruCodes, voice as ruVoice } from '../ru/voice.js';

export const voice: typeof ruVoice = {
  speech: 'en',
  ended: '🎙 The conversation is over.',
  started: (channelId: string, lead: string | undefined) =>
    `🎙 Voice conversation in <#${channelId}> — the transcript is in this thread. ${lead ? `**${lead}** answers` : 'Whichever agent you name answers'}.`,
  threadName: (time: string) => `🎙 voice · ${time} UTC`,
  someone: 'someone',
  greeting: {
    ready: (lead: string) => `I'm here. Go ahead — I'll pass it to ${lead}.`,
    away: (lead: string) => `I'm here, but ${lead} is offline right now.`,
    noLead: `I'm listening. No lead is set for this project — address an agent by name.`,
  },
  unrouted: (name: string, text: string) =>
    `-# 🎙 ${name} (not passed to anyone — say an agent’s name): ${text}`,
  heard: (name: string, text: string) => `🎙 **${name}**: ${text}`,
  offline: (names: string) => `Offline right now: ${names}. I'll pass it on when they connect.`,
  noModel: (file: string) =>
    `🎙 There is no speech voice for this language (model file ${file} not found), so I reply with text in this thread.`,
  vocabulary: {
    call: (project: string) => `Team call for the project ${project}.`,
    agents: (names: string) => `Agents: ${names}.`,
    terms:
      'Lead, department, thread, commit, deploy, review, bug, feature, build, release, backend, frontend, game design, level design, assets, sprites, Discord, Claude, Codex.',
  },
};

export const codes: typeof ruCodes = {
  'host.started': (p: { name: string; cwd: string }) => `${p.name} is starting in ${p.cwd}`,
  'host.resumed': (p: { name: string }) => `${p.name} is running again (same conversation)`,
  'host.restarting': (p: { name: string }) => `${p.name} is restarting (same conversation)`,
  'host.shutdown': (p: { name: string }) => `${p.name} is shut down`,
  'host.forgotten': (p: { name: string }) => `${p.name} removed`,
  'host.keySent': () => 'answer sent',
  'host.effortRestart': (p: { level: string }) =>
    `effort ${p.level}: restarting (same conversation)`,
  'host.effortNext': (p: { level: string }) => `effort ${p.level} — from the next start`,
  'host.noProject': () => 'the project is not known yet',
  'host.alreadyRunning': (p: { name: string }) => `${p.name} is already running`,
  'host.noFolder': () => 'the project folder is unknown — enter it in the start form',
  'host.noDir': (p: { path: string }) => `no such folder: ${p.path}`,
  'host.noSession': (p: { name: string }) => `the launch service has no session ${p.name}`,
  'host.needOption': () => 'an answer option is required',
  'host.unsupported': (p: { action: string }) => `the launch service cannot do ${p.action}`,
  'host.whyWindows': () => 'starting agents from Discord is not supported on Windows yet',
  'host.whyNoTmux': () => 'tmux is not installed (brew install tmux)',
  'host.closed': (p: { dept: string; count: number }) =>
    `department ${p.dept} closed: ${p.count} ${p.count === 1 ? 'session' : 'sessions'} stopped`,
  'host.wtRemoved': (p: { path: string }) => `worktree ${p.path} deleted`,
  'host.wtGone': (p: { path: string }) => `worktree ${p.path} is already gone`,
  'host.wtProtected': (p: { path: string }) =>
    `${p.path} is the main or a locked worktree — not touching it`,
  'host.wtBusy': (p: { path: string }) =>
    `something is still running in ${p.path} (or it could not be checked) — not deleting`,
  'host.wtGit': (p: { path: string; error: string }) =>
    `git could not delete ${p.path}: ${p.error}`,
  'seat.pressed': () => 'pressed',
  'seat.chosen': (p: { key: string }) => `chose option ${p.key}`,
  'seat.noTerminal': () =>
    'the session terminal is not available (the session is not in tmux/herdr)',
  'seat.startedByHuman': () => 'this session was started by a person — restart it in the terminal',
  'seat.restartingSelf': (p: { name: string }) => `restarting myself (${p.name})`,
  'seat.restartingOther': (p: { name: string }) => `restarting ${p.name} (same session)`,
  'seat.notInRegistry': (p: { name: string }) =>
    `session ${p.name} is not in the registry (was it started by hand in a terminal?)`,
  'seat.unsupported': (p: { action: string }) => `action ${p.action} is not supported here`,
  'seat.screenViaTranscript': () => '(no screen — latest steps from the transcript)',
  'seat.noScreen': (p: { harness: string; windows: number }) =>
    `(session screen unavailable: ${p.harness}${p.windows ? ', Windows' : ''})`,
  'seat.recentCalls': (p: { calls: string }) => `latest calls: ${p.calls}`,
  'rig.queued': () => '⏳ the seat is busy, I will deliver this later',
  'rig.undelivered': () => '⚠️ not delivered: the seat was unavailable for over 30 minutes',
  'rig.pressed': () => 'pressed',
  'rig.chosen': (p: { key: string }) => `chose option ${p.key}`,
  'rig.needOption': () => 'an answer option is required',
  'rig.useTeamButtons': (p: { action: string }) =>
    `OpenRig seat: “${p.action}” — use the team buttons under Manage`,
  'rig.noSeat': (p: { agent: string }) => `no seat for ${p.agent}`,
  'rig.interrupted': () => '_(turn interrupted)_',
  'rig.waiting': () => 'waiting for an answer',
  'dialog.trust': () => 'whether to trust the project folder',
  'dialog.choice': () => 'a choice in the terminal',
  'dialog.terminal': () => 'a dialog in the terminal',
  'act.waitMessages': () => 'waiting for messages',
  'act.post': () => 'writing to Discord',
  'act.ask': () => 'asking a question',
  'act.sendAgent': () => 'writing to another agent',
  'act.spawn': () => 'starting a department',
  'act.discord': () => 'working with Discord',
  'act.read': (p: { file: string }) => `reading ${p.file}`,
  'act.edit': (p: { file: string }) => `editing ${p.file}`,
  'act.write': (p: { file: string }) => `writing ${p.file}`,
  'act.bash': (p: { what: string }) => `running: ${p.what}`,
  'act.grep': (p: { what: string }) => `searching for “${p.what}”`,
  'act.glob': (p: { what: string }) => `finding files ${p.what}`,
  'act.delegate': (p: { what: string }) => `delegated to a helper: ${p.what}`,
  'act.webSearch': (p: { what: string }) => `searching the web for “${p.what}”`,
  'act.webFetch': (p: { what: string }) => `reading ${p.what}`,
  'act.todo': () => 'updating the plan',
  'act.tool': (p: { name: string }) => `tool ${p.name}`,
  'act.thinking': () => 'thinking',
  'act.reading': () => 'reading a message',
  'act.working': () => 'working',
  'act.subagent': () => 'subagent',
};
