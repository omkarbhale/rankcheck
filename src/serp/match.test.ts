import assert from 'node:assert/strict';
import test from 'node:test';
import type { MatchMode, SerpItem } from '../contracts/index.ts';
import { domainOf, matchTarget } from './match.ts';

const item = (index: number, host: string | null, text = host ?? ''): SerpItem => ({
  index,
  builtinRank: index + 1,
  extensionRank: null,
  extensionHighlighted: false,
  shownUrl: host === null ? '' : `https://${host}`,
  host,
  title: '',
  text,
});

const rankOf = (hosts: (string | null)[], domain: string, mode: MatchMode): number | null =>
  matchTarget(
    hosts.map((host, index) => item(index, host)),
    domain,
    mode,
  )?.builtinRank ?? null;

test('domainOf lower-cases the host and drops www.', () => {
  assert.equal(domainOf('https://www.Example.com/x'), 'example.com');
  assert.equal(domainOf('  http://Shop.Example.co.uk:8080/a?b=1#c '), 'shop.example.co.uk');
  assert.equal(domainOf('www.example.com'), 'example.com');
  assert.equal(domainOf('example.com/path'), 'example.com');
  assert.equal(domainOf('example.com:8080/path'), 'example.com');
  assert.equal(domainOf('//www.example.com/x'), 'example.com');
  assert.equal(domainOf('https://example.com./'), 'example.com');
  assert.equal(domainOf('https://www2.example.com'), 'www2.example.com');
});

test('domainOf writes internationalised names in ASCII form', () => {
  assert.equal(domainOf('https://www.Bücher.example/x'), 'xn--bcher-kva.example');
  assert.equal(domainOf('xn--bcher-kva.example'), 'xn--bcher-kva.example');
  assert.equal(domainOf('https://пример.рф'), 'xn--e1afmkfd.xn--p1ai');
});

test('domainOf returns null for cells that are not web addresses', () => {
  for (const cell of [
    '',
    '   ',
    'n/a',
    'not a url',
    'localhost',
    'https://192.168.0.1/',
    'mailto:a@example.com',
    'info@example.com',
    'ftp://example.com',
    'file:///C:/x.html',
    'https://',
  ]) {
    assert.equal(domainOf(cell), null, JSON.stringify(cell));
  }
});

test('host mode matches the domain and its subdomains, ignoring www.', () => {
  assert.equal(rankOf(['other.test', 'example.com'], 'example.com', 'host'), 2);
  assert.equal(rankOf(['shop.example.com', 'example.com'], 'example.com', 'host'), 1);
  assert.equal(rankOf(['example.com'], 'WWW.Example.com', 'host'), 1);
  assert.equal(rankOf(['example.com'], 'shop.example.com', 'host'), null);
});

test('host-exact mode matches equal hosts only', () => {
  assert.equal(rankOf(['shop.example.com', 'example.com'], 'example.com', 'host-exact'), 2);
  assert.equal(rankOf(['shop.example.com'], 'www.example.com', 'host-exact'), null);
});

test('look-alike domains do not match by host', () => {
  const lookAlikes = ['myexample.com', 'example.com.evil.test', 'example.co', 'examplexcom.test', null];
  assert.equal(rankOf(lookAlikes, 'example.com', 'host'), null);
  assert.equal(rankOf(lookAlikes, 'example.com', 'host-exact'), null);
});

test('extension-text mode reproduces the substring rule over the whole text', () => {
  const items = [item(0, 'other.test', 'Cheaper than example.com'), item(1, 'example.com')];
  assert.equal(matchTarget(items, 'www.example.com', 'extension-text')?.index, 0);
  assert.equal(matchTarget(items, 'absent.test', 'extension-text'), null);
});

test('internationalised hosts match in either spelling of the domain', () => {
  // The page script reports hosts in ASCII form.
  assert.equal(rankOf(['xn--bcher-kva.example'], 'Bücher.example', 'host'), 1);
  assert.equal(rankOf(['shop.xn--bcher-kva.example'], 'xn--bcher-kva.example', 'host'), 1);
  // Cyrillic 'а' makes a different domain that looks the same.
  assert.equal(rankOf([domainOf('https://exаmple.com')], 'example.com', 'host'), null);
});

test('an unusable domain matches nothing', () => {
  assert.equal(matchTarget([item(0, null, '')], '', 'extension-text'), null);
  assert.equal(matchTarget([item(0, 'example.com')], 'n/a', 'host'), null);
});
