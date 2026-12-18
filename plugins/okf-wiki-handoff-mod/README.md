# OKF Wiki Handoff (mod)

This experimental Claude Code plugin replaces compaction summaries with
session notes. Unlike the [standard plugin](../okf-wiki-handoff/README.md),
it lets the main agent start a fresh context from its note before reaching
the context limit. Subagents keep their own notes but cannot request a reset.

[Install](../../README.md#installation) either the mod or the standard plugin,
not both. They share the same
[configuration](../okf-wiki-handoff/README.md#configuration) and
[access rules](../okf-wiki-handoff/README.md#storage-and-access).
