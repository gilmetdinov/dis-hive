import { createWriteStream, mkdirSync, readdirSync, rmSync, statSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DeliveredMessage } from './wire.js';

/** Discord attachments: download to ~/.dis-hive/inbox/<msg>/, give the agent lines with paths. */

/** A larger file is not downloaded; counted by actual bytes, not by the declared size. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Total for one message. */
export const MAX_MESSAGE_BYTES = 100 * 1024 * 1024;
/** For downloading one file (connection and body together). */
export const DOWNLOAD_TIMEOUT_MS = 60_000;
/** How long to keep downloads. */
export const INBOX_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** Discord attachment files live only here. */
export const ALLOWED_HOSTS = ['cdn.discordapp.com', 'media.discordapp.net'];

export const defaultInbox = (): string => join(homedir(), '.dis-hive', 'inbox');

export interface DownloadOptions {
  /** Override for tests. */
  fetch?: typeof fetch;
  maxFileBytes?: number;
  maxMessageBytes?: number;
  timeoutMs?: number;
  now?: () => number;
}

/** Attachment URL: only https and the Discord CDN, no credentials or non-standard port. */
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

/** Stream the response body to a file; over the limit we abort and leave nothing on disk. */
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
    // An aborted stream may create the file after removal: wait for it to close first.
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
  // Old files are cleaned up on the next download, but no more than once an hour.
  if (now() - lastClean > 60 * 60_000) {
    lastClean = now();
    try {
      cleanInbox(root, now());
    } catch {
      // cleanup must not get in the way of delivery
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
      // No redirects followed: a response from another address is no longer the Discord CDN.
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

/** Message folder name: only letters, digits, `_` and `-`; never empty. */
function safeId(id: string): string {
  return id.replace(/[^\w-]/g, '').slice(0, 40) || 'message';
}

/** File path inside the message folder; a human-supplied name cannot escape it. */
function fileIn(dir: string, index: number, name: string): string {
  const path = resolve(dir, `${index}-${safeName(name)}`);
  if (!path.startsWith(`${resolve(dir)}${sep}`)) throw new Error('unsafe file name');
  return path;
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

export function safeName(name: string): string {
  // Strip both separators ourselves: basename() on macOS ignores `\`, the name may be from Windows.
  let clean = basename(name.replace(/\\/g, '/'))
    .replace(/[^\p{L}\p{N}._ -]/gu, '_')
    .replace(/^[. ]+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 120);
  if (RESERVED.test(clean)) clean = `_${clean}`;
  return clean || 'file';
}

/** Delete inbox message folders untouched for over a week. Returns the number deleted. */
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
      // gone or busy: another time
    }
  }
  return removed;
}
