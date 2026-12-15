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
- Automatic compaction and `/compact` request a note update from the
  model using the agent's last request as a cached prefix. Later messages
  keep their roles and tool blocks, including parallel results even when
  the transcript interleaves calls and results. The note instruction is
  a separate user message. The mod accepts a single
  `handoff_write` response and saves the note directly without dispatching
  the tool.
- On success, only the note carries over. If the update fails, the mod
  keeps recent messages alongside the latest saved note. Claude Code handles
  compaction when there is no usable note, the request boundary is lost,
  or a tool exchange is incomplete.
- The main agent can request `new_context` near the context limit. It runs
  after the turn ends and waits if a tool exchange is incomplete.
  Interruption or session exit cancels it. Only
  `new_context` can skip the model request when the note is nonempty and
  context usage has grown by fewer than 10,000 tokens since the last update.
- If `/goal` or another hook keeps the turn running, automatic compaction
  takes over.
- Subagent `new_context` is disabled: Claude Code cannot target a proactive
  reset at a subagent conversation. Automatic compaction uses that
  subagent's note and asks the model to preserve the task and its limits.
