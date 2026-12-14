import { describe, expect, it } from 'vitest';
import type { PermissionRecord } from 'core';
import {
  applyEvent,
  canGrantGo,
  createTask,
  gateToolUse,
  isMutatingTool,
  preamble,
  roundGuard,
  type GoActor,
  type GreenlightTask,
} from '../src/index';

const NOW = '2026-12-14T10:00:00Z';
const EXPIRED = '2026-12-14T09:00:00Z';

const perm = (overrides: Partial<PermissionRecord> = {}): PermissionRecord => ({
  personId: 'u1',
  guildId: 'g1',
  projectId: 'proj-x',
  capability: 'grant_go',
  grantedBy: 'owner',
  expiresAt: null,
  ...overrides,
});

const human = (via: GoActor['via'] = 'button'): GoActor => ({ kind: 'human', id: 'u1', via });
const lead = (overrides: Partial<Extract<GoActor, { kind: 'session' }>> = {}): GoActor => ({
  kind: 'session',
  id: 'session-lead',
  via: 'text',
  isLead: true,
  delegatedBy: 'u1',
  ...overrides,
});
const where = { guildId: 'g1', projectId: 'proj-x', now: NOW };

const discussing = (): GreenlightTask => createTask('task-1');

describe('автомат зелёного света (spec 7.6)', () => {
  it('начинает с обсуждения', () => {
    expect(discussing().state).toBe('discussing');
  });

  it('go переводит в исполнение и запоминает автора', () => {
    const task = applyEvent(discussing(), {
      type: 'go',
      by: 'u1',
      scope: 'all',
      via: 'button',
    });
    expect(task).toMatchObject({ state: 'executing', goBy: 'u1', goScope: 'all' });
  });

  it('итоговый ответ переводит в reported, промежуточный — нет', () => {
    const executing = applyEvent(discussing(), {
      type: 'go',
      by: 'u1',
      scope: 'all',
      via: 'button',
    });
    expect(applyEvent(executing, { type: 'agent_reply' }).state).toBe('executing');
    expect(applyEvent(executing, { type: 'agent_reply', final: true }).state).toBe('reported');
  });

  it('выход за рамки договорённости возвращает в обсуждение', () => {
    const executing = applyEvent(discussing(), {
      type: 'go',
      by: 'u1',
      scope: 'subtask',
      via: 'button',
    });
    expect(applyEvent(executing, { type: 'scope_exceeded' }).state).toBe('discussing');
  });

  it('стоп переводит в паузу и фиксирует автора', () => {
    expect(applyEvent(discussing(), { type: 'stop', by: 'u1' })).toMatchObject({
      state: 'paused',
      pausedBy: 'u1',
    });
  });

  it('go не снимает паузу: kill switch снимается только resume (spec 9.2)', () => {
    const paused = applyEvent(discussing(), { type: 'stop' });
    for (const via of ['button', 'text', 'voice'] as const) {
      expect(applyEvent(paused, { type: 'go', by: 'u1', scope: 'all', via }).state).toBe('paused');
    }
  });

  it('resume возвращает в обсуждение без авто-рестарта исполнения', () => {
    const executing = applyEvent(discussing(), {
      type: 'go',
      by: 'u1',
      scope: 'all',
      via: 'button',
    });
    const paused = applyEvent(executing, { type: 'stop', by: 'u2' });
    const resumed = applyEvent(paused, { type: 'resume', by: 'u3' });
    expect(resumed).toMatchObject({ state: 'discussing', pausedBy: undefined });
    expect(applyEvent(resumed, { type: 'go', by: 'u1', scope: 'all', via: 'button' }).state).toBe(
      'executing',
    );
  });

  it('стоп не воскрешает отменённую или отчитавшуюся задачу', () => {
    for (const state of ['canceled', 'reported'] as const) {
      expect(applyEvent({ ...discussing(), state }, { type: 'stop', by: 'u1' }).state).toBe(state);
    }
  });

  it('go не перезапускает отменённую или отчитавшуюся задачу', () => {
    const reported = applyEvent(
      applyEvent(discussing(), { type: 'go', by: 'u1', scope: 'all', via: 'button' }),
      { type: 'agent_reply', final: true },
    );
    const goEvent = {
      type: 'go' as const,
      by: 'u1',
      scope: 'all' as const,
      via: 'button' as const,
    };
    expect(applyEvent(reported, goEvent).state).toBe('reported');
    expect(applyEvent({ ...reported, state: 'canceled' }, goEvent).state).toBe('canceled');
  });

  it('G3: раунды считаются и эскалация включается на лимите', () => {
    let task = discussing();
    for (let round = 0; round < 4; round += 1) {
      task = applyEvent(task, { type: 'round_tick' }, { roundLimit: 5 });
      expect(task.escalated).toBe(false);
    }
    task = applyEvent(task, { type: 'round_tick' }, { roundLimit: 5 });
    expect(task.rounds).toBe(5);
    expect(task.escalated).toBe(true);
  });

  it('раунды не растут вне обсуждения', () => {
    const executing = applyEvent(discussing(), {
      type: 'go',
      by: 'u1',
      scope: 'all',
      via: 'button',
    });
    expect(applyEvent(executing, { type: 'round_tick' }).rounds).toBe(0);
  });

  it('deliver и agent_reply в обсуждении не меняют состояние', () => {
    expect(applyEvent(discussing(), { type: 'deliver' }).state).toBe('discussing');
    expect(applyEvent(discussing(), { type: 'agent_reply' }).state).toBe('discussing');
  });
});

