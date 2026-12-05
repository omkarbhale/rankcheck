import assert from 'node:assert/strict';
import test from 'node:test';
import { screenshotName, slugify } from './names.ts';

test('slug is ASCII-folded, lower case and at most 40 characters', () => {
  assert.equal(slugify('Best Running Shoes!'), 'best-running-shoes');
  assert.equal(slugify('Crème brûlée Straße Øl'), 'creme-brulee-strasse-ol');
  assert.equal(slugify('  --a__b--  '), 'a-b');
  assert.equal(slugify('जूते'), '');
  const long = slugify('abcdefghij abcdefghij abcdefghij abcdef ghij');
  assert.equal(long, 'abcdefghij-abcdefghij-abcdefghij-abcdef');
  assert.ok(slugify('x'.repeat(100)).length === 40);
});

test('name carries the padded row and page, and -a2, -a3 on collision', () => {
  const taken = new Set<string>();
  const next = () => {
    const name = screenshotName(42, 1, 'best running shoes', 'jpeg', (n) => taken.has(n));
    taken.add(name);
    return name;
  };
  assert.equal(next(), '0042-p1-best-running-shoes.jpg');
  assert.equal(next(), '0042-p1-best-running-shoes-a2.jpg');
  assert.equal(next(), '0042-p1-best-running-shoes-a3.jpg');
  assert.equal(
    screenshotName(7, 2, 'जूते', 'png', () => false),
    '0007-p2.png',
  );
});
