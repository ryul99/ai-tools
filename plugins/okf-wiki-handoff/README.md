# OKF Wiki Handoff

Keeps session notes across context compaction in Codex, Claude Code, and Pi.
The agent can also find earlier notes and search past conversations.

Requires a stable `okf` CLI version 0.4.0 or newer. See
[installation and upgrades](../../README.md#requirements).

## Continuing work

The agent decides what to record in the note so it can pick up where it left off.

- **Codex and Claude Code:** hooks restore the note alongside the host's
  compaction summary.
- **Pi:** without an active `handoff_write` tool, Pi uses its default
  compaction. Otherwise, automatic compaction and `/compact` ask the model
  to update the note. On success, only the note carries over. If the update
  fails, Pi keeps recent messages alongside the latest saved note. Without
  a usable note, Pi runs its default compaction.
  `new_context` resumes from the note alone. It skips the update if the note
  is nonempty and context usage has grown by fewer than 10,000 tokens since
  the last update. If automatic compaction runs first, Pi uses that window
  and resumes only if it has not already continued.

To resume earlier work, ask:

```text
Continue the task from this project's previous handoff notes.
```

Keep durable conclusions in your wiki; handoff notes describe work in progress.

## Pi subagents

Persisted local children launched by `pi-subagents` get separate notes
from their first turn. In-memory sessions do not create notes.

Bundled roles such as `worker` and `delegate` use Pi's default compaction
because their tool lists omit `handoff_write`. Add `handoff_write` to the
agent's existing `tools` list to enable handoff compaction, and `new_context`
for proactive resets. Include `handoff_read`, `handoff_edit` and
`context_remaining` for the full note workflow.

## Storage and access

Notes are stored separately from your knowledge wiki; `OKF_ROOT` does not
affect them. Pi uses `$PI_CODING_AGENT_DIR/okf-handoff`, or
`~/.pi/agent/okf-handoff` by default. Inspect it with
`okf --root <bundle> list`.

Pi and the [Claude Code mod](../okf-wiki-handoff-mod/README.md) enforce these
rules through immutable `handoff.lineage` metadata:

- Within a session family, agents can read their own and their descendants'
  notes and transcripts, but not those of ancestors or siblings.
- Valid records from unrelated session families are readable.
- Agents can write only their own note.

These restrictions apply to the plugin's tools, not unrestricted filesystem
or shell access by the same OS user.

Pi and the mod avoid bundle-wide access scans for single-note tools.
Search lists metadata within the requested scope and fetches authorized
bodies in a batch before ranking and limiting results. The CLI rejects the
batch if a file changed after the permission check. Repeat the search to
get a fresh view. CLI concurrency is bounded
across overlapping note operations in each runtime. There is no persistent
index or permission cache; large searches still load results in memory.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `OKF_HANDOFF_REMIND_TOKENS` | Context tokens between note-update reminders | `25000` |
| `OKF_HANDOFF_MARGIN_PERCENT` | Percentage of the auto-compaction threshold reserved for a `new_context` reminder (Pi and mod) | `5` |
| `OKF_HANDOFF_CLI` | Override hook host detection: `claude` or `codex` | Auto-detect |

Hook errors do not interrupt the session. Check `errors.log` in the plugin
data directory.