describe('canGrantGo (spec 7.6, G2)', () => {
  it('человек с grant_go даёт зелёный свет', () => {
    expect(canGrantGo(human(), [perm()], { ...where, risk: 'high' })).toEqual({ ok: true });
  });

  it('без права grant_go — отказ', () => {
    expect(canGrantGo(human(), [], where)).toEqual({ ok: false, reason: 'no_grant_go' });
  });

  it('истёкшее право не действует', () => {
    expect(canGrantGo(human(), [perm({ expiresAt: EXPIRED })], where)).toEqual({
      ok: false,
      reason: 'no_grant_go',
    });
  });

  it('grant_go в другом проекте или на другом сервере не действует (ревью P1.3)', () => {
    expect(canGrantGo(human(), [perm({ projectId: 'proj-y' })], where)).toEqual({
      ok: false,
      reason: 'no_grant_go',
    });
    expect(canGrantGo(human(), [perm({ guildId: 'g2' })], where)).toEqual({
      ok: false,
      reason: 'no_grant_go',
    });
  });

  it('сессия-лид с делегированным grant_go может дать зелёный свет', () => {
    expect(canGrantGo(lead(), [perm()], where)).toEqual({ ok: true });
  });

  it('сессия-лид без делегирования или с отозванным правом делегата — отказ', () => {
    expect(canGrantGo(lead({ delegatedBy: undefined }), [perm()], where)).toEqual({
      ok: false,
      reason: 'need_session_grant',
    });
    expect(canGrantGo(lead(), [perm({ expiresAt: EXPIRED })], where)).toEqual({
      ok: false,
      reason: 'no_grant_go',
    });
  });

  it('сессия без роли лида не даёт зелёный свет, даже с правом', () => {
    expect(canGrantGo(lead({ isLead: false }), [perm()], where)).toEqual({
      ok: false,
      reason: 'need_session_grant',
    });
  });

  it('голосовое «погнали» не даёт go для high-риска', () => {
    expect(canGrantGo(human('voice'), [perm()], { ...where, risk: 'high' })).toEqual({
      ok: false,
      reason: 'voice_high_risk',
    });
  });

  it('голосом можно дать go для обычной задачи', () => {
    expect(canGrantGo(human('voice'), [perm()], { ...where, risk: 'medium' })).toEqual({
      ok: true,
    });
  });
});

describe('preamble (spec 7.6)', () => {
  it('в обсуждении даёт текст на ru и en', () => {
    expect(preamble('discussing', 'ru')).toContain('Идёт обсуждение');
    expect(preamble('discussing', 'en')).toContain('This is a discussion');
  });

  it('в исполнении и после не нужна', () => {
    for (const state of ['go', 'executing', 'reported', 'paused', 'canceled'] as const) {
      expect(preamble(state, 'ru')).toBeNull();
    }
  });
});

