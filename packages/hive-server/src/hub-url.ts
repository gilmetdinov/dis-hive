/** Адрес Hub, который берут плагин, сервис запуска и адаптер рига: без шифрования — только на этой же машине. */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export class HubUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HubUrlError';
  }
}

/**
 * Проверяет адрес Hub и возвращает его же. `wss://` годится любой; `ws://` (без шифрования, токен
 * ушёл бы открытым текстом) — только для localhost, 127.0.0.1 и [::1]. Остальное — ошибка с
 * пояснением на английском (текст идёт в командную строку и логи).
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

/** То же, но без исключения: для мест, где есть что сказать человеку и без падения. */
export function hubUrlProblem(raw: string): string | undefined {
  try {
    checkHubUrl(raw);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
