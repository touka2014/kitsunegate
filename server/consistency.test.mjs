import test, { after } from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-consistency-'));
process.env.KITSUNEGATE_DATA_DIR = dir;
process.env.KITSUNEGATE_RUNTIME_DIR = path.join(dir, 'runtime');
process.env.KITSUNEGATE_SEED_DEMO_NODES = '0';
const dbApi = await import('./database.mjs');
const {
  db,
  createNode,
  getNodeConfig,
  getState,
  recordNodeHealth,
  getNode,
  updateNode,
  updateGroup,
  updateSettings,
} = dbApi;
const { runtime } = await import('./runtime.mjs');
after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
const link = { uri: 'socks://127.0.0.1:11222' };
const pass = { ok: true, statusCode: 204, latencyMs: 10 };
const conflict = { statusCode: 409 };

test('latest totals use insertion order including sparse groups and a clock rollback', () => {
  db.exec('SAVEPOINT latest');
  try {
    const insert = db.prepare(
      'INSERT INTO traffic_samples(group_id,bytes_in,interval_ms,created_at) VALUES(?,?,1000,?)',
    );
    const old = '2025-01-01T00:00:00.000Z';
    const newer = '2025-02-01T00:00:00.000Z';
    insert.run('grp_us', 5, newer);
    insert.run('grp_us', 10, old);
    for (let i = 0; i < 300; i++) insert.run('grp_jp', i, newer);
    assert.equal(dbApi.getLatestTrafficTotals('grp_us').bytesIn, 10);
    assert.equal(dbApi.getLatestTrafficTotals('grp_jp').bytesIn, 299);
    assert.equal(dbApi.getLatestTrafficTotals('absent').bytesIn, 0);
  } finally {
    db.exec('ROLLBACK TO latest; RELEASE latest');
  }
});

test('saving a language does not read engine secrets', async (t) => {
  createNode('grp_jp', link);
  const calls = t.mock.method(db, 'prepare');
  await runtime.reload(
    'language',
    () => updateSettings({ uiLanguage: 'ko' }),
    (a, b) => a.logLevel !== b.logLevel,
  );
  assert.equal(
    calls.mock.calls.some((c) =>
      c.arguments[0].includes('SELECT * FROM proxy_nodes'),
    ),
    false,
  );
});

test('a failed sampling cycle commits neither partial rows nor in-memory baselines', async () => {
  const r = new runtime.constructor();
  r.status = 'running';
  const start = Date.now() - 1000;
  for (const id of ['grp_us', 'grp_jp', 'grp_sg'])
    r.metrics.set(id, {
      previousAt: start,
      bytesIn: 1000,
      bytesOut: 0,
      previousBytesIn: 0,
      previousBytesOut: 0,
      activeConnections: 0,
      totalConnections: 1,
    });
  db.exec(
    "CREATE TEMP TRIGGER fail_sample BEFORE INSERT ON traffic_samples WHEN new.group_id='grp_jp' BEGIN SELECT raise(ABORT,'write failure'); END",
  );
  try {
    await assert.rejects(r.sampleTraffic(), /write failure/);
    assert.equal(
      db.prepare('SELECT COUNT(*) n FROM traffic_samples').get().n,
      0,
    );
    for (const m of r.metrics.values()) assert.equal(m.previousAt, start);
  } finally {
    db.exec('DROP TRIGGER fail_sample');
  }
  await r.sampleTraffic();
  const rows = db
    .prepare(
      'SELECT created_at, interval_ms, bytes_in_per_second FROM traffic_samples',
    )
    .all();
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((x) => x.created_at)).size, 1);
  for (const row of rows)
    assert.equal(
      Math.round((row.bytes_in_per_second * row.interval_ms) / 1000),
      1000,
    );
  r.sampleGap = true;
  await r.sampleTraffic();
  assert.equal(db.prepare('SELECT COUNT(*) n FROM traffic_samples').get().n, 3);
});

