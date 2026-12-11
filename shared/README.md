# shared/

Code shared by the plugins in this repository. Plugins import it through a symlink at the plugin root, for example `plugins/okf-wiki-handoff/shared -> ../../shared`. A plugin never references paths outside its own directory: a copied plugin directory would break on `../../shared`. The repository as a whole is the unit of distribution, so the symlink target always exists inside it.

Two layers, with different rules:

- `core/` — host-neutral TypeScript with no external package or host API imports. Relative imports within `core/` are allowed.
- `pi/` — imports `@earendil-works/pi-*`; used by the Pi extensions only.

Keep both dependency-light. If something needs the network, the filesystem, or host-specific APIs, it belongs in a plugin, not here.

Checks from the repo root: `npm run typecheck` and `npm test`.

With the pinned `okf` CLI release on `PATH`, run `npm run test:okf` for the
handoff integration tests. They use a temporary bundle and do not modify your
wiki or install tools.
