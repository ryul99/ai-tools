# shared/

Code shared by the plugins in this repository. Plugins import it through a symlink at the plugin root, for example `plugins/okf-wiki-handoff/shared -> ../../shared`, and never reference paths outside the plugin directory directly (`../../shared/...` from a file in another plugin would break if a plugin directory were copied on its own). The repository as a whole is the unit of distribution, so the symlink target always exists inside it.

Two layers, with different rules:

- `core/` — plain TypeScript with no imports, safe for any host.
- `pi/` — imports `@earendil-works/pi-*`; used by the Pi extensions only.

Keep both dependency-light. If something needs the network, the filesystem, or host-specific APIs, it belongs in a plugin, not here.

Checks from the repo root: `npm run typecheck` and `npm test` (`node --test shared/`).
