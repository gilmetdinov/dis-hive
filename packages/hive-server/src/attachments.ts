import { createWriteStream, mkdirSync, readdirSync, rmSync, statSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DeliveredMessage } from './wire.js';

/** Вложения из Discord: скачать в ~/.dis-hive/inbox/<msg>/ и дать агенту строки с путями. */

/** Файл больше — не скачиваем; считается по фактическим байтам, а не по заявленному размеру. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Всего на одно сообщение. */
export const MAX_MESSAGE_BYTES = 100 * 1024 * 1024;
/** На скачивание одного файла (подключение и тело вместе). */
export const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Сколько хранить скачанное. */
export const INBOX_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** Файлы вложений Discord лежат только здесь. */
export const ALLOWED_HOSTS = ['cdn.discordapp.com', 'media.discordapp.net'];

export const defaultInbox = (): string => join(homedir(), '.dis-hive', 'inbox');

export interface DownloadOptions {
  /** Подмена для тестов. */
  fetch?: typeof fetch;
  maxFileBytes?: number;
  maxMessageBytes?: number;
  timeoutMs?: number;
  now?: () => number;
}

/** Адрес вложения: только https и CDN Discord, без логина и нестандартного порта. */
export function checkAttachmentUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('not a valid URL');
  }
  if (url.protocol !== 'https:') throw new Error('not an https URL');
  if (url.username || url.password || url.port) throw new Error('unexpected URL parts');
  if (!ALLOWED_HOSTS.includes(url.hostname))
    throw new Error(`host ${url.hostname} is not Discord CDN`);
  return url;
}

class TooLarge extends Error {}

/** Тело ответа — в файл потоком; сверх лимита обрываем и не оставляем ничего на диске. */
async function saveBody(
  response: Response,
  path: string,
  limit: number,
  signal: AbortSignal,
): Promise<number> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel();
    throw new TooLarge();
  }
  if (!response.body) throw new Error('empty response');
  let total = 0;
  const counted = Readable.fromWeb(
    response.body as import('node:stream/web').ReadableStream<Uint8Array>,
  );
  const part = `${path}.part`;
  const file = createWriteStream(part, { mode: 0o600 });
  try {
    await pipeline(
      counted,
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          total += chunk.length;
          if (total > limit) throw new TooLarge();
          yield chunk;
        }
      },
      file,
      { signal },
    );
    renameSync(part, path);
    return total;
  } catch (error) {
    // Оборванный поток может создать файл уже после удаления — сначала дождаться его закрытия.
    if (!file.closed) await new Promise<void>((done) => file.once('close', () => done()));
    rmSync(part, { force: true });
    throw error;
  }
}

let lastClean = 0;

export async function downloadAttachments(
  msg: DeliveredMessage,
  root = defaultInbox(),
  options: DownloadOptions = {},
): Promise<string> {
  if (!msg.attachments?.length) return '';
  const {
    fetch: doFetch = fetch,
    maxFileBytes = MAX_FILE_BYTES,
    maxMessageBytes = MAX_MESSAGE_BYTES,
    timeoutMs = DOWNLOAD_TIMEOUT_MS,
    now = Date.now,
  } = options;
  // Прибираем старое при очередной загрузке, но не чаще раза в час.
  if (now() - lastClean > 60 * 60_000) {
    lastClean = now();
    try {
      cleanInbox(root, now());
    } catch {
      // уборка не должна мешать доставке
    }
  }
  const dir = join(root, safeId(msg.id));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lines: string[] = [];
  let used = 0;
  let index = 0;
  for (const file of msg.attachments) {
    index += 1;
    try {
      const url = checkAttachmentUrl(file.url);
      if (used >= maxMessageBytes) throw new TooLarge();
      const signal = AbortSignal.timeout(timeoutMs);
      // Редиректы не идём: ответ с другого адреса — уже не CDN Discord.
      const response = await doFetch(url, { signal, redirect: 'manual' });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(String(response.status));
      }
      const path = fileIn(dir, index, file.name);
      const size = await saveBody(
        response,
        path,
        Math.min(maxFileBytes, maxMessageBytes - used),
        signal,
      );
      used += size;
      lines.push(`- ${path} (${file.contentType ?? 'file'}, ${Math.ceil(size / 1024)} KB)`);
    } catch (error) {
      const why =
        error instanceof TooLarge
          ? `over ${Math.round(maxFileBytes / 1024 / 1024)} MB, not downloaded`
          : `download failed (${describe(error)})`;
      lines.push(`- ${safeName(file.name)}: ${why}`);
    }
  }
  return `\nAttachments (downloaded locally — open the file, look at images):\n${lines.join('\n')}`;
}

function describe(error: unknown): string {
  if (error instanceof Error && error.name === 'TimeoutError') return 'timed out';
  if (error instanceof Error && error.name === 'AbortError') return 'timed out';
  return error instanceof Error ? error.message : String(error);
}

/** Имя папки сообщения: только буквы, цифры, `_` и `-`; пустое не бывает. */
function safeId(id: string): string {
  return id.replace(/[^\w-]/g, '').slice(0, 40) || 'message';
}

/** Путь файла внутри папки сообщения; выйти за неё имя, пришедшее от человека, не может. */
function fileIn(dir: string, index: number, name: string): string {
  const path = resolve(dir, `${index}-${safeName(name)}`);
  if (!path.startsWith(`${resolve(dir)}${sep}`)) throw new Error('unsafe file name');
  return path;
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

export function safeName(name: string): string {
  // Разделители обоих видов вырезаем сами: basename() на macOS не знает `\`, а имя могли дать с Windows.
  let clean = basename(name.replace(/\\/g, '/'))
    .replace(/[^\p{L}\p{N}._ -]/gu, '_')
    .replace(/^[. ]+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 120);
  if (RESERVED.test(clean)) clean = `_${clean}`;
  return clean || 'file';
}

/** Удалить из inbox папки сообщений, к которым не прикасались дольше недели. Возвращает число удалённых. */
export function cleanInbox(
  root = defaultInbox(),
  now = Date.now(),
  keepMs = INBOX_KEEP_MS,
): number {
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const path = join(root, name);
    try {
      const info = statSync(path);
      if (now - info.mtimeMs < keepMs) continue;
      rmSync(path, { recursive: true, force: true });
      removed += 1;
    } catch {
      // исчезло или занято — в другой раз
    }
  }
  return removed;
}
