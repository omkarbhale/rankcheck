// `pacing.active_hours`: a daily window of local time such as "08:30-18:30". It may cross midnight.
import { ConfigError } from '../contracts/index.ts';

export interface ActiveHours {
  /** Minutes after local midnight; the window includes the start and excludes the end. */
  start: number;
  end: number;
}

/** null means any time. */
export function parseActiveHours(text: string): ActiveHours | null {
  if (text.trim() === '') return null;
  const match = /^\s*(\d{1,2}):([0-5]\d)\s*-\s*(\d{1,2}):([0-5]\d)\s*$/.exec(text);
  if (match) {
    const [h1, m1, h2, m2] = match.slice(1).map(Number) as [number, number, number, number];
    const start = h1 * 60 + m1;
    const end = h2 * 60 + m2;
    if (start < 24 * 60 && end <= 24 * 60 && start !== end) return { start, end };
  }
  throw new ConfigError({ 'pacing.active_hours': 'expected a time window such as "08:30-18:30", or ""' });
}

export function insideHours(hours: ActiveHours | null, ms: number): boolean {
  if (!hours) return true;
  const date = new Date(ms);
  const minute = date.getHours() * 60 + date.getMinutes();
  return hours.start < hours.end
    ? minute >= hours.start && minute < hours.end
    : minute >= hours.start || minute < hours.end;
}

/** The first moment at or after `ms` that is inside the window. */
export function nextOpening(hours: ActiveHours | null, ms: number): number {
  if (!hours || insideHours(hours, ms)) return ms;
  const date = new Date(ms);
  const opening = (daysLater: number): number =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate() + daysLater, 0, hours.start).getTime();
  const today = opening(0);
  return today > ms ? today : opening(1);
}
