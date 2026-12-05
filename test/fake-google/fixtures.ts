// Loads test/fixtures/serp pages and fills their placeholders.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/serp', import.meta.url));

export interface FixtureValues {
  query?: string; // fills __QUERY__ (HTML-escaped) and __QUERY_URL__ (percent-encoded)
  continueUrl?: string; // fills __CONTINUE__ (HTML-escaped)
}

const escapeHtml = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function renderFixture(name: string, values: FixtureValues = {}, dir: string = FIXTURE_DIR): string {
  const query = values.query ?? '';
  return readFileSync(join(dir, `${name}.html`), 'utf8').replace(
    /__(QUERY|QUERY_URL|CONTINUE)__/g,
    (_, key: string) => {
      if (key === 'QUERY') return escapeHtml(query);
      if (key === 'QUERY_URL') return encodeURIComponent(query);
      return escapeHtml(values.continueUrl ?? '');
    },
  );
}
