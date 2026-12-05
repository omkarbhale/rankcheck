import assert from 'node:assert/strict';
import test from 'node:test';
import { blockableDomains, blockPatterns, isAllowedNavigation, isBlockedRequest, normaliseDomain } from './guards.ts';

test('allows only results, sorry and consent pages', () => {
  const allowed = [
    'https://www.google.co.in/search?q=a&start=10',
    'https://www.google.co.in/sorry/index?continue=x',
    'https://consent.google.com/ml?continue=x',
    'https://consent.google.co.uk/',
    'https://consent.google.com.au/save',
    'https://consent.google.de/',
  ];
  for (const url of allowed) assert.equal(isAllowedNavigation(url, 'www.google.co.in'), true, url);
  const refused = [
    'https://www.google.co.in/',
    'https://www.google.co.in/search',
    'https://www.google.co.in/url?q=x',
    'https://www.google.co.in/goto?url=x',
    'https://www.google.co.in/searching?q=a',
    'https://www.google.com/search?q=a',
    'http://www.google.co.in/search?q=a',
    'https://www.google.co.in:444/search?q=a',
    'https://user@www.google.co.in/search?q=a',
    'https://consent.google.evil.example/',
    'https://consent.google.com.evil.example/',
    'https://www.google.co.in.evil.example/search?q=a',
    'https://example.com/search?q=a',
    'javascript:alert(1)',
    'data:text/html,x',
    'not a url',
  ];
  for (const url of refused) assert.equal(isAllowedNavigation(url, 'www.google.co.in'), false, url);
});

test('normalises row domains', () => {
  assert.equal(normaliseDomain(' WWW.Example.COM. '), 'example.com');
  assert.equal(normaliseDomain('bücher.example'), 'xn--bcher-kva.example');
  for (const bad of ['', 'https://example.com', 'example.com/path', 'a b', '*.example.com', 'example.com:80']) {
    assert.equal(normaliseDomain(bad), null, bad);
  }
});

test('never blocks the search host itself', () => {
  assert.deepEqual(blockableDomains(['google.com', 'www.google.com', 'Example.com'], 'www.google.com'), [
    'example.com',
  ]);
  assert.deepEqual(blockableDomains(['support.google.com'], 'www.google.com'), ['support.google.com']);
});

test('blocks a domain, its subdomains and the redirectors, and nothing that only mentions them', () => {
  const domains = ['example.com'];
  for (const url of [
    'https://example.com/',
    'http://a.b.example.com:8080/x',
    'https://example.com./',
    'https://www.google.com/url?sa=t&url=x',
    'https://www.google.co.uk/goto?url=x',
    'https://google.com/url?q=x',
  ]) {
    assert.equal(isBlockedRequest(url, domains), true, url);
  }
  for (const url of [
    'https://www.google.com/search?q=https://example.com/',
    'https://notexample.com/',
    'https://example.com.evil.example/',
    'https://www.google.com/urlaub',
    'https://other.example/url?x=1',
    'https://www.gstatic.com/a.js',
  ]) {
    assert.equal(isBlockedRequest(url, domains), false, url);
  }
  const patterns = blockPatterns(domains);
  assert.ok(patterns.includes('*://*.example.com/*'));
  assert.ok(patterns.includes('*://*.google.*/goto*'));
});
