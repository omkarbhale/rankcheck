// Half-open time spans in epoch milliseconds. A span list returned by these functions is sorted and disjoint.
export interface Span {
  start: number;
  end: number;
}

export function union(...lists: readonly (readonly Span[])[]): Span[] {
  const spans = lists
    .flat()
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}

/** The parts of `spans` (sorted and disjoint) inside [from, to). */
export function clip(spans: readonly Span[], from: number, to: number): Span[] {
  const inside: Span[] = [];
  for (const span of spans) {
    const start = Math.max(span.start, from);
    const end = Math.min(span.end, to);
    if (end > start) inside.push({ start, end });
  }
  return inside;
}

/** `spans` without `holes`; both sorted and disjoint. */
export function subtract(spans: readonly Span[], holes: readonly Span[]): Span[] {
  const rest: Span[] = [];
  for (const span of spans) {
    let from = span.start;
    for (const hole of clip(holes, span.start, span.end)) {
      if (hole.start > from) rest.push({ start: from, end: hole.start });
      from = hole.end;
    }
    if (span.end > from) rest.push({ start: from, end: span.end });
  }
  return rest;
}

export const duration = (spans: readonly Span[]): number => spans.reduce((sum, s) => sum + s.end - s.start, 0);
