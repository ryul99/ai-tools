# Handoff Notes

Two optional plugins keep handoff notes.

- `okf-wiki-handoff` (Codex, Claude Code, Pi): the agent keeps a per-session note current. The Codex and Claude Code hooks show it alongside the normal compaction summary.
- The Pi extension and the Claude Code-only `okf-wiki-handoff-mod` replace the normal summary with the note. Pi and the mod's main agent can proactively resume in a fresh context. The mod also replaces automatic subagent compaction with each subagent's note, but Claude Code does not expose an agent-scoped proactive compact target.

Handoffs live in their own bundle under the CLI's configuration directory, never in the user's wiki:

- `~/.claude/okf-handoff` (under `$CLAUDE_CONFIG_DIR` when set)
- `~/.codex/okf-handoff` (under `$CODEX_HOME` when set)
- `~/.pi/agent/okf-handoff` (under `$PI_CODING_AGENT_DIR` when set)

Each note is `handoff/<project-key>/<slug>` with type `Handoff` and tag `autosave-handoff`; the slug is derived from the session ID. Child notes sit below their parent session concept. Inspect them with `--root` pointing at that bundle. Notes are rewritten by the session that owns them, so treat them as machine-owned.

In Pi and the standard Claude Code and Codex MCP servers, use `handoff_read` before replacing an existing note. A hook or partial edit does not count as a read. If another session changes the note, reread it and merge your edits.

The standard MCP server checks revisions, not caller identity. Subagents must write only their own notes; the server does not enforce this rule.

Pi and the mod store immutable ownership data in the `handoff.lineage` frontmatter object. Within one lineage graph, their handoff and `history_*` tools let a session read only itself and descendants, so ancestors and siblings are hidden; valid records in other lineage graphs are readable. A session can write only itself. This is tool-level logical access control, not OS-level secrecy from processes that can read the bundle or transcript files directly. The `history_*` tools read the original transcripts the notes summarize.
