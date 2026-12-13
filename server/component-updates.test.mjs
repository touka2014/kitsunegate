import test from 'node:test';
import assert from 'node:assert/strict';
import { createUpdateChecker, releaseInfo } from './component-updates.mjs';

const listing = ['3.0.9', '3.0.32', '3.5.0', '3.6-dev1', '3.0.10']
  .map(
    (v) =>
      '<a href="/download/' +
      v.slice(0, 3) +
      '/src/haproxy-' +
      v +
      '.tar.gz">source</a>',
  )
  .join('');

test('HAProxy separates upstream stable and same-series patch from Debian revisions', () => {
  const result = releaseInfo(
    'haproxy',
    'HAProxy version 3.0.11-1+deb13u5 2026/11/18',
    listing,
  );
  assert.equal(result.current, '3.0.11');
  assert.equal(result.latest, '3.5.0');
  assert.equal(result.branchLatest, '3.0.32');
  assert.ok(result.updateAvailable && result.branchUpdateAvailable);
  assert.equal(
    releaseInfo('haproxy', 'HAProxy version 3.0.32', listing)
      .branchUpdateAvailable,
    false,
  );
  assert.throws(() => releaseInfo('haproxy', '3.0.1', 'unrelated 6.7.8'));
});

test('Xray compares numeric releases, rejects drafts, pre-releases, and malformed tags', () => {
  const parse = (tag_name, extra = {}) =>
    releaseInfo(
      'xray',
      'Xray 26.11.9 (test)',
      JSON.stringify({ tag_name, ...extra }),
    );
  assert.ok(parse('v26.11.10').updateAvailable);
  assert.equal(parse('v26.9.12').updateAvailable, false);
  assert.equal(parse('v26.11.9').updateAvailable, false);
  assert.throws(() => parse('v26.12.1', { prerelease: true }));
  assert.throws(() => parse('v26.12.1', { draft: true }));
  assert.throws(() => parse('v26.12.1-pre'));
});

test('update checks are manual, per component, deduplicated, bounded and cached', async () => {
  let time = 0;
  const calls = [];
  const check = createUpdateChecker(
    async (url, init) => {
      calls.push(url);
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal);
      assert.deepEqual(Object.keys(init.headers).sort(), [
        'Accept',
        'User-Agent',
      ]);
      return new Response(
        url.includes('github') ? '{"tag_name":"v26.11.10"}' : listing,
      );
    },
    () => time,
  );
  await assert.rejects(check('other', '3.0.11'));
  await assert.rejects(check('haproxy', null));
  assert.deepEqual(calls, []);
  const xray = () => check('xray', 'Xray 26.11.9');
  await Promise.all([xray(), xray(), xray()]);
  time = 599999;
  await xray();
  assert.deepEqual(calls, [
    'https://api.github.com/repos/XTLS/Xray-core/releases/latest',
  ]);
  await check('haproxy', 'HAProxy version 3.0.11');
  assert.equal(calls[1], 'https://www.haproxy.org/');
  time++;
  await xray();
  assert.equal(calls.length, 3);
});

test('an upstream failure is never presented as up to date or cached indefinitely', async () => {
  let time = 0;
  let calls = 0;
  const check = createUpdateChecker(
    async () =>
      ++calls === 1
        ? new Response('busy', { status: 503 })
        : new Response(listing),
    () => time,
  );
  const run = () => check('haproxy', 'HAProxy version 3.0.11');
  await assert.rejects(run());
  await assert.rejects(run());
  assert.equal(calls, 1);
  time = 15000;
  assert.ok((await run()).updateAvailable);
  await assert.rejects(
    createUpdateChecker(async () => new Response('x'.repeat(1048577)))(
      'haproxy',
      '3.0.1',
    ),
    /large/,
  );
});
