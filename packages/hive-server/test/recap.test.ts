import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clearTask,
  readPending,
  recalledLanguage,
  recapHook,
  recapText,
  redact,
  rememberLanguage,
  trackTask,
} from '../src/recap';
import {
  AUTOCOMPACT_DEFAULT,
  agentSettings,
  autoCompactWindow,
  codexCompactLimit,
  newSession,
  refreshedSession,
  sessionCommand,
  writeRegistry,
  type ManagedSession,
} from '../src/sessions';

const self = { command: '/usr/bin/node', args: ["/opt/it's/dis-hive-mcp.mjs"] };

const dep = (patch: Partial<ManagedSession> = {}): ManagedSession => ({
  ...newSession({
    project: 'demo',
    name: 'combat-1',
    role: 'combat',
    dept: 'combat',
    model: 'sonnet',
    cwd: '/tmp/x',
    env: { DISHIVE_AGENT: 'combat-1', DISHIVE_TOKEN: 'super-secret-token-value' },
    brief: 'Сделай боёвку: удар, блок, перекат.',
  }),
  ...patch,
});

describe('autocompaction threshold', () => {
  it('400000 by default, a custom one only as an integer from 100000', () => {
    expect(autoCompactWindow(undefined)).toBe(AUTOCOMPACT_DEFAULT);
    expect(autoCompactWindow(250_000)).toBe(250_000);
    expect(autoCompactWindow(99_999)).toBe(AUTOCOMPACT_DEFAULT);
    expect(autoCompactWindow('300000')).toBe(AUTOCOMPACT_DEFAULT);
    expect(autoCompactWindow(1.5e5 + 0.5)).toBe(AUTOCOMPACT_DEFAULT);
  });

  it('the Claude command carries --autocompact for a new launch and for resume', () => {
    for (const mode of [{ kind: 'new' }, { kind: 'resume' }] as const) {
      const cmd = sessionCommand(dep(), mode, 'привет');
      expect(cmd[cmd.indexOf('--autocompact') + 1]).toBe('400000');
    }
    const own = sessionCommand(dep({ autoCompact: 250_000 }), { kind: 'resume' }, 'привет');
    expect(own[own.indexOf('--autocompact') + 1]).toBe('250000');
    expect(own.at(-1)).toBe('привет');
  });

  it("Codex: the threshold is passed only if it is below the model's", () => {
    const home = mkdtempSync(join(tmpdir(), 'dh-codex-'));
    mkdirSync(join(home, '.codex'));
    writeFileSync(
      join(home, '.codex', 'models_cache.json'),
      JSON.stringify({ models: [{ slug: 'gpt-x', context_window: 272_000 }] }),
    );
    writeFileSync(join(home, '.codex', 'config.toml'), 'model = "gpt-x"\n');
    const codex = (patch: Partial<ManagedSession>) =>
      dep({ harness: 'codex', model: 'gpt-x', ...patch });
    expect(codexCompactLimit(codex({}), home)).toBeUndefined();
    expect(codexCompactLimit(codex({ autoCompact: 200_000 }), home)).toBe(200_000);
    expect(codexCompactLimit(codex({ model: '', autoCompact: 150_000 }), home)).toBe(150_000);
    expect(codexCompactLimit(codex({ model: 'unknown', autoCompact: 150_000 }), home)).toBe(
      undefined,
    );
  });
});

describe('session --settings', () => {
  it('status line and a SessionStart hook with the compact matcher', () => {
    const settings = JSON.parse(agentSettings(self)) as {
      statusLine: { command: string };
      hooks: {
        SessionStart: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>;
      };
    };
    expect(settings.statusLine.command).toContain('--statusline');
    const [group] = settings.hooks.SessionStart;
    expect(group?.matcher).toBe('compact');
    expect(group?.hooks[0]?.type).toBe('command');
    expect(group?.hooks[0]?.command).toBe(
      `'/usr/bin/node' '/opt/it'\\''s/dis-hive-mcp.mjs' '--recap'`,
    );
  });

  it('an old record gets settings and threshold back on restart; Codex goes without them', () => {
    const old = dep({ settings: '{"statusLine":{}}' });
    const next = refreshedSession(old, self, 300_000);
    expect(next.settings).toBe(agentSettings(self));
    expect(next.autoCompact).toBe(300_000);
    expect(refreshedSession(dep({ harness: 'codex' }), self).settings).toBeUndefined();
  });
});

