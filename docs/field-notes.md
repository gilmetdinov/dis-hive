# Field notes

Things checked by experiment on December 14, 2026, with Claude Code 2.1.346, codex-cli 0.166.0 and `@discordjs/voice` 0.19.2. Later versions may behave differently.

## Discord voice under DAVE

Discord encrypts voice end to end with the DAVE protocol. Bots can both send and receive under it.

- **Stability:** a bot alone in a channel stayed connected for 30 minutes with no drops and no reconnects.
- **Receiving:** 21 speech fragments from one person were decrypted and decoded without decoder errors. This was a two-minute test.
- **The first second is lost after someone joins.** About 52 packets cannot be decrypted while keys change. A spoken "stop" at that moment never arrives, so keep a button and a command as well.
- **Keep one receive stream per user.** `speaking.start` can fire again before silence and attach a second decoder.

## Discord permissions and messages

- **`50013 Missing Permissions` on channel creation** can mean the bot is granting a permission that it lacks in that channel or its category. Apply categories before their children, and give the bot everything it hands out.
- **Without the Message Content intent** a role mention is visible but the message text is empty. The text arrives only if the bot itself is mentioned.
- **A reply to a webhook message** carries the message id, so it can be traced to the agent that wrote it.
- **A forwarded message** arrives without role mentions, so it never addresses an agent by accident.

## Claude Code

- **Channels** let an MCP server push a message into a live session. From push to answer took about 4.6 seconds on a small model. In non-interactive mode (`-p`) a development channel does not register.
- **Permission prompts can be relayed** through a channel. The terminal prompt stays active, and the first answer wins.
- **A `PreToolUse` hook that exceeds its timeout fails open:** the hook was killed and the command ran. A hook used as a gate must deny by itself before the timeout.
- **Forking** with `--resume <id> --fork-session` creates a new session and leaves the original file unchanged.

## Codex

Checked without calling a model:

- `codex app-server` answers over JSON-RPC and reports account limits.
- The protocol lists methods for adding input to a running turn. I did not test them, so DisHive uses polling instead.
