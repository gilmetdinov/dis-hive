import { describe, expect, it } from 'vitest';
import { agentNameSchema } from 'hive-server/wire';
import { assignAgentNames, sanitizeRole, sanitizeSeatName } from '../src/names.js';
import {
  DELIVERY_HINT,
  deliveryMarker,
  formatDelivery,
  formatStop,
  truncateReply,
} from '../src/format.js';
import { decideReadiness, screenShowsCompacting } from '../src/readiness.js';
import { parseSeats, type Seat } from '../src/seats.js';
import { ReplyGate } from '../src/gate.js';

const seat = (patch: Partial<Seat> = {}): Seat => ({
  id: 'dev-build@tl',
  runtime: 'claude-code',
  nodeKind: 'agent',
  lifecycleState: 'running',
  sessionStatus: 'running',
  needsAttention: false,
  activity: 'idle',
  ...patch,
});

describe('names', () => {
  it('seat id → agent name', () => {
    expect(sanitizeSeatName('orch-lead@tl')).toBe('orch-lead.tl');
    expect(sanitizeSeatName('Dev Build@TL')).toBe('dev.build.tl');
    expect(sanitizeSeatName('@@x')).toBe('seat-x');
  });
  it('the name passes the wire schema', () => {
    for (const s of ['orch-lead@tl', 'ДА@tl', 'a', 'x'.repeat(80) + '@tl']) {
      expect(agentNameSchema.safeParse(sanitizeSeatName(s)).success).toBe(true);
    }
  });
  it('collisions get a suffix', () => {
    const m = assignAgentNames(['a@tl', 'A@tl', 'a.tl']);
    expect([...m.values()]).toEqual(['a.tl', 'a.tl-2', 'a.tl-3']);
  });
  it('role', () => {
    expect(sanitizeRole('orch')).toBe('orch');
    expect(sanitizeRole('Ops Team!')).toBe('ops-team');
    expect(sanitizeRole('x')).toBeUndefined();
    expect(sanitizeRole(null)).toBeUndefined();
  });
});

describe('format', () => {
  it('delivery and stop', () => {
    expect(formatDelivery('Иван', '42', 'сделай\nдело')).toBe(
      `[from Discord, from Иван, msg 42] сделай\nдело${DELIVERY_HINT}`,
    );
    expect(formatStop('Иван')).toBe('🛑 STOP from Discord, from Иван: stop what you are doing');
  });
  it('server language appended to the hint, the rest unchanged', () => {
    const ru = formatDelivery('u', '1', 'x', 'ru');
    const en = formatDelivery('u', '1', 'x', 'en');
    expect(ru).toContain('Write to people in Russian (the server language).)');
    expect(en).toContain('Write to people in English (the server language).)');
    expect(en.startsWith('[from Discord, from u, msg 1] x')).toBe(true);
  });
  it('nickname and text are stripped of control characters', () => {
    const out = formatDelivery('a]\x1b[b', '1', 'x\x1b[31my');
    expect(out).not.toContain('\x1b');
    expect(out.startsWith('[from Discord, from a b, msg 1] ')).toBe(true);
  });
  it('the marker is found in the formatted text', () => {
    expect(formatDelivery('u', '77', 't')).toContain(deliveryMarker('77'));
  });
  it('truncation to 1800', () => {
    expect(truncateReply('  ok  ')).toBe('ok');
    const out = truncateReply('я'.repeat(5000));
    expect(out.length).toBe(1800);
    expect(out.endsWith('…')).toBe(true);
  });
});

describe('readiness', () => {
  it('states', () => {
    expect(decideReadiness(undefined, false)).toMatchObject({ state: 'dead', ready: false });
    expect(decideReadiness(seat({ lifecycleState: 'recoverable' }), false).ready).toBe(false);
    expect(decideReadiness(seat(), true)).toMatchObject({ state: 'compacting', ready: false });
    expect(decideReadiness(seat({ needsAttention: true }), false)).toMatchObject({
      state: 'prompt',
      ready: false,
    });
    expect(decideReadiness(seat({ activity: 'running' }), false)).toMatchObject({
      state: 'busy',
      ready: true,
    });
    expect(decideReadiness(seat(), false)).toMatchObject({ state: 'free', ready: true });
  });
  it('compaction from the screen', () => {
    expect(screenShowsCompacting('foo\n✻ Compacting conversation… (12s)\n')).toBe(true);
    expect(screenShowsCompacting('просто текст про compaction в коде\nready')).toBe(false);
    expect(screenShowsCompacting('Compacting conversation\n' + 'x\n'.repeat(20))).toBe(false);
  });
});

describe('parseSeats', () => {
  it('parsing rig ps nodes', () => {
    const seats = parseSeats([
      {
        canonicalSessionName: 'orch-lead@tl',
        podNamespace: 'orch',
        role: null,
        runtime: 'claude-code',
        lifecycleState: 'running',
        needsAttention: false,
        agentActivity: { state: 'running' },
        cwd: '/w',
        contextUsage: { transcriptPath: '/t.jsonl' },
      },
      { nope: 1 },
    ]);
    expect(seats).toHaveLength(1);
    expect(seats[0]).toMatchObject({
      id: 'orch-lead@tl',
      role: 'orch',
      activity: 'running',
      transcriptPath: '/t.jsonl',
    });
    expect(parseSeats({ entries: [{ canonicalSessionName: 'a@b' }] })).toHaveLength(1);
    expect(parseSeats('x')).toEqual([]);
  });
});

describe('ReplyGate', () => {
  const turn = { final: 'готово', interim: '', tools: 1, interrupted: false };
  it('a turn before our input is not mirrored', () => {
    const g = new ReplyGate();
    g.armed('5', 0);
    expect(g.feed({ inputs: [], turns: [turn] }, 1000)).toBeNull();
  });
  it('a turn after the marked input is returned once', () => {
    const g = new ReplyGate();
    g.armed('5', 0);
    expect(g.feed({ inputs: ['[from Discord, from u, msg 5] hi'], turns: [] }, 1000)).toBeNull();
    expect(g.feed({ inputs: [], turns: [turn] }, 2000)).toEqual({ replyTo: '5', turn });
    expect(g.active).toBe(false);
    expect(g.feed({ inputs: [], turns: [turn] }, 3000)).toBeNull();
  });
  it('outside the 30-minute window: silent', () => {
    const g = new ReplyGate();
    g.armed('5', 0);
    g.feed({ inputs: ['msg 5]'], turns: [] }, 1000);
    expect(g.feed({ inputs: [], turns: [turn] }, 31 * 60_000)).toBeNull();
    expect(g.active).toBe(false);
  });
  it('msg 5] is not confused with msg 15]', () => {
    const g = new ReplyGate();
    g.armed('5', 0);
    g.feed({ inputs: ['[x, msg 15] hi'], turns: [] }, 1);
    expect(g.feed({ inputs: [], turns: [turn] }, 2)).toBeNull();
  });
});