describe('recap after compaction', () => {
  it('department member: name, project, role, brief, where to reply', () => {
    const text = recapText(dep(), []);
    expect(text).toContain('the dis-hive agent "combat-1" of project demo');
    expect(text).toContain('a member of the department "combat"');
    expect(text).toContain('Сделай боёвку: удар, блок, перекат.');
    expect(text).toContain('mcp__dis-hive__discord_post');
    expect(text).toContain('The plugin remembers no unanswered assignments.');
  });

  it('lead and the plugin channel', () => {
    const lead = dep({ name: 'lead', role: 'lead', dept: undefined, lead: true, brief: undefined });
    delete (lead as { dept?: string }).dept;
    const text = recapText({ ...lead, channel: 'plugin:dis-hive@dis-hive' }, []);
    expect(text).toContain('lead agent of the project');
    expect(text).toContain('mcp__plugin_dis-hive_dis-hive__discord_post');
    expect(text).toContain('There was no task at launch');
  });

  it('an old-format record without lead: role lead with no department means the lead', () => {
    const old = dep({ role: 'lead' });
    delete (old as { dept?: string }).dept;
    expect(recapText(old, [])).toContain('lead agent of the project');
  });

  it('the recap names the server language when known', () => {
    expect(recapText(dep(), [], 'ru')).toContain('in Russian');
    expect(recapText(dep(), [], 'en')).toContain('in English');
    expect(recapText(dep(), [])).toContain('server language');
  });

  it('the server language is saved on disk for the hook', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dis-hive-lang-')), 'language');
    expect(recalledLanguage(file)).toBeUndefined();
    rememberLanguage('en', file);
    expect(recalledLanguage(file)).toBe('en');
    rememberLanguage('ru', file);
    expect(recalledLanguage(file)).toBe('ru');
  });

  it('tokens and secrets do not get into the recap', () => {
    const text = recapText(
      dep({
        brief:
          'Ключ ghp_abcdefghijklmnopqrstuvwxyz0123 и DISHIVE_TOKEN=abc123secret, Bearer abcdefghijklmnop12345',
      }),
      [
        {
          id: '1',
          from: 'owner',
          kind: 'human',
          channel: 'dev',
          text: 'password: hunter2hunter2',
          at: 1,
        },
      ],
    );
    expect(text).not.toContain('ghp_abc');
    expect(text).not.toContain('abc123secret');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('super-secret-token-value');
    expect(redact('обычный текст про token budget')).toBe('обычный текст про token budget');
  });

  it('assignments: tracked, cleared by a reply and by a message to the author', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dh-pending-'));
    const task = (id: string, from: string) => ({
      id,
      from,
      kind: 'human' as const,
      channel: 'dev',
      text: `задача ${id}`,
      at: 1,
    });
    trackTask('s1', task('a', 'owner'), dir);
    trackTask('s1', task('b', 'lead'), dir);
    trackTask('s2', task('c', 'owner'), dir);
    expect(readPending('s1', dir).map((t) => t.id)).toEqual(['a', 'b']);
    clearTask('s1', { id: 'a' }, dir);
    expect(readPending('s1', dir).map((t) => t.id)).toEqual(['b']);
    clearTask('s1', { from: 'lead' }, dir);
    expect(readPending('s1', dir)).toEqual([]);
    expect(readPending('s2', dir)).toHaveLength(1);
    for (let n = 0; n < 8; n += 1) trackTask('s3', task(`t${n}`, 'owner'), dir);
    expect(readPending('s3', dir)).toHaveLength(5);
    expect(recapText(dep(), readPending('s2', dir))).toContain('id c, #dev: задача c');
  });
});

describe('the --recap hook', () => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), 'dh-recap-'));
    const registry = join(root, 'departments.json');
    const mine = dep({ sessionId: 'sid-1' });
    writeRegistry([mine, dep({ name: 'other', sessionId: 'sid-2', brief: 'чужое' })], registry);
    return { root, registry };
  };
  const context = (out: string) =>
    (
      JSON.parse(out) as {
        hookSpecificOutput: { hookEventName: string; additionalContext: string };
      }
    ).hookSpecificOutput;

  it('finds its session by DISHIVE_SESSION_ID and returns additionalContext', () => {
    const { root, registry } = setup();
    trackTask(
      'sid-1',
      { id: '77', from: 'owner', kind: 'human', channel: 'dev', text: 'почини перекат', at: 1 },
      join(root, 'pending'),
    );
    const out = context(
      recapHook(
        '{"source":"compact"}',
        { DISHIVE_SESSION_ID: 'sid-1' },
        registry,
        join(root, 'pending'),
      ),
    );
    expect(out.hookEventName).toBe('SessionStart');
    expect(out.additionalContext).toContain('Сделай боёвку');
    expect(out.additionalContext).not.toContain('чужое');
    expect(out.additionalContext).toContain('почини перекат');
  });

  it('without DISHIVE_SESSION_ID: by the event session_id, then by agent name', () => {
    const { root, registry } = setup();
    const pending = join(root, 'pending');
    expect(
      context(recapHook('{"session_id":"sid-2"}', {}, registry, pending)).additionalContext,
    ).toContain('чужое');
    expect(
      context(recapHook('не json', { DISHIVE_AGENT: 'other' }, registry, pending))
        .additionalContext,
    ).toContain('чужое');
  });

  it('unknown session and empty registry: empty output, no errors', () => {
    const { root, registry } = setup();
    expect(recapHook('{}', { DISHIVE_SESSION_ID: 'нет' }, registry, root)).toBe('');
    expect(recapHook('', {}, join(root, 'нет.json'), root)).toBe('');
  });
});
