# agent-intercom

Connects local agent sessions through
[agent-intercom](https://github.com/ryul99/agent-intercom). Registers the MCP
server and notifies agents of unread messages.

## Setup

Follow the [installation guide](../../README.md#installation). Bundled MCP
registrations use server `v0.3.0`.

- **Pi:** registration is automatic; an existing `pi mcp add` entry takes
  precedence.
- **Claude Code and Codex:** trust the plugin hook in `/hooks`. Remove any
  manual `agent-intercom` MCP registration to avoid duplicates.

## Notifications

All hosts include unread message IDs, senders, and timestamps with the next
prompt, never message bodies. The agent reads full messages with `inbox(ids)`
and calls `mark_read` after handling them. The plugin never marks messages
read.

Pi appends a hidden message for unread IDs it hasn't announced yet. The
watcher announces new arrivals by starting a turn in idle sessions or
sending a steering message in busy sessions. Mail present at watcher
startup waits for the next prompt. After a session starts, a branch switch,
or compaction, Pi announces any remaining unread IDs again.

Use `/intercom` or `/intercom status` in Pi to check registration, the watcher,
unread counts, and setup errors. If the watcher fails, prompt-time
notifications remain available. Hook errors never block a prompt.

## Tools and storage

Use `send`, `inbox`, `history`, `wait`, and `mark_read` to communicate;
`set_label` names a session and `who` lists sessions.

On startup, the server deletes messages sent at least 7 days ago, even if unread.
It keeps ended sessions for 7 days or longer if a message still references them.

Messages are stored in `~/.local/share/agent-intercom`. To relocate them, set
`INTERCOM_HOME` to the same path for both the plugin and MCP server.
