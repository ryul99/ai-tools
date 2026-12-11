# OKF Wiki Handoff (mod)

An experimental Claude Code mod of [`okf-wiki-handoff`](../okf-wiki-handoff/README.md).
Instead of adding the note to the CLI's compaction summary, it uses the note
in place of the summary, and lets the agent continue in a fresh context near
the context limit. Install either this mod or `okf-wiki-handoff`.

Installation, stored data, configuration, and history search are the same as
in `okf-wiki-handoff`. `OKF_HANDOFF_MARGIN_PERCENT` applies here as in Pi.

## Differences

- Near the context limit, the main agent can save its note and continue in a
  fresh context after the turn ends. Interrupting the turn or exiting the
  session cancels it.
- Automatic compaction and `/compact` replace both main-agent and subagent
  conversations with the corresponding note. Without a usable note, normal
  compaction runs with a notice.
- Main and subagent notes are created eagerly and carry immutable lineage
  metadata. Within one lineage graph, reads are limited to self and descendants,
  so ancestors and siblings are hidden; valid records in other lineage graphs
  are readable. Writes remain limited to self.
- When `/goal` or another hook keeps the turn running, the main agent relies on
  automatic compaction instead.
- Claude Code 2.1.345 does not expose an agent-scoped target on
  `session.compact({ instructions })`. A call made from an agent-bound
  `turn.complete` reaches `session.compact` without `agentId`, so subagent
  `new_context` fails closed. Automatic subagent compaction still uses the
  subagent's note.

The lineage restriction is logical access control in this mod's tools. It does
not isolate notes from another process running as the same OS user with broad
filesystem or shell access.
