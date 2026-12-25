import { sanitizeRole } from './names.js';

/** A rig seat: what the adapter needs from `rig ps --nodes --rig <r> --json --full`. */
export interface Seat {
  /** `canonicalSessionName`, e.g. `orch-lead@tl`. */
  id: string;
  runtime: string;
  nodeKind: string;
  lifecycleState: string;
  sessionStatus: string;
  needsAttention: boolean;
  /** `agentActivity.state`: running | idle | unknown | … */
  activity: string;
  cwd?: string;
  /** Path of a Claude seat's JSONL transcript (`contextUsage.transcriptPath`). */
  transcriptPath?: string;
  role?: string;
  model?: string;
  contextPct?: number;
  contextTokens?: number;
  intentionallyStopped?: boolean;
  latestError?: string;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function obj(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** Parse `rig ps --nodes --json` output: an array or an `{entries: [...]}` envelope. */
export function parseSeats(json: unknown): Seat[] {
  const list = Array.isArray(json) ? json : (obj(json).entries ?? obj(json).nodes);
  if (!Array.isArray(list)) return [];
  const seats: Seat[] = [];
  for (const raw of list) {
    const node = obj(raw);
    const id = str(node.canonicalSessionName);
    if (!id) continue;
    const usage = obj(node.contextUsage);
    seats.push({
      id,
      runtime: str(node.runtime) ?? 'unknown',
      nodeKind: str(node.nodeKind) ?? 'agent',
      lifecycleState: str(node.lifecycleState) ?? 'unknown',
      sessionStatus: str(node.sessionStatus) ?? 'unknown',
      needsAttention: node.needsAttention === true,
      activity: str(obj(node.agentActivity).state) ?? 'unknown',
      cwd: str(node.cwd),
      transcriptPath: str(usage.transcriptPath),
      // a node's role is usually null; then take the pod (orch/dev/ops)
      role: sanitizeRole(str(node.role) ?? str(node.podNamespace)),
      model: str(node.model),
      contextPct: typeof usage.usedPercentage === 'number' ? usage.usedPercentage : undefined,
      contextTokens:
        typeof usage.totalInputTokens === 'number' ? usage.totalInputTokens : undefined,
      intentionallyStopped: node.intentionallyStopped === true,
      latestError: str(node.latestError),
    });
  }
  return seats;
}
