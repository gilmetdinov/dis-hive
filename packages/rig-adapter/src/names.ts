/**
 * Discord agent names from OpenRig seat ids. Pure functions.
 * Wire limits: name `^[a-z0-9][a-z0-9._-]*$`, 2..40 chars; role `^[a-z0-9-]{2,24}$`.
 */

const NAME_MAX = 40;

/** `orch-lead@tl` → `orch-lead.tl`: invalid characters become `.`, edges are normalized. */
export function sanitizeSeatName(seat: string): string {
  let name = seat
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '.')
    .replace(/^[^a-z0-9]+/, '');
  name = name.slice(0, NAME_MAX).replace(/[.\-_]+$/, '');
  if (name.length < 2) name = `seat-${name || 'x'}`.slice(0, NAME_MAX);
  return name;
}

/** Role for mentioning a department: `[a-z0-9-]{2,24}` or undefined. */
export function sanitizeRole(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const role = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/, '');
  return /^[a-z0-9-]{2,24}$/.test(role) ? role : undefined;
}

/**
 * Names for a set of seats; collisions after sanitizing get a numeric suffix.
 * Returns Map<seat, agent name> in input order.
 */
export function assignAgentNames(seats: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const seat of seats) {
    const base = sanitizeSeatName(seat);
    let name = base;
    for (let i = 2; used.has(name); i += 1) {
      const suffix = `-${i}`;
      name = base.slice(0, NAME_MAX - suffix.length) + suffix;
    }
    used.add(name);
    result.set(seat, name);
  }
  return result;
}
