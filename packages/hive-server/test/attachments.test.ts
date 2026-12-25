import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkAttachmentUrl,
  cleanInbox,
  downloadAttachments,
  safeName,
  INBOX_KEEP_MS,
} from '../src/attachments';
import type { DeliveredMessage } from '../src/wire';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dis-hive-inbox-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const CDN = 'https://cdn.discordapp.com/attachments/1/2/';
const message = (
  attachments: Array<{ name: string; url: string; size?: number }>,
  id = '123',
): DeliveredMessage =>
  ({
    id,
    kind: 'human',
    author: 'a',
    channel: 'c',
    text: 't',
    attachments: attachments.map((a) => ({ size: 1, contentType: 'text/plain', ...a })),
  }) as unknown as DeliveredMessage;

const respond = (body: string | Buffer, init: ResponseInit = {}) =>
  new Response(body, { status: 200, ...init });

/** A response that serves its body in chunks and counts how much of it got read. */
function chunked(total: number, chunk = 64 * 1024, declared?: number) {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) return controller.close();
      const n = Math.min(chunk, total - sent);
      sent += n;
      controller.enqueue(new Uint8Array(n).fill(65));
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: declared === undefined ? {} : { 'content-length': String(declared) },
  });
  return { response, sent: () => sent };
}

describe('downloading attachments', () => {
  it('downloads from the Discord CDN into the message folder and returns the paths', async () => {
    const fetchMock = vi.fn(async () => respond('hello'));
    const text = await downloadAttachments(message([{ name: 'a.txt', url: `${CDN}a.txt` }]), root, {
      fetch: fetchMock as unknown as typeof fetch,
    });
    const path = join(root, '123', '1-a.txt');
    expect(readFileSync(path, 'utf8')).toBe('hello');
    expect(text).toContain(path);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('a URL not on the Discord CDN is never requested', async () => {
    const fetchMock = vi.fn();
    const bad = [
      'http://cdn.discordapp.com/a.txt',
      'https://evil.example.com/a.txt',
      'https://cdn.discordapp.com.evil.com/a.txt',
      'https://127.0.0.1/a.txt',
      'https://169.254.169.254/latest/meta-data',
      'https://user:pw@cdn.discordapp.com/a.txt',
      'https://cdn.discordapp.com:8443/a.txt',
      'file:///etc/passwd',
      'не адрес',
    ];
    const text = await downloadAttachments(
      message(bad.map((url, i) => ({ name: `f${i}`, url }))),
      root,
      { fetch: fetchMock as unknown as typeof fetch },
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(text.match(/download failed/g)).toHaveLength(bad.length);
    expect(readdirSync(join(root, '123'))).toEqual([]);
  });

  it('allowed hosts', () => {
    expect(checkAttachmentUrl('https://cdn.discordapp.com/a').hostname).toBe('cdn.discordapp.com');
    expect(checkAttachmentUrl('https://media.discordapp.net/a').hostname).toBe(
      'media.discordapp.net',
    );
  });

  it('size is measured by actual bytes: 1 KB declared, more arrived: abort, nothing on disk', async () => {
    const { response, sent } = chunked(10 * 1024 * 1024, 64 * 1024);
    const text = await downloadAttachments(
      message([{ name: 'big.bin', url: `${CDN}big.bin`, size: 1024 }]),
      root,
      { fetch: (async () => response) as typeof fetch, maxFileBytes: 1024 * 1024 },
    );
    expect(text).toMatch(/big\.bin: over 1 MB, not downloaded/);
    expect(readdirSync(join(root, '123'))).toEqual([]);
    // The body was not read in full: we stopped right past the limit.
    expect(sent()).toBeLessThan(3 * 1024 * 1024);
  });

  it('declared Content-Length above the limit: the body is not read', async () => {
    const { response, sent } = chunked(5 * 1024 * 1024, 64 * 1024, 5 * 1024 * 1024);
    const text = await downloadAttachments(message([{ name: 'x', url: `${CDN}x` }]), root, {
      fetch: (async () => response) as typeof fetch,
      maxFileBytes: 1024 * 1024,
    });
    expect(text).toMatch(/not downloaded/);
    expect(sent()).toBeLessThanOrEqual(64 * 1024);
  });

  it('total limit per message', async () => {
    const text = await downloadAttachments(
      message([1, 2, 3].map((i) => ({ name: `f${i}`, url: `${CDN}f${i}` }))),
      root,
      {
        fetch: (async () => respond(Buffer.alloc(600))) as typeof fetch,
        maxFileBytes: 1000,
        maxMessageBytes: 1000,
      },
    );
    expect(readdirSync(join(root, '123')).sort()).toEqual(['1-f1']);
    expect(text).toMatch(/f2: over/);
    expect(text).toMatch(/f3: over/);
  });

  it('a hung download is aborted on timeout', async () => {
    const hang = ((_url: URL, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    const text = await downloadAttachments(message([{ name: 'slow', url: `${CDN}slow` }]), root, {
      fetch: hang,
      timeoutMs: 50,
    });
    expect(text).toMatch(/slow: download failed \(timed out\)/);
  });

  it('a body that hangs halfway is also aborted on timeout, leaving nothing behind', async () => {
    const stalled = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(10).fill(66));
        },
      }),
    );
    const text = await downloadAttachments(message([{ name: 'half', url: `${CDN}half` }]), root, {
      fetch: (async () => stalled) as typeof fetch,
      timeoutMs: 80,
    });
    expect(text).toMatch(/half: download failed/);
    expect(readdirSync(join(root, '123'))).toEqual([]);
  });

  it('a redirect is not followed (it could leave the CDN)', async () => {
    const text = await downloadAttachments(message([{ name: 'r', url: `${CDN}r` }]), root, {
      fetch: (async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/' },
        })) as typeof fetch,
    });
    expect(text).toMatch(/r: download failed \(302\)/);
  });

  it('a failure on one file does not affect the others', async () => {
    let n = 0;
    const text = await downloadAttachments(
      message([
        { name: 'a', url: `${CDN}a` },
        { name: 'b', url: `${CDN}b` },
      ]),
      root,
      {
        fetch: (async () =>
          ++n === 1 ? respond('x', { status: 500 }) : respond('ok')) as typeof fetch,
      },
    );
    expect(text).toMatch(/a: download failed \(500\)/);
    expect(readFileSync(join(root, '123', '2-b'), 'utf8')).toBe('ok');
  });
});

