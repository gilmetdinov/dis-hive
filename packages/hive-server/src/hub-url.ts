/** Hub address used by the plugin, host service and rig adapter: unencrypted only on localhost. */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export class HubUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HubUrlError';
  }
}

/**
 * Validates a Hub address and returns it. Any `wss://` is fine; `ws://` (unencrypted, the token
 * would travel in clear text) only for localhost, 127.0.0.1 and [::1]. Otherwise an error with an
 * explanation in English (the text goes to the command line and logs).
 */
export function checkHubUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HubUrlError(`"${raw}" is not a valid Hub address (expected wss://host).`);
  }
  if (url.protocol === 'wss:') return raw;
  if (url.protocol === 'ws:') {
    if (LOCAL_HOSTS.has(url.hostname)) return raw;
    throw new HubUrlError(
      `Refusing ws://${url.host}: an unencrypted connection would send the token in clear text. ` +
        'Use a wss:// address; plain ws:// is allowed only for localhost, 127.0.0.1 and [::1].',
    );
  }
  throw new HubUrlError(
    `Unsupported Hub address "${raw}": it must start with wss:// (or ws:// for localhost).`,
  );
}

/** Same, but non-throwing: for places that have something to tell the human without crashing. */
export function hubUrlProblem(raw: string): string | undefined {
  try {
    checkHubUrl(raw);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
