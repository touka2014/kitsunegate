import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { once } from 'node:events';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kitsunegate-test-'));
process.env.KITSUNEGATE_DATA_DIR = dir;
process.env.KITSUNEGATE_RUNTIME_DIR = path.join(dir, 'runtime');
process.env.KITSUNEGATE_SEED_DEMO_NODES = '0';
const {
  db,
  createNode,
  updateNode,
  deleteNode,
  getNode,
  getState,
  deleteGroup,
  updateGroup,
  recordNodeHealth,
  getTrafficTrend,
} = await import('./database.mjs');
const { runtime } = await import('./runtime.mjs');
after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('recovery is bounded, cancels on shutdown and cannot replace a newer generation', async (t) => {
  const isolated = new runtime.constructor();
  const failed = {};
  isolated.status = 'error';
  isolated.generation = failed;
  let calls = 0;
  t.mock.method(isolated, 'writeLog', () => {});
  t.mock.method(isolated, 'apply', async () => { calls++; throw new Error('not ready'); });
  t.mock.timers.enable({apis: ['setTimeout']});
  isolated.scheduleRecovery(failed);
  isolated.generation = {};
  t.mock.timers.tick(1000);
  await isolated.queue;
  assert.equal(calls, 0);
  isolated.generation = failed;
  isolated.scheduleRecovery(failed);
  isolated.scheduleRecovery(failed);
  for (const ms of [1000, 3000, 10000, 30000, 60000, 60000]) {
    t.mock.timers.tick(ms);
    await isolated.queue;
  }
  assert.equal(calls, 5);
  assert.match(isolated.lastError, /repeated proxy failures/);
  isolated.recoveryAttempts = [];
  isolated.scheduleRecovery(failed);
  isolated.generation = null;
  await isolated.stop();
  assert.equal(isolated.recoveryTimer, null);
});

test('route handoff waits for a ready replacement before disabling the old route', async (t) => {
  const isolated = new runtime.constructor();
  isolated.status = 'running';
  isolated.useHAProxy = true;
  isolated.generation = {};
  isolated.groups = () => [{
    id: 'test', enabled: true, mode: 'latency_best', latency_tolerance: 50,
    nodes: [
      { id: 'old', enabled: true, latency_ms: 350 },
      { id: 'new', enabled: true, latency_ms: 100 },
    ],
  }];
  let status = 'DOWN';
  const commands = [];
  t.mock.method(isolated, 'haproxyCommand', async (command) => {
    commands.push(command);
    return command === 'show stat' ? `# pxname,svname,status\npool_test,new,${status}\n` : '';
  });
  await isolated.syncRoutes('test');
  assert.deepEqual(commands, ['enable server pool_test/new', 'show stat']);
  status = 'UP';
  commands.length = 0;
  await isolated.syncRoutes('test');
  assert.deepEqual(commands, ['enable server pool_test/new', 'show stat', 'disable server pool_test/old']);
});

test('an already failed route is disabled even while the replacement is DOWN', async () => {
  const r = new runtime.constructor();
  r.status = 'running';
  r.useHAProxy = true;
  r.generation = {};
  r.selectedByGroup.set('pool', { id: 'old', since: 0 });
  r.groups = () => [
    {
      id: 'pool',
      enabled: true,
      mode: 'latency_best',
      nodes: [
        { id: 'old', enabled: true, health_status: 'unhealthy' },
        { id: 'new', enabled: true, health_status: 'healthy', latency_ms: 50 },
      ],
    },
  ];
  const commands = [];
  r.haproxyCommand = async (command) => {
    commands.push(command);
    return command === 'show stat'
      ? '# pxname,svname,status\npool_pool,new,DOWN\n'
      : '';
  };
  await r.syncRoutes('pool');
  assert.ok(commands.includes('disable server pool_pool/old'));
  assert.ok(commands.includes('enable server pool_pool/new'));
  assert.notEqual(r.selectedByGroup.get('pool')?.id, 'new');
});