describe('file names supplied by people', () => {
  it('do not escape the message folder', async () => {
    const names = [
      '../../../etc/passwd',
      '..',
      '.',
      '...',
      '/etc/cron.d/x',
      '..\\..\\Windows\\evil.exe',
      'C:\\Users\\x\\a.txt',
      '',
      'con.txt',
      'a/b/c.png',
      '.ssh',
    ];
    const text = await downloadAttachments(
      message(names.map((name, i) => ({ name, url: `${CDN}${i}` }))),
      root,
      { fetch: (async () => respond('data')) as typeof fetch },
    );
    expect(text.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(names.length);
    // Everything sits right in the message folder, nothing outside it.
    const files = readdirSync(join(root, '123'));
    expect(files).toHaveLength(names.length);
    expect(readdirSync(root)).toEqual(['123']);
    for (const file of files) expect(file).toMatch(/^\d+-[^/\\]+$/);
    expect(existsSync(join(root, '..', 'passwd'))).toBe(false);
  });

  it('a message id cannot lead out of inbox', async () => {
    await downloadAttachments(message([{ name: 'a', url: `${CDN}a` }], '../../x'), root, {
      fetch: (async () => respond('d')) as typeof fetch,
    });
    expect(readdirSync(root)).toEqual(['x']);
    await downloadAttachments(message([{ name: 'a', url: `${CDN}a` }], '///'), root, {
      fetch: (async () => respond('d')) as typeof fetch,
    });
    expect(readdirSync(root).sort()).toEqual(['message', 'x']);
  });

  it('safeName', () => {
    expect(safeName('../../a.txt')).toBe('a.txt');
    expect(safeName('..')).toBe('file');
    expect(safeName('NUL')).toBe('_NUL');
    expect(safeName('отчёт 1.pdf')).toBe('отчёт 1.pdf');
    expect(safeName('x'.repeat(500)).length).toBe(120);
    expect(safeName('a<b>:"|?*.txt')).toBe('a_b______.txt');
  });
});

describe('inbox cleanup', () => {
  it('removes folders older than a week, keeps fresh ones', () => {
    const now = Date.now();
    const make = (name: string, ageMs: number) => {
      const dir = join(root, name);
      mkdirSync(dir);
      writeFileSync(join(dir, 'f'), 'x');
      const at = new Date(now - ageMs);
      utimesSync(join(dir, 'f'), at, at);
      utimesSync(dir, at, at);
    };
    make('old', INBOX_KEEP_MS + 60_000);
    make('fresh', INBOX_KEEP_MS - 60_000);
    make('new', 0);
    expect(cleanInbox(root, now)).toBe(1);
    expect(readdirSync(root).sort()).toEqual(['fresh', 'new']);
  });

  it('a missing folder is not an error', () => {
    expect(cleanInbox(join(root, 'nope'))).toBe(0);
  });
});
