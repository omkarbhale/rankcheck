# src/metrics

Owned by WP9 in [docs/work-packages.md](../../docs/work-packages.md).

- `computeMetrics(events, nowMs, remainingRows?)` derives every figure from the journal. What each figure means is in [docs/interfaces.md](../../docs/interfaces.md#metrics-contractsmetricsts).
- `historyLine(events)` makes the `history.csv` line for the last session, and `appendHistory(path, line)` writes it.
