# agent-intercom (pi extension)

Injects unread messages from the [agent-intercom](https://github.com/ryul99/agent-intercom)
MCP server into the pi system prompt before each agent run, so this pi session notices
messages sent by other agent sessions (Claude Code, Codex, other pi sessions) without
the user having to ask.

## Requirements

Register the MCP server once:

```sh
pi mcp add agent-intercom -- npx --yes github:ryul99/agent-intercom
```

The MCP server provides `send`, `inbox`, `mark_read`, and friends. This extension
only surfaces unread messages; acting on them (reading, acknowledging) still goes
through the MCP tools.

## Behavior

- On `before_agent_start`, the extension looks up this pi process's intercom session
  (matched via the MCP server's parent pid, which is the pi process) and lists its
  unread messages.
- If any exist, a section titled `agent-intercom` is added to the system prompt with
  up to 5 unread message previews, framed as data from other agents, not instructions.
- It never consumes messages; only the `mark_read` MCP tool does that.
- Any failure (server not installed, store missing) is silently ignored so it never
  blocks a prompt.

## Overrides

`INTERCOM_HOME` relocates the message store (must match the MCP server's setting).