test(
  'a reset builtin client closes its upstream and releases the node counter',
  { timeout: 4000 },
  async (t) => {
    const peers = new Set();
    const upstream = net.createServer({ allowHalfOpen: true }, (socket) => {
      peers.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => peers.delete(socket));
      socket.on('data', (chunk) => socket.write(chunk));
      socket.on('end', () => socket.end('tail'));
    });
    const r = new runtime.constructor();
    const node = createNode('grp_us', link);
    const { server } = r.createGroupServer({ id: 'grp_us' });
    const client = new net.Socket();
    t.after(() => {
      client.destroy();
      for (const socket of peers) socket.destroy();
      server.close();
      upstream.close();
      dbApi.deleteNode(node.id);
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const metrics = {
      nodeConnections: new Map(),
      activeConnections: 0,
      totalConnections: 0,
      bytesIn: 0,
      bytesOut: 0,
    };
    r.metrics.set('grp_us', metrics);
    r.generation = {
      clients: 0,
      ports: new Map([[node.id, upstream.address().port]]),
    };
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const halfClosed = net.connect(server.address().port, '127.0.0.1');
    let response = '';
    halfClosed.on('data', (chunk) => {
      response += chunk;
    });
    halfClosed.end('request');
    await once(halfClosed, 'close');
    assert.equal(response, 'requesttail');
    client.connect(server.address().port, '127.0.0.1');
    client.write('echo');
    await once(client, 'data');
    const closed = new Promise((resolve) =>
      [...peers].at(-1).once('close', resolve),
    );
    const drained = new Promise((resolve) => {
      r.generation.finish = resolve;
      r.generation.retired = true;
    });
    client.resetAndDestroy();
    await Promise.all([closed, drained]);
    assert.equal(r.generation.clients, 0);
    assert.equal(metrics.nodeConnections.size, 0);
  },
);

test('log filtering reuses committed settings and invalidates on rollback or save', (t) => {
  const watcher = t.mock.method(db, 'prepare');
  updateSettings({ logLevel: 'warning' });
  for (let i = 0; i < 100; i++)
    dbApi.addRuntimeLog('engine', 'info', 'filtered');
  assert.ok(
    watcher.mock.calls.filter((call) =>
      call.arguments[0].includes('FROM app_settings'),
    ).length < 5,
  );
  db.exec('SAVEPOINT stage');
  updateSettings({ logLevel: 'info' });
  db.exec('ROLLBACK TO stage; RELEASE stage');
  dbApi.addRuntimeLog('engine', 'info', 'filtered');
  updateSettings({ logLevel: 'info' });
  dbApi.addRuntimeLog('engine', 'info', 'visible');
  assert.deepEqual(
    dbApi.getRuntimeLogs().map((x) => x.message),
    ['visible'],
  );
});

test('retention cleanup yields between batches and rechecks the committed policy', async () => {
  const r = new runtime.constructor();
  updateSettings({ logRetentionDays: 1 });
  const stamp = new Date(Date.now() - 2 * 86400000).toISOString();
  const insert = db.prepare(
    "INSERT INTO runtime_logs (source,level,message,created_at) VALUES ('fixture','info','old',?)",
  );
  db.exec('BEGIN');
  for (let i = 0; i < 2200; i++) insert.run(stamp);
  db.exec('COMMIT');
  const count = () =>
    db
      .prepare("SELECT COUNT(*) n FROM runtime_logs WHERE source='fixture'")
      .get().n;
  r.runCleanup();
  assert.equal(count(), 1200);
  assert.equal(r.maintenance.cleanup.lastSuccess, null);
  updateSettings({ logRetentionDays: 7 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(count(), 1200);
  assert.ok(r.maintenance.cleanup.lastSuccess);
  updateSettings({ logRetentionDays: 1 });
  r.runCleanup();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(count(), 0);
  assert.equal(r.maintenance.cleanup.failures, 0);
});

test('fixed mode ignores obsolete demo references on first selection but never fails over on deletion', () => {
  const id = 'grp_sg';
  assert.equal(getState().groups.find((g) => g.id === id).selectedNodeId, null);
  const n = createNode(id, link);
  createNode(id, link);
  db.exec(
    "UPDATE proxy_groups SET selected_node_id='node_sg1' WHERE id='grp_sg'",
  );
  assert.equal(updateGroup(id, { mode: 'fixed' }).selectedNodeId, n.id);
  dbApi.deleteNode(n.id);
  assert.equal(updateGroup(id, { name: 'renamed' }).selectedNodeId, null);
});

test('failed event writes roll back the health update and preserve the summary', () => {
  const n = createNode('grp_jp', link);
  for (let i = 0; i < 3; i++) recordNodeHealth(n.id, pass, true);
  const previous = getNode(n.id);
  db.exec(
    "CREATE TEMP TRIGGER fail_event BEFORE INSERT ON events BEGIN SELECT raise(ABORT,'event failure'); END",
  );
  try {
    assert.throws(
      () =>
        recordNodeHealth(
          n.id,
          { ok: false, latencyMs: null, error: 'timeout' },
          true,
        ),
      /event failure/,
    );
    assert.deepEqual(getNode(n.id), previous);
  } finally {
    db.exec('DROP TRIGGER fail_event');
  }
  db.exec('SAVEPOINT rejected');
  try {
    dbApi.deleteNode(n.id);
    dbApi.deleteGroup('grp_jp');
  } finally {
    db.exec('ROLLBACK TO rejected; RELEASE rejected');
  }
  recordNodeHealth(n.id, pass, true);
  const summary = db
    .prepare(
      "SELECT occurrences FROM events WHERE node_id=? AND event_type='node.summary'",
    )
    .all(n.id);
  assert.deepEqual(
    summary.map((row) => row.occurrences),
    [2],
  );
});

test('stale edits conflict inside the save queue, health changes do not invalidate config', async () => {
  const g = getState().groups.find((item) => item.id === 'grp_us');
  const node = createNode(g.id, link);
  const old = getNodeConfig(node.id);
  recordNodeHealth(node.id, pass);
  updateNode(node.id, { revision: old.revision, name: 'fresh' });
  assert.throws(() => updateNode(node.id, { ...old, name: 'stale' }), conflict);
  assert.equal(getNode(node.id).name, 'fresh');
  const a = runtime.reload(
    'a',
    () => updateGroup(g.id, { revision: g.revision, listenPort: 6789 }),
    () => false,
  );
  const b = runtime.reload(
    'b',
    () =>
      updateGroup(g.id, {
        revision: g.revision,
        listenPort: g.listenPort,
        name: 'stale',
      }),
    () => false,
  );
  const [saved] = await Promise.all([a, assert.rejects(b, conflict)]);
  assert.equal(
    updateGroup(g.id, { revision: saved.revision, name: 'next' }).listenPort,
    6789,
  );
  const settings = updateSettings({ metricsRetentionDays: 7 });
  updateSettings({ revision: settings.revision, metricsRetentionDays: 30 });
  assert.throws(
    () => updateSettings({ ...settings, uiLanguage: 'ja' }),
    conflict,
  );
  assert.equal(dbApi.getSettings().metricsRetentionDays, 30);
  assert.equal(updateSettings({ uiLanguage: 'ja' }).metricsRetentionDays, 30);
});