test('all settled nodes get a route sync even if a sibling fails to persist', async () => {
  const r = new runtime.constructor();
  let completed = false,
    synced = false;
  r.groups = () => [
    {
      id: 'pool',
      nodes: [
        { id: 'a', enabled: true },
        { id: 'b', enabled: true },
      ],
    },
  ];
  r.testNode = async (id) => {
    if (id === 'a') throw new Error('fixture write error');
    await new Promise((resolve) => setImmediate(resolve));
    completed = true;
  };
  r.syncRoutes = async () => {
    synced = completed;
  };
  await assert.rejects(r.testGroup('pool'), /fixture write error/);
  assert.equal(synced, true);
});

test('unusable links are rejected before insertion, including disabled links', () => {
  const count = getState().groups[0].nodes.length;
  assert.throws(
    () =>
      createNode('grp_us', {
        uri: 'vless://id@example.org:443?security=reality',
        enabled: false,
      }),
    /public key/i,
  );
  assert.equal(getState().groups[0].nodes.length, count);
});

test('split status line, explicit expected status, draft isolation, and all-down fixed routing', async () => {
  const pendingRequest = Promise.withResolvers();
  const stub = net.createServer((socket) => {
    let step = 0;
    socket.on('error', () => {});
    socket.on('data', (data) => {
      if (++step === 1) {
        socket.write(Buffer.from([5, 0]));
        return;
      }
      if (step === 2) {
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
        return;
      }
      if (data.toString().startsWith('GET /pending ')) {
        pendingRequest.resolve(socket);
        return;
      }
      const status = data.toString().includes('GET /bad')
        ? '407 Proxy Authentication Required'
        : '204 No Content';
      socket.write('HTTP/1.');
      setTimeout(
        () => socket.end('1 ' + status + '\r\nConnection: close\r\n\r\n'),
        15,
      );
    });
  });
  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  try {
    const n = createNode('grp_us', {
      uri: 'socks://127.0.0.1:1080',
      adapterPort: stub.address().port,
    });
    runtime.generation = {
      ports: new Map([[n.id, stub.address().port]]),
      core: { pid: 1, exitCode: null, signalCode: null },
    };
    updateGroup('grp_us', {
      probeUrls: ['http://probe.invalid/generate_204'],
      riseThreshold: 1,
      fallThreshold: 1,
      mode: 'fixed',
      selectedNodeId: n.id,
    });
    assert.equal((await runtime.testNode(n.id)).healthStatus, 'healthy');
    const draft = await runtime.testGroup('grp_us', {
      probe_urls: ['http://probe.invalid/bad'],
      probe_timeout: 2,
    });
    assert.equal(draft.results[0].probe.statusCode, 407);
    assert.equal(draft.results[0].probe.ok, false);
    assert.equal(draft.results[0].healthStatus, 'healthy');
    assert.equal(
      (
        await runtime.testGroup('grp_us', {
          probe_urls: ['http://probe.invalid/ok 200'],
          probe_timeout: 2,
        })
      ).results[0].probe.ok,
      false,
    );
    updateGroup('grp_us', {
      probeUrls: ['http://probe.invalid/bad', 'http://probe.invalid/generate_204'],
    });
    const fallback = await runtime.testNode(n.id);
    assert.equal(fallback.healthStatus, 'healthy');
    assert.equal(fallback.failureCount, 0);
    assert.deepEqual(fallback.probe.attempts.map((p) => p.statusCode), [407, 204]);
    updateGroup('grp_us', {
      probeUrls: ['http://probe.invalid/bad', 'http://probe.invalid/bad-again'],
    });
    const failed = await runtime.testNode(n.id);
    assert.equal(failed.failureCount, 1);
    assert.equal(failed.healthStatus, 'unhealthy');
    assert.equal(runtime.selectNode({ id: 'grp_us' }, {}), null);
    updateGroup('grp_us', { probeUrls: ['http://probe.invalid/pending'] });
    const pendingReport = runtime.testGroup('grp_us');
    const socket = await pendingRequest.promise;
    deleteNode(n.id);
    runtime.generation = { ports: new Map() };
    socket.end('HTTP/1.1 204 No Content\r\n\r\n');
    const { results } = await pendingReport;
    assert.equal(results[0].id, n.id);
    assert.equal(results[0].probe.statusCode, 204);
    assert.equal(results[0].successCount, undefined);
  } finally {
    runtime.generation = null;
    await new Promise((resolve) => stub.close(resolve));
  }
});

