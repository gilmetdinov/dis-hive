import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { LockTimeoutError, withFileLock } from '../src/state-file';
import { STORE_VERSION, Store, StoreError } from '../src/store';

const file = () => join(mkdtempSync(join(tmpdir(), 'dis-hive-store-')), 'hub.json');
const saved = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as { language?: string };

describe('язык сервера по умолчанию', () => {
  it('новая установка (нет hub.json) — английский, и он запоминается', () => {
    const path = file();
    const store = new Store(path);
    expect(store.language()).toBe('en');
    expect(store.initLanguage()).toBe('en');
    expect(saved(path).language).toBe('en');
  });

  it('hub.json без проектов — английский', () => {
    const path = file();
    writeFileSync(path, JSON.stringify({ invites: [] }));
    expect(new Store(path).language()).toBe('en');
  });

  it('старая установка: в файле есть проекты, поля языка нет — русский', () => {
    const path = file();
    writeFileSync(path, JSON.stringify({ invites: [], projects: ['demo'] }));
    const store = new Store(path);
    expect(store.language()).toBe('ru');
    expect(store.initLanguage()).toBe('ru');
    expect(saved(path).language).toBe('ru');
  });

  it('старая установка, проекты которой шли аргументами: есть приглашения — тоже русский', () => {
    const path = file();
    const store = new Store(path);
    writeFileSync(
      path,
      JSON.stringify({
        invites: [
          {
            hash: 'h',
            userId: 'u',
            userName: 'n',
            project: 'demo',
            role: 'owner',
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
      }),
    );
    expect(store.language()).toBe('ru');
  });

  it('первый проект и первое приглашение не превращают новую установку в старую', () => {
    const path = file();
    const store = new Store(path);
    store.addProject('first');
    expect(store.language()).toBe('en');
    const other = new Store(file());
    other.issue({ userId: 'u', userName: 'n', project: 'p', role: 'owner' });
    expect(other.language()).toBe('en');
  });

  it('выбранный язык сохраняется и переживает перезапуск; поле важнее догадки', () => {
    const path = file();
    writeFileSync(path, JSON.stringify({ invites: [], projects: ['demo'] }));
    new Store(path).setLanguage('en');
    expect(new Store(path).language()).toBe('en');
    new Store(path).setLanguage('ru');
    expect(new Store(path).language()).toBe('ru');
  });

  it('пустой файл, но Hub запущен с проектами в аргументах — прежняя установка, русский', () => {
    const path = file();
    writeFileSync(path, JSON.stringify({ invites: [] }));
    expect(new Store(path).initLanguage(true)).toBe('ru');
    expect(new Store(path).language()).toBe('ru');
  });

  it('неизвестное значение в файле не ломает: считается как отсутствующее', () => {
    const path = file();
    writeFileSync(path, JSON.stringify({ invites: [], projects: ['demo'], language: 'de' }));
    expect(new Store(path).language()).toBe('ru');
  });
});

describe('файл hub.json: блокировка, повреждение, версия', () => {
  const writer = fileURLToPath(new URL('./support/store-writer.ts', import.meta.url));
  const run = (path: string, label: string, count: number) =>
    new Promise<number>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', writer, path, label, String(count)],
        {
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      );
      let errors = '';
      child.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString()));
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve(code) : reject(new Error(errors))));
    });

  it('два процесса одновременно пишут — ничего не теряется', async () => {
    const path = file();
    const hub = new Store(path);
    hub.setLanguage('ru');
    await Promise.all([run(path, 'a', 40), run(path, 'b', 40)]);
    const store = new Store(path);
    expect(store.allInvites()).toHaveLength(80);
    expect(store.projects()).toHaveLength(80);
    expect(store.language()).toBe('ru');
    expect(readdirSync(dirname(path)).filter((f) => !f.startsWith('hub.json'))).toEqual([]);
    expect(readdirSync(dirname(path)).sort()).toEqual(['hub.json']);
  }, 60_000);

  it('блокировка умершего процесса снимается, живую чужую — ждём и сдаёмся с понятной ошибкой', async () => {
    const path = file();
    const dead = spawn(process.execPath, ['-e', '']);
    const pid = dead.pid!;
    await new Promise((resolve) => dead.on('exit', resolve));
    writeFileSync(
      `${path}.lock`,
      JSON.stringify({ pid, host: hostname(), at: Date.now(), token: 'old' }),
    );
    const events: string[] = [];
    const store = new Store(path, { log: (event) => events.push(event) });
    store.setLanguage('en');
    expect(store.language()).toBe('en');
    expect(events).toContain('state_lock_broken');
    expect(existsSync(`${path}.lock`)).toBe(false);

    // Слишком старая блокировка с чужого хоста — брошена.
    writeFileSync(
      `${path}.lock`,
      JSON.stringify({ pid: 1, host: 'elsewhere', at: Date.now() - 120_000, token: 'x' }),
    );
    store.addProject('demo');
    expect(store.projects()).toEqual(['demo']);

    // Живая свежая блокировка (наш же процесс) — не снимается, по сроку ожидания — ошибка.
    writeFileSync(
      `${path}.lock`,
      JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now(), token: 'live' }),
    );
    expect(() => withFileLock(path, () => 1, { timeoutMs: 150 })).toThrow(LockTimeoutError);
    expect(existsSync(`${path}.lock`)).toBe(true);
  });

  it('повреждённый файл: не затирается, копия рядом, громкая ошибка', () => {
    const path = file();
    writeFileSync(path, '{"invites": [');
    const events: string[] = [];
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(() => new Store(path, { log: (event) => events.push(event) })).toThrow(StoreError);
      expect(readFileSync(path, 'utf8')).toBe('{"invites": [');
      const copies = readdirSync(dirname(path)).filter((f) => f.startsWith('hub.json.corrupt-'));
      expect(copies).toHaveLength(1);
      expect(readFileSync(join(dirname(path), copies[0]!), 'utf8')).toBe('{"invites": [');
      expect(events).toContain('state_corrupt');
      expect(errors).toHaveBeenCalled();
      // Не тот тип у известного поля — тоже повреждение.
      writeFileSync(path, JSON.stringify({ invites: {} }));
      expect(() => new Store(path)).toThrow(StoreError);
    } finally {
      errors.mockRestore();
    }
  });

  it('старый hub.json (без версии) читается без потерь, при записи получает версию', () => {
    const path = file();
    const legacy = {
      invites: [
        {
          hash: 'h1',
          userId: 'u1',
          userName: 'n',
          project: 'demo',
          role: 'owner',
          createdAt: '2026-01-01T00:00:00Z',
        },
      ],
      leads: { demo: 'lead' },
      projects: ['demo'],
      shareUsage: { u1: true },
      somethingNew: { keep: 'me' },
    };
    writeFileSync(path, JSON.stringify(legacy));
    const store = new Store(path);
    expect(store.members('demo')).toHaveLength(1);
    expect(store.lead('demo')).toBe('lead');
    expect(store.language()).toBe('ru');
    store.setShareUsage('u2', false);
    const after = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    expect(after).toMatchObject({
      ...legacy,
      v: STORE_VERSION,
      shareUsage: { u1: true, u2: false },
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('файл более новой версии: понятная ошибка, файл не тронут', () => {
    const path = file();
    const text = JSON.stringify({ v: STORE_VERSION + 1, invites: [] });
    writeFileSync(path, text);
    expect(() => new Store(path, { log: () => undefined })).toThrow(StoreError);
    expect(readFileSync(path, 'utf8')).toBe(text);
  });
});
