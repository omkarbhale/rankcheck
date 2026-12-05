# packaging

Owned by WP12 in [docs/work-packages.md](../docs/work-packages.md). Builds the one zip the friend double-clicks, laid out as in the design's [Stack and packaging](../docs/design.md#stack-and-packaging).

| File | Use |
|---|---|
| `build.mjs` | `npm run build`: bundles `src/main.ts` into `app\rankcheck.mjs` and writes `dist/rankcheck-<version>-win-x64.zip`. Fails over 45 MB. |
| `fetch-node.mjs` | Downloads the newest official Node.js 24 `win-x64` zip, checks it against `SHASUMS256.txt` and takes `node.exe` out. `build.mjs` calls it; `--node <node.exe>` skips it. |
| `zip.mjs` | The ZIP writing and reading both need, so packaging works the same on every platform without another dependency. |
| `Start rankcheck.cmd`, `README.txt` | Copied into the zip with CRLF line endings. |
| `smoke.ps1` | Windows check of a built zip, run by CI: the bundled `node.exe` and `.cmd` start the app, the window opens, the setup check passes (with the stand-in extension), a second start stays single and Quit ends everything. |

## What the application can rely on in the zip

- The static UI is every file of `ui/` except `*.test.*` and `*.md`, in the folder `ui` next to `rankcheck.mjs`.
- `rankcheck.mjs` is one file with all dependencies. No `node_modules` exists, and nothing else is read relative to the sources, so a new file that has to be read at run time needs adding to `build.mjs`.
- `import.meta.url` in any module becomes the bundle's own URL. A module that finds files relative to itself must work both from `src/` and from `app/`.
- The bundle is not minified, because the SERP page scripts are functions turned into text.

## Releasing

Set the version in `package.json`, then push the tag `v<version>`. `release.yml` runs CI, builds the zip and attaches it to a draft release on GitHub. Publish the draft to hand it over. Every CI run also keeps the zip as the artifact `rankcheck-win-x64`.
