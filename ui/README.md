# ui

Owned by WP10 in [docs/work-packages.md](../docs/work-packages.md), except `handoff-view.js`, which belongs to WP8.

The single window: plain ES modules, no framework and no build step. `start.js` is the entry: it loads `app.js`, the shell, only when the address carries a token, and otherwise shows `no-access.js`, the way back to the real window; `run.js`, `attention.js`, `metrics.js`, `settings.js` and `setup.js` are the screens; `format.js` holds the pure helpers. Served by `src/server`.
