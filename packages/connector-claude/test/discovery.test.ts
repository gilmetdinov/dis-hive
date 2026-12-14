import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { discoverClaudeSessions, decodeProjectDir } from '../src/index';

const fixtures = fileURLToPath(new URL('../../../fixtures/claude-projects', import.meta.url));

describe('discoverClaudeSessions (spec 6.9, F13)', () => {
  it('находит сессии в трёх проектах', () => {
    const sessions = discoverClaudeSessions(fixtures, { projectId: 'proj-x' });
    expect(sessions.length).toBeGreaterThanOrEqual(5);
    expect(new Set(sessions.map((session) => session.cwd))).toEqual(
      new Set(['/home/user/code/api', '/home/user/code/web', '/home/user/code/infra']),
    );
  });

  it('собирает id, ход, cwd и заголовок из транскрипта', () => {
    const sessions = discoverClaudeSessions(fixtures, { projectId: 'proj-x' });
    const session = sessions.find((candidate) => candidate.id.startsWith('11111111'));
    expect(session).toMatchObject({
      kind: 'claude',
      projectId: 'proj-x',
      cwd: '/home/user/code/api',
      title: 'Разберись с лимитами API',
      state: 'closed',
      turns: 2,
    });
    expect(session?.transcriptPath.endsWith('11111111-1111-4111-8111-111111111111.jsonl')).toBe(
      true,
    );
  });

  it('не считает tool_result ходом', () => {
    const sessions = discoverClaudeSessions(fixtures, { projectId: 'proj-x' });
    expect(sessions.find((session) => session.id.startsWith('11111111'))?.turns).toBe(2);
  });

  it('обрезает заголовок до 80 символов', () => {
    const sessions = discoverClaudeSessions(fixtures, { projectId: 'proj-x' });
    const session = sessions.find((candidate) => candidate.id.startsWith('33333333'));
    expect(session?.title.length).toBeLessThanOrEqual(80);
    expect(session?.title.startsWith('Сверстай экран настроек')).toBe(true);
  });

  it('пропускает битые строки, но отдаёт сессию', () => {
    const sessions = discoverClaudeSessions(fixtures, { projectId: 'proj-x' });
    const session = sessions.find((candidate) => candidate.id.startsWith('55555555'));
    expect(session).toMatchObject({ title: 'Настрой staging', turns: 1 });
  });

  it('восстанавливает cwd из имени каталога, если в транскрипте его нет', () => {
    const sessions = discoverClaudeSessions(fixtures, { projectId: 'proj-x' });
    const session = sessions.find((candidate) => candidate.id.startsWith('55555555'));
    expect(session?.cwd).toBe('/home/user/code/infra');
  });

  it('игнорирует не-jsonl файлы', () => {
    const sessions = discoverClaudeSessions(fixtures, { projectId: 'proj-x' });
    expect(sessions.some((session) => session.id.includes('not-a-session'))).toBe(false);
    expect(sessions.some((session) => session.id.includes('.DS_Store'))).toBe(false);
  });

  it('сортирует по времени последнего изменения (новые первыми)', () => {
    const sessions = discoverClaudeSessions(fixtures, { projectId: 'proj-x' });
    const times = sessions.map((session) => session.updatedAt);
    expect([...times].sort((a, b) => b.localeCompare(a))).toEqual(times);
  });

  it('пустой каталог и несуществующий каталог дают пустой список', () => {
    const empty = mkdtempSync(join(tmpdir(), 'claude-empty-'));
    expect(discoverClaudeSessions(empty, { projectId: 'proj-x' })).toEqual([]);
    expect(discoverClaudeSessions(join(empty, 'missing'), { projectId: 'proj-x' })).toEqual([]);
  });

  it('отдаёт сессию из одних битых строк с заголовком-id', () => {
    const root = mkdtempSync(join(tmpdir(), 'claude-broken-'));
    const project = join(root, '-tmp-project');
    mkdirSync(project);
    writeFileSync(
      join(project, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl'),
      '{битый\n{ещё битый',
    );
    const [session] = discoverClaudeSessions(root, { projectId: 'proj-x' });
    expect(session).toMatchObject({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      title: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      turns: 0,
      cwd: '/tmp/project',
    });
  });

  it('позволяет передать свои capabilities', () => {
    const capabilities = {
      deliverLive: 'enforced' as const,
      resumeClosed: 'enforced' as const,
      discoverSessions: 'enforced' as const,
      events: 'enforced' as const,
      askUser: 'enforced' as const,
      approveTool: 'enforced' as const,
      stop: 'enforced' as const,
      usage: 'display_only' as const,
      spawnGate: 'enforced' as const,
    };
    const [session] = discoverClaudeSessions(fixtures, { projectId: 'p', capabilities });
    expect(session?.capabilities.deliverLive).toBe('enforced');
  });

  it('decodeProjectDir разворачивает закодированный путь', () => {
    expect(decodeProjectDir('-home-user-code-api')).toBe('/home/user/code/api');
    expect(decodeProjectDir('plain')).toBe('plain');
  });
});
