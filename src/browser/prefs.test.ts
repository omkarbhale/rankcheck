import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { disablePreloading, readPreloadingPref } from './prefs.ts';
import { removeTempDir, tempDir } from './testing.ts';

test('turns preloading off in a new profile, and keeps the other preferences of an existing one', async () => {
  const dir = await tempDir();
  try {
    const profile = path.join(dir, 'new');
    assert.equal(await readPreloadingPref(profile), null);
    await disablePreloading(profile);
    assert.equal(await readPreloadingPref(profile), 2);

    const file = path.join(profile, 'Default', 'Preferences');
    await writeFile(file, JSON.stringify({ intl: { a: 1 }, net: { other: true, network_prediction_options: 0 } }));
    await disablePreloading(profile);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
      intl: { a: 1 },
      net: { other: true, network_prediction_options: 2 },
    });

    const corrupt = path.join(dir, 'corrupt');
    await mkdir(path.join(corrupt, 'Default'), { recursive: true });
    await writeFile(path.join(corrupt, 'Default', 'Preferences'), '{"net":');
    await disablePreloading(corrupt);
    assert.equal(await readPreloadingPref(corrupt), 2);
  } finally {
    await removeTempDir(dir);
  }
});
