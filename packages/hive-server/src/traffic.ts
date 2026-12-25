/**
 * How many messages the bot sent, edited and deleted in Discord, logged by the Hub once a minute:
 * shows who eats the rate limits (board, cards, limits or the rest).
 */

export type TrafficOp = 'sent' | 'edited' | 'deleted';
export type TrafficKind = 'board' | 'cards' | 'limits' | 'other';
export type TrafficCount = Record<TrafficOp, number>;
export type Traffic = { total: number } & Record<TrafficKind, TrafficCount>;

const KINDS: TrafficKind[] = ['board', 'cards', 'limits', 'other'];

/**
 * A REST request that changes messages. Channels: send, edit, delete; webhooks (agent chat) have
 * no channel. The rest (reads, pins, reactions, threads) isn't counted.
 */
export function classifyRequest(
  method: string,
  path: string,
): { op: TrafficOp; channel?: string } | undefined {
  const channel = /^\/channels\/(\d+)\/messages(?:\/(\d+))?$/.exec(path);
  if (channel?.[1]) {
    const op: TrafficOp | undefined = !channel[2]
      ? method === 'POST'
        ? 'sent'
        : undefined
      : method === 'PATCH'
        ? 'edited'
        : method === 'DELETE'
          ? 'deleted'
          : undefined;
    return op ? { op, channel: channel[1] } : undefined;
  }
  const hook = /^\/webhooks\/[^/]+\/[^/]+(?:\/messages\/[^/]+)?$/.exec(path);
  if (!hook) return undefined;
  const own = path.includes('/messages/');
  if (!own) return method === 'POST' ? { op: 'sent' } : undefined;
  return method === 'PATCH'
    ? { op: 'edited' }
    : method === 'DELETE'
      ? { op: 'deleted' }
      : undefined;
}

export class TrafficMeter {
  private counts = this.empty();

  /** `kindOf`: which kind the channel is (`undefined`: a webhook without a channel). */
  constructor(private readonly kindOf: (channel: string | undefined) => TrafficKind) {}

  private empty(): Traffic {
    return {
      total: 0,
      board: { sent: 0, edited: 0, deleted: 0 },
      cards: { sent: 0, edited: 0, deleted: 0 },
      limits: { sent: 0, edited: 0, deleted: 0 },
      other: { sent: 0, edited: 0, deleted: 0 },
    };
  }

  record(method: string, path: string): void {
    const hit = classifyRequest(method, path);
    if (!hit) return;
    this.counts[this.kindOf(hit.channel)][hit.op] += 1;
    this.counts.total += 1;
  }

  /** What accumulated over the period, then reset; `undefined`: nothing to count. */
  drain(): Traffic | undefined {
    const out = this.counts;
    this.counts = this.empty();
    return out.total > 0 ? out : undefined;
  }
}

/** Only kinds that had something, so the log line doesn't swell with zeros. */
export function trafficLog(traffic: Traffic): Record<string, unknown> {
  const out: Record<string, unknown> = { total: traffic.total };
  for (const kind of KINDS) {
    const c = traffic[kind];
    if (c.sent + c.edited + c.deleted > 0) out[kind] = c;
  }
  return out;
}