test('entering fixed mode defaults to the highest-priority enabled node and remembers a manual choice', () => {
  const group = 'grp_us';
  const switchMode = (mode) => updateGroup(group, { mode }).selectedNodeId;
  switchMode('load_balance');
  const link = { uri: 'socks://127.0.0.1:1080' };
  const disabled = createNode(group, { ...link, priority: 1, enabled: false });
  assert.equal(switchMode('fixed'), null);
  switchMode('fallback');
  const alternate = createNode(group, { ...link, priority: 5 });
  const preferred = createNode(group, { ...link, priority: 2 });
  assert.equal(switchMode('fixed'), preferred.id);
  updateGroup(group, { selectedNodeId: alternate.id });
  switchMode('latency_best');
  assert.equal(switchMode('fixed'), alternate.id);
  for (const n of [disabled, alternate, preferred]) deleteNode(n.id);
});

test('retargeting a node clears former health, selection can be cleared, and routing inputs are validated', () => {
  const node = createNode('grp_jp', { uri: 'socks://127.0.0.1:20001' });
  updateGroup('grp_jp', {
    riseThreshold: 1,
    mode: 'fixed',
    selectedNodeId: node.id,
  });
  recordNodeHealth(node.id, { ok: true, statusCode: 204, latencyMs: 5 });
  updateNode(node.id, { name: 'renamed', uri: 'socks://127.0.0.1:20001' });
  assert.equal(getNode(node.id).healthStatus, 'healthy');
  updateNode(node.id, { uri: 'socks://127.0.0.1:20002' });
  assert.equal(getNode(node.id).healthStatus, 'unknown');
  assert.equal(getNode(node.id).latencyMs, null);
  assert.equal(
    updateGroup('grp_jp', { selectedNodeId: null }).selectedNodeId,
    null,
  );
  updateGroup('grp_jp', { selectedNodeId: node.id });
  deleteNode(node.id);
  assert.equal(
    getState().groups.find((g) => g.id === 'grp_jp').selectedNodeId,
    null,
  );
  assert.throws(
    () => createNode('grp_jp', { uri: 'socks://localhost', priority: -1 }),
    /priority/,
  );
  assert.throws(
    () => createNode('grp_jp', { uri: 'socks://localhost', weight: 1.5 }),
    /weight/,
  );
});

test('traffic rates weight coverage, split crossing intervals and preserve missing buckets', () => {
  const base = Math.floor(Date.now() / 60000) * 60000 - 120000;
  const insert = db.prepare(
    'INSERT INTO traffic_samples(group_id,bytes_in,bytes_out,active_connections,total_connections,bytes_in_per_second,bytes_out_per_second,interval_ms,created_at) VALUES(?,1000,0,0,0,?,0,?,?)',
  );
  for (const [offset, rate, ms] of [
    [1000, 1000, 1000],
    [10000, 0, 9000],
    [62000, 20, 4000],
  ])
    insert.run('grp_jp', rate, ms, new Date(base + offset).toISOString());
  const points = getTrafficTrend('6h').points;
  const at = (offset) =>
    points.find((p) => Date.parse(p.createdAt) === base + offset)
      .bytesInPerSecond;
  assert.equal(at(0), 1040 / 12);
  assert.equal(at(60000), 20);
  assert.equal(at(-60000), null);
});

test('an intentionally empty installation stays empty after reopening SQLite', async () => {
  for (const g of getState().groups) deleteGroup(g.id);
  const reopened = await import('./database.mjs?reopen');
  try {
    assert.equal(reopened.getState().groups.length, 0);
  } finally {
    reopened.db.close();
  }
});
