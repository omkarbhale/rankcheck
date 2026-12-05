# src/serp

Owned by WP5 in [docs/work-packages.md](../../docs/work-packages.md).

| Export | File | Use |
|---|---|---|
| `SERP_ANALYSE_SOURCE` | `analyse.page.ts` | Evaluate in the page as `(source)(SerpPageScriptOptions)`; returns `SerpAnalysis` by value. |
| `SERP_DECORATE_SOURCE` | `decorate.page.ts` | Evaluate as `(source)(Decoration)`. |
| `domainOf`, `matchTarget` | `match.ts` | `DomainOf` and `MatchTarget`, on the Node side. |

- Analyse before decorating the same document. Analysis marks each item with `data-rankcheck-index`, and `highlightIndex` outlines the marked element. Without a mark, only `fallbackNumbers.resultSelector` can locate it.
- `SerpItem.host` and `domainOf` give internationalised names in ASCII (`xn--`) form.
- The page script cannot see the HTTP status: treating HTTP 429 as a hard block is up to the caller.
