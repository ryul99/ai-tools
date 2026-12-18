# agent-intercom

Send messages between local agent sessions with
[agent-intercom](https://github.com/ryul99/agent-intercom).

## Setup

[Install the plugin](../../README.md#installation), then check your host:

- **Pi:** no extra setup. An existing `pi mcp add` entry takes precedence.
  Use `/intercom status` to check for unread messages or setup errors.
- **Claude Code and Codex:** trust the plugin hook in `/hooks`. Remove any
  manual `agent-intercom` MCP registration to avoid duplicates.

## Messaging

Ask your agent to list sessions, label its session, send a message, or check
its inbox. Notifications show the sender and timestamp, not the message body.

Claude Code and Codex notify the agent on your next prompt. In Pi, new
messages can reach the agent mid-turn or start a turn in an idle session.

Messages older than 7 days may be deleted even if unread. The default storage
location is `~/.local/share/agent-intercom`. To change it, set `INTERCOM_HOME`
to the same path for the plugin and the MCP server.
