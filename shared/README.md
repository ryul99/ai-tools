# Shared code

Plugins import shared code through a symlink at their root:
`shared -> ../../shared`. Distribute the whole repository; copying a plugin
alone breaks the link.

- `core/`: host-neutral TypeScript. Only relative imports within `core/`;
  no external packages or host APIs.
- `pi/`: Pi-specific helpers using `@earendil-works/pi-*`. Register tools with
  `registerTool(pi, tool)` from `pi/tools.ts` to prefer strict JSON Schema
  sampling on providers that support it.

Keep dependencies minimal. Network and filesystem access belong in plugins.

## Checks

Run from the repository root:

```sh
npm run typecheck
npm test
```

With the [pinned `okf` CLI](../README.md#requirements) on `PATH`, run
`npm run test:okf`. These integration tests use a temporary bundle; they
neither modify your wiki nor install tools.
