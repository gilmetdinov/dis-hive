/**
 * Тексты, которые подключения (плагин, сервис запуска, адаптер рига) показывают человеку в Discord,
 * идут по проводу кодом и параметрами: Hub собирает фразу на языке сервера. Поле `text` остаётся
 * рядом как запасное (английское) — для старого Hub и для кодов, которых он ещё не знает.
 */
export interface CodeParams {
  // Сервис запуска (host.ts)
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
  // Плагин внутри сессии (mcp.ts)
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
  // Адаптер OpenRig (rig-adapter)
  'rig.queued': Record<string, never>;
  'rig.undelivered': Record<string, never>;
  'rig.pressed': Record<string, never>;
  'rig.chosen': { key: string };
  'rig.needOption': Record<string, never>;
  'rig.useTeamButtons': { action: string };
  'rig.noSeat': { agent: string };
  'rig.waiting': Record<string, never>;
  'rig.interrupted': Record<string, never>;
  // Причины «ждёт ответа» по экрану терминала
  'dialog.trust': Record<string, never>;
  'dialog.choice': Record<string, never>;
  'dialog.terminal': Record<string, never>;
  // Что делает агент (по журналу сессии)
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

/** Код с параметрами, как он идёт по проводу. */
export interface Coded<K extends Code = Code> {
  code: K;
  params: Params<K>;
}

export function coded<K extends Code>(code: K, params: Params<K>): Coded<K> {
  return { code, params };
}

/** Словарь текстов по кодам: у каждого кода своя функция с его параметрами. */
export type CodeTexts = { [K in Code]: (params: CodeParams[K]) => string };

/** Фраза по коду; неизвестный код (новый плагин, старый Hub) — `undefined`. */
export function renderCode(
  texts: CodeTexts,
  code: string,
  params: Record<string, string | number> | undefined,
): string | undefined {
  const fn = (texts as unknown as Record<string, ((p: unknown) => string) | undefined>)[code];
  return fn ? fn(params ?? {}) : undefined;
}
