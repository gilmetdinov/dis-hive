import { describe, expect, it } from 'vitest';
import { OFFICE_CALM_MS, officeDue, sessionsUrgent, statusUrgent } from '../src/pacing';

describe('when to redraw the office board', () => {
  const now = 1_000_000;

  it('an ordinary change: no sooner than 15 s after the last edit', () => {
    expect(officeDue({ now, editedAt: now - 2000 })).toBe(now - 2000 + OFFICE_CALM_MS);
    expect(officeDue({ now, editedAt: now - 60_000 })).toBe(now);
    expect(officeDue({ now })).toBe(now);
  });

  it('urgent: at once, with a delay if one was asked for', () => {
    expect(officeDue({ now, editedAt: now - 500, delay: 0 })).toBe(now);
    expect(officeDue({ now, editedAt: now - 500, delay: 1000 })).toBe(now + 1000);
  });

  it('urgent overtakes an armed ordinary one; ordinary does not postpone urgent', () => {
    const calm = now - 2000 + OFFICE_CALM_MS;
    expect(officeDue({ now, editedAt: now - 2000, pending: calm, delay: 0 })).toBe(now);
    expect(officeDue({ now, editedAt: now - 2000, pending: now + 100 })).toBe(now + 100);
  });

  it('the last change is not lost: ordinary requests converge into one deadline', () => {
    const first = officeDue({ now, editedAt: now - 1000 });
    const second = officeDue({ now: now + 3000, editedAt: now - 1000, pending: first });
    expect(second).toBe(first);
  });
});

describe('what is urgent for the board', () => {
  it('going to "waiting for an answer" or "crashed" is urgent, ordinary work is not', () => {
    expect(statusUrgent('working', 'waiting', true, true)).toBe(true);
    expect(statusUrgent('working', 'error', true, true)).toBe(true);
    expect(statusUrgent('waiting', 'waiting', true, true)).toBe(false);
    expect(statusUrgent('idle', 'working', true, true)).toBe(false);
    expect(statusUrgent('waiting', 'working', true, true)).toBe(false);
  });

  it('an agent appearing or disappearing is urgent', () => {
    expect(statusUrgent(undefined, 'idle', false, true)).toBe(true);
    expect(statusUrgent('idle', 'offline', true, false)).toBe(true);
  });

  it('host service sessions: new, gone, turned on or stopped are urgent', () => {
    const a = [{ name: 'dev', running: true }];
    expect(sessionsUrgent(a, [...a])).toBe(false);
    expect(sessionsUrgent(a, [...a, { name: 'qa', running: false }])).toBe(true);
    expect(sessionsUrgent(a, [])).toBe(true);
    expect(sessionsUrgent(a, [{ name: 'dev', running: false }])).toBe(true);
  });
});