describe('isMutatingTool (spec 7.6, G1)', () => {
  const cases: Array<[string, unknown, boolean]> = [
    ['Write', { file_path: '/tmp/a' }, true],
    ['Edit', { file_path: '/tmp/a' }, true],
    ['MultiEdit', {}, true],
    ['NotebookEdit', {}, true],
    ['apply_patch', {}, true],
    ['Read', { file_path: '/tmp/a' }, false],
    ['Glob', { pattern: '**/*.ts' }, false],
    ['Grep', { pattern: 'foo' }, false],
    ['WebFetch', { url: 'https://example.test' }, false],
    ['WebSearch', { query: 'x' }, false],
    ['TodoWrite', {}, false],
    ['Bash', { command: 'ls -la' }, false],
    ['Bash', { command: 'cat package.json' }, false],
    ['Bash', { command: 'git status' }, false],
    ['Bash', { command: 'git diff --stat' }, false],
    ['Bash', { command: 'git push origin main' }, true],
    ['Bash', { command: 'git commit -m x' }, true],
    ['Bash', { command: 'pnpm install' }, true],
    ['Bash', { command: 'rm -rf build' }, true],
    ['Bash', { command: 'ls && rm -rf build' }, true],
    ['Bash', { command: 'cat a.txt | grep x' }, false],
    ['Bash', { command: 'cd src && git branch -a' }, false],
    ['Bash', { command: 'find . -name "*.ts"' }, false],
    ['Bash', { command: 'git remote -v' }, false],
    // Обходы из ревью (P1.1): перенаправления, перевод строки, подстановки, фон.
    ['Bash', { command: 'echo pwned > ~/.bashrc' }, true],
    ['Bash', { command: 'cat a >> b' }, true],
    ['Bash', { command: 'ls\nrm -rf src' }, true],
    ['Bash', { command: 'echo $(rm -rf src)' }, true],
    ['Bash', { command: 'echo `rm -rf src`' }, true],
    ['Bash', { command: 'ls & rm -rf src' }, true],
    ['Bash', { command: 'cat <<EOF' }, true],
    ['Bash', { command: 'find . -name "*.ts" -delete' }, true],
    ['Bash', { command: 'find . -exec rm {} ;' }, true],
    ['Bash', { command: 'git branch -D main' }, true],
    ['Bash', { command: 'git branch feature' }, true],
    ['Bash', { command: 'git remote add x y' }, true],
    ['Bash', { command: 'git diff --output=patch.diff' }, true],
    ['Bash', { command: 'git -c core.pager=sh status' }, true],
    ['Bash', { command: 'sort -o out.txt in.txt' }, true],
    ['Bash', { command: 'uniq in.txt out.txt' }, true],
    ['Bash', { command: 'rg --pre ./run.sh foo' }, true],
    ['Bash', { command: 'date -s 10:00' }, true],
    ['Bash', { command: 'FOO=1 ls' }, true],
    ['Bash', { command: 'ls | tee out' }, true],
    ['Bash', {}, true],
    ['mcp__github__create_issue', {}, true],
    ['mcp__github__list_issues', {}, false],
    ['mcp__server__read_file', {}, false],
    ['mcp__server__deploy', {}, true],
    ['UnknownTool', {}, true],
  ];

  it.each(cases)('%s %j → mutating=%s', (tool, input, expected) => {
    expect(isMutatingTool(tool, input)).toBe(expected);
  });

  it('покрывает больше 20 примеров', () => {
    expect(cases.length).toBeGreaterThan(20);
  });
});

describe('roundGuard (spec 7.6, G3)', () => {
  it('до лимита продолжает', () => {
    expect(roundGuard({ rounds: 2, limit: 5 })).toEqual({ decision: 'continue' });
  });

  it('на лимите и после — эскалация', () => {
    expect(roundGuard({ rounds: 5, limit: 5 })).toEqual({ decision: 'escalate', reason: 'rounds' });
    expect(roundGuard({ rounds: 7, limit: 5 })).toEqual({ decision: 'escalate', reason: 'rounds' });
  });

  it('явное разногласие эскалирует сразу', () => {
    expect(roundGuard({ rounds: 1, limit: 5, disagreement: true })).toEqual({
      decision: 'escalate',
      reason: 'disagreement',
    });
  });
});

describe('gateToolUse (spec 7.6, G1)', () => {
  it('strict: в обсуждении правка файлов блокируется с сообщением агенту', () => {
    expect(gateToolUse('strict', 'discussing', 'Edit', { file_path: '/tmp/a' })).toEqual({
      allow: false,
      message: 'жди зелёного света',
    });
  });

  it('strict: чтение в обсуждении разрешено', () => {
    expect(gateToolUse('strict', 'discussing', 'Read', { file_path: '/tmp/a' })).toEqual({
      allow: true,
    });
  });

  it('strict: изменяющий shell блокируется, чтение — нет', () => {
    expect(gateToolUse('strict', 'discussing', 'Bash', { command: 'rm -rf build' }).allow).toBe(
      false,
    );
    expect(gateToolUse('strict', 'discussing', 'Bash', { command: 'git log' }).allow).toBe(true);
  });

  it('strict: после зелёного света правки разрешены', () => {
    expect(gateToolUse('strict', 'executing', 'Edit', { file_path: '/tmp/a' }).allow).toBe(true);
  });

  it('soft и off не блокируют', () => {
    expect(gateToolUse('soft', 'discussing', 'Edit', {}).allow).toBe(true);
    expect(gateToolUse('off', 'discussing', 'Bash', { command: 'rm -rf x' }).allow).toBe(true);
  });

  it('пауза и отмена блокируют изменения в любом режиме, чтение остаётся (ревью P1.2)', () => {
    for (const mode of ['strict', 'soft', 'off'] as const) {
      for (const state of ['paused', 'canceled'] as const) {
        expect(gateToolUse(mode, state, 'Edit', {})).toEqual({
          allow: false,
          message: 'задача остановлена',
        });
        expect(gateToolUse(mode, state, 'Bash', { command: 'rm -rf x' }).allow).toBe(false);
        expect(gateToolUse(mode, state, 'Read', { file_path: '/tmp/a' }).allow).toBe(true);
      }
    }
  });

  it('strict: после отчёта новые изменения снова ждут зелёного света', () => {
    expect(gateToolUse('strict', 'reported', 'Edit', {}).allow).toBe(false);
  });
});
