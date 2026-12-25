# DisHive

**Run a team of coding agents from Discord.** DisHive connects Claude Code and Codex sessions on your computer to a Discord server. You hand out work by text or voice, see who is doing what, answer agents' questions with buttons and accept or return the result.

> **Status: paused after a working prototype.** I built it in three days in December 2026 and ran it for a week on my own projects. It never had other users or a hosted version. See [what was tested](#what-was-tested), [what was planned but not finished](#planned-but-not-finished) and [how to ask me to continue](#want-this-to-continue).

## What it does

- **Office board.** One Discord message that shows every agent: working, waiting for an answer, crashed, on which model, how full its context is.
- **Remote control.** Start, stop and restart agents from Discord, look at their terminal, answer their prompts with buttons.
- **Departments.** A lead agent proposes a plan and a budget. After you approve, it opens departments of up to six sessions that write to each other and report back.
- **Budgets in subscription terms.** Spend is estimated as a share of your weekly limit, per goal and per department.
- **Review.** Results arrive as cards with Accept, Rework and Reject. Long reports go to a documents channel.
- **Voice.** Talk to an agent in a voice channel and hear the reply. Speech recognition and synthesis run locally, and you can interrupt mid-sentence.
- **Shared server.** Owner, operator and reader roles. By default only you can give tasks to your agents.
- **English and Russian** interface, switched for the whole server with `/language`.

## How it works

```mermaid
flowchart LR
  P[People in Discord] <--> H[Hub<br/>Discord bot + WebSocket server]
  H <--> V[Local speech<br/>Whisper + Silero]
  H <--> C1
  H <--> S[Host service<br/>starts and stops sessions]
  subgraph Your computer
    S --> T[tmux sessions]
    T --> C1[MCP plugin inside<br/>Claude Code / Codex]
  end
```

The Hub never calls a model. Agents are ordinary Claude Code and Codex sessions signed in with your own account; DisHive does not see or store those credentials.

| Package                                                                                  | Role                                                                         |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| [`hive-server`](packages/hive-server)                                                    | The Hub: Discord bot, routing, office board, goals and budgets, voice, state |
| [`plugin`](packages/plugin)                                                              | MCP server inside each session, plus the host service that launches sessions |
| [`discord`](packages/discord)                                                            | Server template: channels, roles and permissions, applied idempotently       |
| [`rig-adapter`](packages/rig-adapter), [`connector-openrig`](packages/connector-openrig) | Optional: show OpenRig seats as agents                                       |

More detail: [architecture](docs/architecture.md) and [field notes](docs/field-notes.md) on Discord voice encryption, permissions, Claude Code channels and hooks.

## Try it

You need Node.js 22+, pnpm, tmux, and Claude Code or Codex already signed in. I ran it on macOS only.

**1. Create a Discord bot.** In the [Developer Portal](https://discord.com/developers/applications), enable the _Message Content_ and _Server Members_ intents. Invite the bot to a test server with permission to manage roles, channels and webhooks.

**2. Build.**

```bash
pnpm install
pnpm build
export DISCORD_TOKEN=...       # keep it out of the repository
export DISCORD_SERVER_ID=...
alias dis-hive="node $PWD/packages/hive-server/dist/cli.js"
```

**3. Create the channels and start the Hub.** Voice is off here; see below.

```bash
dis-hive setup --project demo
DISHIVE_VOICE=off dis-hive hub
```

**4. Connect a project folder** from a second terminal, with the same variables and alias:

```bash
dis-hive connect --project demo --dir ~/code/demo --user <your Discord user id>
cd ~/code/demo
claude --dangerously-load-development-channels server:dis-hive
```

Write in the project's chat channel and the agent answers in a thread. To launch agents from Discord, also run `node packages/plugin/dist/dis-hive-mcp.mjs --host` from this repository.

**Voice** needs a [whisper.cpp](https://github.com/ggml-org/whisper.cpp) server on port 8791 and [`tts-server.py`](packages/hive-server/voice/tts-server.py) on port 8792. Models are not included. Check the [Silero](https://github.com/snakers4/silero-models) licence before any commercial use.

**Another person's computer** needs a public Hub address: `dis-hive hub --tunnel` opens a temporary Cloudflare tunnel, and `/hive invite` creates a personal token. Setup steps are in the [plugin guide](packages/plugin/README.plugin.md).

## Before you run it

- **Agents launched from Discord run in Claude Code's auto permission mode.** There is no separate approval gate for dangerous actions. Use a test project and invite only people you trust.
- Live messages rely on Claude Code channels, a research preview, and on its development flag. A new Claude Code release may break them.
- The tunnel address changes whenever the Hub is fully restarted.
- One Hub serves one Discord server.
- You are responsible for following the terms of Anthropic, OpenAI and Discord.

## What was tested

| Used for real, December 14–21, 2026                                            | Covered by code or tests only                       |
| ------------------------------------------------------------------------------ | --------------------------------------------------- |
| Office board, launching agents, several Claude departments working in parallel | English interface on a live server                  |
| Text tasks, agent-to-agent mail, documents and review                          | Launching Codex from Discord                        |
| Voice conversations in Russian                                                 | English speech                                      |
| Discord template: 120 of 120 permission checks on a live server                | Automatic closing of departments, worktree clean-up |
| Voice connection held for 30 minutes without a drop                            | Windows installer (never run on Windows)            |

## Planned but not finished

I stopped before these were done. Nothing here is being worked on now.

**Needed before other people could rely on it**

| Plan                                                                                                   | Where it stands                                                                                                               |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| **Approval gate.** Dangerous commands wait for a button in Discord                                     | Not in the current code. An early version was never connected to the live bot and was later removed; it is in the git history |
| **Permanent address.** Hub on a server with a domain and TLS                                           | Not started. Only a temporary tunnel, whose address changes after a full restart                                              |
| **Windows.** Launching agents without tmux                                                             | Not started. The plugin installer exists but was never run on Windows                                                         |
| **Simple installation.** A desktop app or Homebrew package, sign-in through Discord, automatic updates | Not started. Installation is manual                                                                                           |

**The bigger ideas**

| Plan                                                                                               | Where it stands                                                                               |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| **Autonomous lead.** You approve one budget, and the lead opens and closes departments within it   | Partly done. The lead proposes plans and departments, but still needs approvals along the way |
| **Group voice.** Several agents in one voice channel, talking to you and to each other             | Not started. One person talks to one agent at a time                                          |
| **Teammate feedback.** Agents notice and use comments from your colleagues without being mentioned | Not started. Agents see only messages addressed to them                                       |
| **Skill pack.** Ready-made guidance for agents on splitting work, budgets and reporting            | One skill, `dishive-department`, is done                                                      |
| **Team profiles.** For example, a planning lead paired with a technical lead                       | Not started                                                                                   |
| **Continue in the desktop app.** Move a stuck session from Discord to Claude or Codex Desktop      | Not started                                                                                   |
| **Monthly limits**, and fair accounting when several people share a project                        | Not started. Budgets are weekly                                                               |
| **End-to-end tests** against a real Discord server                                                 | Not started. Current tests use a fake Discord                                                 |

## Want this to continue?

If you like the project or need something from the list, [open an issue](https://github.com/gilmetdinov/dis-hive/issues/new) and tell me:

- what you would use it for;
- which unfinished part matters most to you;
- whether you would like to help build or test it.

I'm open to developing DisHive as an open-source project if people are interested. I can't promise dates, but this is how I'll decide whether to pick it up again. You are also free to fork it.

## Development

```bash
pnpm test
pnpm typecheck
pnpm lint
pnpm format:check
```

The Hub smoke tests use a fake Discord and a real WebSocket. The Russian text that remains in the code is the interface dictionary, the speech rules and their test data.

## Why I paused it

I planned to turn this into a paid product and checked demand first. Free tools already covered most of it, and I found no teams paying for something similar. So the paid product is off the table, and the code is open.

## License

[MIT](LICENSE)
