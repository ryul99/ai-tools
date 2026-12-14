---
name: okf-wiki
description: Manage file-based Open Knowledge Format (OKF) wiki bundles with the okf CLI. Use when you need to initialize an OKF bundle; create, inspect, search, or edit concepts; manage frontmatter, tags, sources, verification, trust, or lifecycle metadata; audit validation, links, citations, or stale content; or safely move a concept while preserving internal references.
compatibility: Requires a stable okf CLI version 0.4.0 or newer.
---

# OKF Wiki

Use `okf` for structural, metadata, and body operations while keeping Markdown files authoritative. Check `okf --version` once before using it in a session. Require a stable CLI version 0.4.0 or newer; if missing, older, or unrecognized, stop and ask the user to install or upgrade using the repository README. Do not install or replace it without approval.

## Route the task

- For command syntax, shared flags, filters, output, and exit codes, read [references/commands.md](references/commands.md).
- For bundle creation, concept authoring, body writes, frontmatter, and tags, read [references/authoring-workflow.md](references/authoring-workflow.md).
- For sources, citations, verification, trust, and lifecycle state, read [references/provenance-lifecycle.md](references/provenance-lifecycle.md).
- For validation, link checks, citation checks, diagnostics, and CI behavior, read [references/validation-diagnostics.md](references/validation-diagnostics.md).
- For the handoff notes the optional `okf-wiki-handoff` plugins keep in their own bundle, read [references/handoff.md](references/handoff.md).
- Before moving any concept, read and follow [references/safe-move.md](references/safe-move.md) completely.

Read only the references needed for the current request.

## Follow the core workflow

1. Resolve the bundle root in this order:
   1. Use the root explicitly supplied by the user for the current request.
   2. Otherwise, use normal `okf` discovery when the current directory is inside an explicit OKF bundle.
   3. Otherwise, if the `OKF_ROOT` environment variable is non-empty, validate that path and pass it as `--root "$OKF_ROOT"`.
   4. Otherwise, ask the user for the wiki root before running a bundle-dependent command.
2. Inspect the relevant concepts and metadata before proposing a change. Use `--format json` for automation. Read `items` even for one result. Use `okf get <id> --fields id,identity,meta,body` to inspect one revision.
3. Make the narrowest requested change. Edit Markdown prose with filesystem tools, or replace a whole body with `okf update <id> --body-file <file> --if-match <identity>` when the frontmatter must stay byte-for-byte unchanged or the write must fail on a concurrent change; use `okf` for bundle structure and frontmatter.
4. Run every mutating `okf` command with `--dry-run` first and review the complete proposal.
5. Execute the same command without `--dry-run` only after the proposal matches the request.
6. Run `okf check` after changes. It includes link and citation checks.

## Preserve authority and scope

- Do not expect `okf` to compose or reformat Markdown prose. `okf update <id> --body-file <file> --if-match <identity>` writes exactly the body you supply, and `okf move` rewrites only affected link destinations.
- Do not update `index.md` or `log.md` unless the user explicitly requests authored changes. Allow `okf init` to create `index.md` and `okf move` to update affected link destinations.
- Do not invent actors, provenance, verification events, sources, lifecycle dates, or metadata values.
- Do not create a root-path state file or modify `OKF_ROOT` or shell startup files. Treat an explicitly supplied root as current-request context only.
- If `OKF_ROOT` is set but does not identify a usable bundle, report the invalid value and ask for a corrected root. Do not silently overwrite or persist a replacement.
- Do not treat unknown types or frontmatter keys as invalid merely because they are unfamiliar.
- Do not turn advisory warnings into content changes without evaluating their meaning and the user's intent.
- Never replace `okf move` with `mv`, `git mv`, or manual path rewrites.
- Never delete `.okf-transaction-*` state manually. Let a non-dry-run mutation perform documented recovery or stop and report damaged recovery state.

## Report results

Summarize inspected state, exact changes, validation results, and remaining warnings. Distinguish command usage errors, operational failures, and validation findings. When no mutation was requested, remain read-only.
