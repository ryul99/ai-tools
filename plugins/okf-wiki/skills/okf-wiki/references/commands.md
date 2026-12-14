# Command reference

Use bundle-relative IDs without `.md`, such as `tables/orders`. Reserve `index.md` and `log.md`. Pass an explicit root with `--root "$root"` and use `--format json` for automation.

## Find and read

```sh
okf get tables/orders tables/products --fields id,identity,meta.title
okf list tables --tag sales --fields id,meta.owner
okf search orders --path tables --in meta.title,body --fields id,matches
okf tags tables --counts
okf links tables/orders --direction both
```

- `--fields` selects output: `id`, `identity`, `meta`, `meta.KEY`, `raw`, `body`, `status`, `trust`, `freshness`, `latest_verification`. Metadata stays nested. Missing paths are omitted.
- `search --in` selects where to match: `id`, `body`, or specific `meta.KEY` paths. Add `--case-sensitive` for exact case. Search also returns `matches` and `match_count` on request.
- `list` and `search` accept `--type`, `--tag`, `--status`, `--trust`, `--stale`, and `--due-before YYYY-MM-DD`. Use `--today YYYY-MM-DD` to fix the reference date.
- Omit the path from `list`, `search`, or `tags` for the whole bundle. Link directions are `incoming`, `outgoing`, and `both`.

For a conditional batch, pass JSON to `okf get --input FILE` or use `--input -` for stdin:

```json
{"items":[{"id":"tables/orders","identity":"<sha256>"},{"id":"tables/products"}]}
```

Results follow input order. If any supplied identity differs, the whole batch fails.

## Read a page

All five commands above return the same JSON shape, even for one ID:

```json
{"items":[],"has_more":false,"next_offset":null}
```

By default, you get all results. To page, set `--limit N`. While `has_more` is true, repeat the query with `--offset` set to `next_offset`. Search limits count concepts, not matches.

## Write and check

Preview each write with `--dry-run`. See [authoring](authoring-workflow.md) for typed values and body edits. Follow [safe move](safe-move.md) before moving a concept.

```text
okf init [PATH]
okf create ID --type TYPE [--title TITLE] [--tag TAG] [--set KEY=VALUE] [--body-file FILE]
okf update ID [--set KEY=VALUE] [--unset KEY] [--add-tag TAG] [--remove-tag TAG]
              [--body-file FILE] [--if-match IDENTITY]
okf source add ID --resource RESOURCE [--id SOURCE_ID]
okf source remove ID (--id SOURCE_ID | --resource RESOURCE)
okf verify ID --by ACTOR [--at TIMESTAMP]
okf move SOURCE DESTINATION
okf check [PATH] [--only links,citations] [--warnings-as-errors]
```

## Handle failures

Exit codes: `0` success (possibly with warnings), `1` failed checks, `2` invalid usage, `3` operational failure. In JSON mode, usage and operational errors go to stderr as `error.code`, `error.message`, and optionally `error.id`. On `IDENTITY_MISMATCH`, reread the concept and reconcile changes before retrying.
