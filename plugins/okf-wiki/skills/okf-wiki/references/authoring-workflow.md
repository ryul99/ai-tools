# Authoring concepts

Preview every write with `--dry-run`. Review the result, then repeat the same command without that flag. Run `okf check` after changes.

## Start a bundle or concept

For a new bundle, inspect the target first. `okf init knowledge --dry-run` previews the root `index.md`. Never overwrite an existing index.

From the bundle root, choose a nonempty type and reuse existing tags where appropriate:

```sh
okf tags --counts
okf create tables/orders --type "BigQuery Table" --title Orders --tag sales --body-file orders.md --dry-run
```

Omit `--body-file` to start without prose. Creating a concept does not update navigation or logs.

## Edit an existing concept

Read the body and its file identity together:

```sh
okf get tables/orders --fields id,identity,meta,body --format json
```

Save `items[0].identity` as `$identity`. For a body edit, copy `items[0].body` exactly to a temporary file, edit it, then preview the replacement:

```sh
okf update tables/orders --body-file "$file" --if-match "$identity" --dry-run
```

A body-only update preserves frontmatter bytes. Use `--body-file -` for stdin. Add `--warnings-as-errors` to block new link or citation warnings.

## Change metadata and tags

Use dotted keys without the `meta.` prefix. Combine related edits in one update:

```sh
okf update tables/orders --set owner=data-platform --unset stale_after \
  --add-tag curated --remove-tag draft --if-match "$identity" --dry-run
```

`--set` writes strings. For typed values, use JSON instead of change flags:

```sh
printf '%s' '{"set":{"custom.enabled":true},"add_tags":["curated"]}' | \
  okf update tables/orders --input - --if-match "$identity" --dry-run
```

Both `create` and `update` accept `--input FILE` with `set` (object), `add_tags` (array), and `body` (string). Updates also accept `unset` and `remove_tags` arrays and `if_match` instead of `--if-match`. Never set and remove the same key or tag.

If the identity changed, reread the concept, merge your edits, and preview again with the new identity.
