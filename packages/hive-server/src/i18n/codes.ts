/**
 * Texts that connections (plugin, host service, rig adapter) show a person in Discord travel over
 * the wire as a code with parameters: the Hub builds the phrase in the server language. The `text`
 * field stays next to it as an English fallback, for an old Hub and codes it doesn't know yet.
 */
export interface CodeParams {
  // Host service (host.ts)
  'host.started': { name: string; cwd: string };
  'host.resumed': { name: string };
  'host.restarting': { name: string };
  'host.shutdown': { name: string };
  'host.forgotten': { name: string };
  'host.keySent': Record<string, never>;
  'host.effortRestart': { level: string };
  'host.effortNext': { level: string };
  'host.noProject': Record<string, never>;
  'host.alreadyRunning': { name: string };
  'host.noFolder': Record<string, never>;
  'host.noDir': { path: string };
  'host.noSession': { name: string };
  'host.needOption': Record<string, never>;
  'host.unsupported': { action: string };
  'host.whyWindows': Record<string, never>;
  'host.whyNoTmux': Record<string, never>;
  'host.closed': { dept: string; count: number };
  'host.wtRemoved': { path: string };
  'host.wtGone': { path: string };
  'host.wtProtected': { path: string };
  'host.wtBusy': { path: string };
  'host.wtGit': { path: string; error: string };
  // Plugin inside a session (mcp.ts)
  'seat.pressed': Record<string, never>;
  'seat.chosen': { key: string };
  'seat.noTerminal': Record<string, never>;
  'seat.startedByHuman': Record<string, never>;
  'seat.restartingSelf': { name: string };
  'seat.restartingOther': { name: string };
  'seat.notInRegistry': { name: string };
  'seat.unsupported': { action: string };
  'seat.screenViaTranscript': Record<string, never>;
  'seat.noScreen': { harness: string; windows: number };
  'seat.recentCalls': { calls: string };
  // OpenRig adapter (rig-adapter)
  'rig.queued': Record<string, never>;
  'rig.undelivered': Record<string, never>;
  'rig.pressed': Record<string, never>;
  'rig.chosen': { key: string };
  'rig.needOption': Record<string, never>;
  'rig.useTeamButtons': { action: string };
  'rig.noSeat': { agent: string };
  'rig.waiting': Record<string, never>;
  'rig.interrupted': Record<string, never>;
  // Reasons for "waiting for an answer" from the terminal screen
  'dialog.trust': Record<string, never>;
  'dialog.choice': Record<string, never>;
  'dialog.terminal': Record<string, never>;
  // What the agent is doing (from the session log)
  'act.waitMessages': Record<string, never>;
  'act.post': Record<string, never>;
  'act.ask': Record<string, never>;
  'act.sendAgent': Record<string, never>;
  'act.spawn': Record<string, never>;
  'act.discord': Record<string, never>;
  'act.read': { file: string };
  'act.edit': { file: string };
  'act.write': { file: string };
  'act.bash': { what: string };
  'act.grep': { what: string };
  'act.glob': { what: string };
  'act.delegate': { what: string };
  'act.webSearch': { what: string };
  'act.webFetch': { what: string };
  'act.todo': Record<string, never>;
  'act.tool': { name: string };
  'act.thinking': Record<string, never>;
  'act.reading': Record<string, never>;
  'act.working': Record<string, never>;
  'act.subagent': Record<string, never>;
}

export type Code = keyof CodeParams;
export type Params<K extends Code> = CodeParams[K];

/** A code with parameters, as it travels over the wire. */
export interface Coded<K extends Code = Code> {
  code: K;
  params: Params<K>;
}

export function coded<K extends Code>(code: K, params: Params<K>): Coded<K> {
  return { code, params };
}

/** Dictionary of texts by code: each code has its own function with its parameters. */
export type CodeTexts = { [K in Code]: (params: CodeParams[K]) => string };

/** Phrase for a code; unknown code (new plugin, old Hub): `undefined`. */
export function renderCode(
  texts: CodeTexts,
  code: string,
  params: Record<string, string | number> | undefined,
): string | undefined {
  const fn = (texts as unknown as Record<string, ((p: unknown) => string) | undefined>)[code];
  return fn ? fn(params ?? {}) : undefined;
}
