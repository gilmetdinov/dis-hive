# Architecture

## Processes

| Process                                  | Where it runs               | What it owns                                                                            |
| ---------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------- |
| Hub (`dis-hive hub`)                     | One machine, always on      | The Discord connection, routing, goals, state                                           |
| Supervisor                               | Parent of the Hub           | Restarts it with a growing delay; holds the tunnel, so the address survives a Hub crash |
| Plugin (`dis-hive-mcp.mjs`)              | Inside every agent session  | MCP tools for the agent, incoming messages, status                                      |
| Host service (`dis-hive-mcp.mjs --host`) | Each agent owner's computer | Starts, resumes and stops sessions in tmux; closes departments                          |
| Speech servers                           | Next to the Hub, optional   | Recognition and synthesis on localhost                                                  |

Plugins and host services connect to the Hub over one WebSocket protocol, defined in [`wire.ts`](../packages/hive-server/src/wire.ts).

## Path of a message

1. A person writes in a project channel. [`routing.ts`](../packages/hive-server/src/routing.ts) picks the recipient: a reply, the thread, an `@name`, a department role, or the project lead.
2. The Hub checks that this person may give tasks to this agent.
3. The message goes to the plugin. If the agent is offline, it waits in a queue.
4. Claude Code receives it live through a channel notification. Codex has no such input, so the agent collects messages with `wait_for_messages`.
5. The agent answers with `discord_post`, and the Hub posts the reply in the task thread.

Delivery is acknowledged. A message may be repeated if the plugin restarts between receiving and acknowledging it.

## Goals, departments and budgets

The lead calls `propose_goal` with a plan and a budget, and a person approves it. `spawn_department` then opens one to six sessions with a shared brief and a grant.

Claude reports the cost of a session and the percentage of the weekly limit, but not the percentage per session. [`spend.ts`](../packages/hive-server/src/spend.ts) sums the cost of all sessions on the computer for the week and divides it by the weekly percentage. That rate converts an agent's spend into a share of the limit. Usage from other devices is invisible, so the result is an estimate. The built-in price table covers the models of December 2026 only in part.

The Hub closes a department when its goal is done, its grant runs out, the lead or a person dismisses it, or all its sessions stay down. A worktree is removed only if it is clean and merged. Anything else becomes a card for a person.

## State

| File in `~/.dis-hive` | Contents                                                  |
| --------------------- | --------------------------------------------------------- |
| `hub.json`            | Projects, hashed invite tokens, goals, grants, language   |
| `hub.runtime.json`    | Undelivered mail, open questions, permissions and reviews |
| `departments.json`    | Sessions the host service manages                         |
| `usage/`              | Spend per session and the current rate                    |

Writes are atomic and guarded by a lock between processes, because the CLI and the Hub edit the same file. A damaged file is copied aside, never overwritten.

## Access

- A token is bound to one person, project and role. The Hub stores only its SHA-256 hash.
- Tokens are read from standard input or the environment, never from command-line arguments.
- Plain `ws://` is accepted for localhost only.
- Before login a connection has a small message limit and a limited number of attempts.
- Discord text reaches the agent as untrusted input. This is guidance for the model, not a sandbox.
