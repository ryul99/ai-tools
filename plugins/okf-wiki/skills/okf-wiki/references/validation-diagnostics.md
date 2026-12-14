# Validation and Diagnostics

## Choose the check

- Use `okf check [path]` for OKF structure, metadata shapes, stale state, path-valued fields, and cross-concept policy diagnostics.
- Use `okf check --only links [path]` for broken or outside-bundle internal links.
- Use `okf check --only citations [path]` for relationships between body footnotes and `sources[].id`.
- Use `okf list --stale` or `okf list --due-before YYYY-MM-DD` to inventory stale or upcoming concepts without running the full validator.

Prefer JSON when diagnosing or automating:

```sh
okf check --format json
okf check --only links --format json
okf check --only citations --format json
```

Diagnostics include stable codes, severity, file, and optional field or line information. Use these locations to inspect real files before proposing a fix.

## Distinguish errors and warnings

Conformance errors include missing or invalid concept frontmatter, a missing or invalid required `type`, and invalid reserved-file structure.

Warnings can include malformed optional metadata, broken links, citation mismatches, stale concepts, missing recommended title or description, missing path targets, and stable concepts linking to deprecated concepts. Unknown types and unknown frontmatter keys are permitted extensions and are not errors by themselves.

Do not fix warnings mechanically. Determine whether each warning indicates a defect, intentional extension, accepted staleness, or incomplete authored content.

## Use strict checks intentionally

By default, warnings do not fail `check`. Add `--warnings-as-errors` only when the user requests strict behavior or an established CI policy requires it:

```sh
okf check --warnings-as-errors --format json
okf check --only links --warnings-as-errors --format json
okf check --only citations --warnings-as-errors --format json
```

Interpret exit codes as follows:

- `0`: success; warnings may be present.
- `1`: validation errors exist, or warnings were promoted to failure.
- `2`: usage error; correct the invocation rather than editing content.
- `3`: operational failure; inspect filesystem, parsing, root discovery, concurrency, or transaction recovery.

## Validate after changes

- Run `okf check` after changes. Use `--only` for a narrower follow-up.
- Concept move: follow the complete safe-move workflow; do not substitute this summary for it.

Report remaining warnings separately from errors and state whether strict mode was used.
