# OKF Wiki Handoff (mod)

An experimental Claude Code alternative to
[okf-wiki-handoff](../okf-wiki-handoff/README.md). It replaces compaction
summaries with session notes and lets the main agent resume in a fresh
context. Install one version, not both.

See [installation](../../README.md#installation) and the standard plugin's
[configuration](../okf-wiki-handoff/README.md#configuration).
`OKF_HANDOFF_MARGIN_PERCENT` applies to this mod.

## Behavior and limits

- Main and subagent notes are created from the start and follow the standard
  plugin's [access rules](../okf-wiki-handoff/README.md#storage-and-access).
- Automatic compaction and `/compact` always ask the model to update the
  agent's note. The mod passes along all tool output Claude Code provides
  in the last message. On success, only the note carries over. If the update
  fails, the mod keeps recent messages alongside the latest saved note.
  Without a usable note, Claude Code runs its default compaction.
- The main agent can request `new_context` near the context limit. It runs
  after the turn ends; interruption or session exit cancels it. Only
  `new_context` can skip the model request when the note is nonempty and
  context usage has grown by fewer than 10,000 tokens since the last update.
- If `/goal` or another hook keeps the turn running, automatic compaction
  takes over.
- Subagent `new_context` is disabled: Claude Code 2.1.345 cannot target
  compaction at a subagent conversation. Automatic subagent compaction
  still uses that subagent's note.
