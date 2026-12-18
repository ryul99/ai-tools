# OKF Wiki Handoff

Keep work in progress across context compaction in Codex, Claude Code, and Pi.
To resume an earlier task, ask:

> Continue the task from this project's previous handoff notes.

[Install the plugin](../../README.md#installation) with a
[stable `okf` CLI version 0.4.0 or newer](../../README.md#requirements).

Codex and Claude Code keep the note alongside the usual summary. In Pi,
the note replaces the summary when the update succeeds. To enable this for
Pi subagents with restricted tool lists, add `handoff_write` to their tools.

## Storage and access

Notes are separate from your wiki. Pi stores them in
`$PI_CODING_AGENT_DIR/okf-handoff` (default: `~/.pi/agent/okf-handoff`).

In Pi and the [Claude Code mod](../okf-wiki-handoff-mod/README.md), agents
can edit only their own notes. They can read notes and transcripts from
their own session, its descendants, and unrelated session families, but not
from ancestor or sibling sessions. These limits apply only to the
plugin's tools, not to shell or filesystem access.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `OKF_HANDOFF_REMIND_TOKENS` | Tokens between note-update reminders | `25000` |
| `OKF_HANDOFF_MARGIN_PERCENT` | Reminder margin as a percentage of the auto-compaction threshold (Pi and mod) | `5` |
| `OKF_HANDOFF_CLI` | Choose the hook host: `claude` or `codex` | Auto-detect |

For hook errors, check `errors.log` in the plugin data directory.
