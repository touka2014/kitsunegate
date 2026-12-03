import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { measureNodeSpeed, speedOptions } from './speedtest.mjs';

// All hostnames are deliberately unresolvable. Only this SOCKS adapter can
// reach the HTTP fixture, including the concurrent probe during the upload.
async function fixture(serve, run) {
  const sockets = new Set();
  const cooldowns = new Map();
  const target = http.createServer(serve);
  const proxy = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.write(Buffer.from([5, 0]));
      socket.once('data', (request) => {
        assert.match(
          request.subarray(5, 5 + request[4]).toString(),
          /\.invalid$/,
        );
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
        target.emit('connection', socket);
      });
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  try {
    await run(
      (
        url,
        options = {},
        durationLimitMs = 30000,
        signal = AbortSignal.timeout(5000),
      ) =>
        measureNodeSpeed(
          proxy.address().port,
          {
            ...speedOptions({
              source: 'custom',
              url,
              downloadMB: 10,
              uploadMB: 2,
              ...options,
            }),
            downloadUrl: new URL(url),
          },
          signal,
          {
            origin: 'http://cf.invalid',
            durationLimitMs,
            cooldowns,
          },
        ),
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
  }
}

test('manual measurement options only accept supported sources and HTTP(S) file URLs', () => {
  const defaults = speedOptions({});
  assert.equal(defaults.downloadUrl.hostname, 'speed.cloudflare.com');
  assert.deepEqual(
    [defaults.downloadBytes, defaults.uploadBytes],
    [50_000_000, 10_000_000],
  );
  assert.equal(
    speedOptions({ source: 'cachefly', downloadMB: 100, uploadMB: 25 })
      .downloadUrl.pathname,
    '/100mb.test',
  );
  for (const options of [
    { source: 'cachefly', downloadMB: 250 },
    { downloadMB: '50' },
    { downloadMB: 0 },
    { uploadMB: 100 },
    { uploadMB: null },
  ])
    assert.throws(() => speedOptions(options), /Invalid/);
  for (const url of [
    'file:///test',
    'https://secret@somewhere.invalid',
    '',
    '//relative',
  ]) {
    assert.throws(() => speedOptions({ source: 'custom', url }), /Invalid/);
  }
  assert.throws(() => speedOptions({ source: 'other' }), /Invalid/);
});

test('speed test streams a bounded custom download and measures HTTP latency during the POST', async () => {
  let uploaded = 0;
  await fixture(
    (req, res) => {
      if (req.method === 'POST') {
        assert.equal(req.headers.host, 'cf.invalid');
        req.on('data', (chunk) => {
          uploaded += chunk.length;
        });
        req.on('end', () => setTimeout(() => res.end('ok'), 220));
      } else if (req.url === '/file') {
        assert.equal(req.headers.host, 'files.invalid');
        assert.equal(req.headers.range, 'bytes=0-9999999');
        res.end(Buffer.alloc(10_100_000));
      } else res.end();
    },
    async (run) => {
      const r = await run('http://files.invalid/file');
      assert.deepEqual(r.errors, {});
      assert.equal(r.download.bytes, 10_000_000);
      assert.equal(r.download.reason, 'limit');
      assert.equal(uploaded, 2_000_000);
      assert.equal(r.upload.bytes, uploaded);
      assert.ok(r.download.mbps > 0 && r.upload.mbps > 0 && r.idleMs > 0);
      assert.ok(r.loadedSamples >= 1 && r.loadedMs > 0);
    },
  );
});

test('rate-limited Cloudflare is not retried and an independent download can still succeed', async () => {
  let refused = 0;
  await fixture(
    (req, res) => {
      if (req.headers.host === 'cf.invalid') {
        refused++;
        res.writeHead(429, { 'retry-after': '60' });
      }
      res.end('sample');
    },
    async (run) => {
      const r = await run('http://files.invalid/file');
      assert.equal(refused, 1);
      assert.equal(r.download.bytes, 6);
      assert.equal(r.download.reason, 'eof');
      assert.equal(r.upload, null);
      assert.equal(r.loadedMs, null);
      assert.match(r.errors.idleMs, /429.*60/);
      const next = await run('http://files.invalid/file');
      assert.equal(refused, 1);
      assert.equal(next.download.bytes, 6);
      assert.match(next.errors.upload, /429/);
    },
  );
});

test('a short HTTP 200 placeholder from a preset is not reported as bandwidth', async () => {
  await fixture(
    (req, res) => {
      assert.match(req.headers['user-agent'], /KitsuneGate/);
      if (req.headers.host === 'cf.invalid') res.writeHead(403);
      res.end('100mb\n\n');
    },
    async (run) => {
      const report = await run('http://files.invalid/file', {
        source: 'cachefly',
      });
      assert.equal(report.download, null);
      assert.match(report.errors.download, /incomplete test file/);
    },
  );
});

test('time-limited measurements include partial downloads and only acknowledged POSTs', async () => {
  let posts = 0;
  await fixture(
    (req, res) => {
      if (req.method === 'POST') {
        posts++;
        req.resume();
        if (posts === 1) req.on('end', () => res.end('ok'));
      } else if (req.url === '/file') {
        res.write(Buffer.alloc(12345));
      } else res.end();
    },
    async (run) => {
      const r = await run('http://files.invalid/file', {}, 300);
      assert.deepEqual(r.errors, {});
      assert.equal(posts, 2);
      for (const [transfer, bytes] of [
        [r.download, 12345],
        [r.upload, 256000],
      ]) {
        assert.equal(transfer.bytes, bytes);
        assert.equal(transfer.reason, 'time');
        assert.ok(transfer.durationMs >= 220);
        assert.equal(transfer.mbps, (bytes * 0.008) / transfer.durationMs);
      }
    },
  );
});

test('Cloudflare uses bounded GETs until the selected total is reached', async () => {
  const sizes = [];
  const segment = Buffer.alloc(50_000_000);
  await fixture(
    (req, res) => {
      if (req.url.startsWith('/file?')) {
        const n = Number(
          new URL(req.url, 'http://cf.invalid').searchParams.get('bytes'),
        );
        sizes.push(n);
        res.end(segment.subarray(0, n));
      } else if (req.method === 'POST') {
        req.resume();
        req.on('end', () => res.end('ok'));
      } else res.end();
    },
    async (run) => {
      const r = await run('http://cf.invalid/file', {
        source: 'cloudflare',
        downloadMB: 100,
      });
      assert.deepEqual(r.errors, {});
      assert.deepEqual(sizes, [50_000_000, 50_000_000]);
      assert.equal(r.download.bytes, 100_000_000);
    },
  );
});
