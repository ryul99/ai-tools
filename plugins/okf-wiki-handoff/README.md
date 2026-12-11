# OKF Wiki Handoff

Keeps session notes so Codex, Claude Code, and Pi can continue work after
context compaction. The agent can also find notes and search past
conversations.

## Requirements

Requires a stable `okf` CLI version 0.3.0 or newer. See the repository
[installation guide](../../README.md#installation) for the pinned release and
upgrade command. Startup checks the version; an incompatible installation
is reported, not automatically replaced.

## How it works

The agent records progress and decisions in its note; compaction uses the
note instead of the CLI's default summary. In Pi, `new_context` resumes from
the note in a fresh context. Pi child sessions keep separate notes from their
first turn. When `pi-subagents` is installed, the Pi extension registers itself
as a required native-child extension so foreground and detached children keep
the same lifecycle.

Pi refreshes a stale note with the current model context as the request prefix
and a single maintenance message as the suffix. This preserves the existing
system prompt, tool declarations, model, thinking level, session affinity, and
provider prompt-cache prefix. The response is accepted only when it contains
exactly one `handoff_write` call.

To resume earlier work, ask the agent, for example:

```text
Continue the task from this project's previous handoff notes.
```

Handoff search fetches all matching tagged concepts before filtering by
project and applying the requested display limit. Only the selected notes and
excerpts reach the agent. Pi and the mod search only readable notes, also
applying the display limit after filtering. Remaining-note counts cover the
selected scope. Full CLI responses are held in memory; a large collection of
notes and matches can increase process memory use.

## Stored data

Notes stay separate from your knowledge wiki; `OKF_ROOT` does not change
their location. In Pi, the bundle is `$PI_CODING_AGENT_DIR/okf-handoff` (or
`~/.pi/agent/okf-handoff`); inspect with `okf --root <bundle> list`.

Each Pi and mod note records immutable `handoff.lineage` metadata. Within one
lineage graph, a session can use the handoff and history tools to read only its
own note/transcript and those of its descendants; ancestors and siblings are
hidden. Valid notes and transcripts in other lineage graphs are readable. A
session can write only its own note. This is logical tool-level access control,
not isolation from another process running as the same OS user with
unrestricted file or shell access.

## Config

- `OKF_HANDOFF_REMIND_TOKENS` — context tokens between note-update reminders
  (default `25000`)
- `OKF_HANDOFF_MARGIN_PERCENT` (Pi and the mod) — how close to automatic
  compaction to prompt `new_context`, as a percentage of its threshold
  (default `5`)
- `OKF_HANDOFF_CLI=claude|codex` — override host detection for the hook
  script

Notes are working state; move durable conclusions into your wiki separately.
Hook errors do not interrupt the session — check `errors.log` in the plugin
data directory.
