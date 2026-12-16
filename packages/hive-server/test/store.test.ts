import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store';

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
