# rig-adapter

OpenRig adapter for Hub: the seats of one rig (`orch-lead@tl`, …) become agents of a Discord project.
Binary: `dis-hive-rig`. Runs on the computer where the rig runs.

```sh
export DISHIVE_TOKEN=...            # Hub token (≥ 16 characters)
dis-hive-rig --rig tl --hub ws://127.0.0.1:8790 [--dry-run] [--tick-ms 2000]
```

## What it does

- Discovery: `rig ps --nodes --rig <name> --json --full` → seats. The agent name is the seat id,
  sanitized to `[a-z0-9._-]` (`orch-lead@tl` → `orch-lead.tl`), harness `openrig`, role from
  `role`/`podNamespace`, `open=false`.
- `deliver` → a queue per seat. Readiness is checked before sending (a port of `rig-seat-state`): if
  the seat is not running, compaction is in progress (the `rig capture` screen or
  `.openrig/compaction/.../COMPACTION-STATE.json`) or the seat is waiting for an answer
  (`needsAttention`), nothing is sent; it retries every 15 s and posts once "⏳ the seat is busy,
  I will deliver this later". Undelivered messages are dropped after 30 minutes. Sending:
  `rig send <seat> "[from Discord, from <author>, msg <id>] <text>"` via `execFile` (no shell).
- Replies: the adapter tails the JSONL transcript (`contextUsage.transcriptPath`, parsed by
  `connector-openrig`). After a delivery it waits for an input with the `msg <id>]` marker and the
  nearest completed turn; its final text (≤ 1800 characters) is sent as a `post` from the agent with
  `replyTo`. Turns without our delivery (the rig's normal work) and turns older than 30 minutes are
  not mirrored.
- `stop` → nothing is killed: same readiness rules,
  `rig send <seat> "🛑 STOP from Discord, from <who>: stop what you are doing"`; tasks for this seat
  that are not delivered yet are cancelled.
- `--dry-run`: `rig send` is not called, the log shows what would have been sent. The read-only
  `rig ps`/`rig capture` still run.

## Limitations

- Replies are mirrored only for seats with a JSONL transcript (Claude Code). opencode seats
  (`ops-qa@tl`) have no transcript in `rig ps`: delivery works, but no reply reaches Discord.
- The set of seats is fixed when connecting to Hub (new seats appear after a reconnect/restart).
- Approvals (`needs_input`) are not implemented: a seat in the `prompt` state just gets no messages.

## Layout

Pure logic: `names.ts`, `format.ts`, `readiness.ts`, `gate.ts`, `seats.ts` (tests in `test/`).
I/O: `rig.ts` (CLI), `compaction.ts` (files), `cli.ts` (WS). Wiring: `adapter.ts`.
