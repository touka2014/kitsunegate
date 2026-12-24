import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-api-'));
const password = randomUUID();
delete process.env.KITSUNEGATE_API_SOCKET;
Object.assign(process.env, {
  KITSUNEGATE_DATA_DIR: dir,
  KITSUNEGATE_RUNTIME_DIR: path.join(dir, 'runtime'),
  KITSUNEGATE_API_PORT: '0',
  KITSUNEGATE_ADMIN_USER: 'fixture',
  KITSUNEGATE_ADMIN_PASSWORD: password,
  KITSUNEGATE_SEED_DEMO_NODES: '0',
});
const { runtime } = await import('./runtime.mjs');
const { db, getSettings } = await import('./database.mjs');
let server;
before(async () => {
  // Exercise the real request handler without launching cores or exposing listeners.
  runtime.start = async () => {
    runtime.status = 'running';
  };
  ({ server } = await import('./index.mjs'));
  if (!server.listening) await once(server, 'listening');
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function request(url, method = 'GET', data) {
  return fetch('http://127.0.0.1:' + server.address().port + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization:
        'Basic ' + Buffer.from('fixture:' + password).toString('base64'),
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
}

test('invalid retention writes leave all historical records and settings intact', async (t) => {
  const settings = getSettings();
  const maintenance = t.mock.method(runtime, 'runMaintenance', () => {});
  const sample = new Date(Date.now() - 2 * 86400000).toISOString();
  db.prepare(
    "INSERT INTO traffic_samples(group_id,interval_ms,created_at) VALUES('grp_us',5000,?)",
  ).run(sample);
  db.prepare(
    "INSERT INTO events(severity,event_type,message,created_at) VALUES('error','node.checked','probe',?)",
  ).run(sample);
  db.prepare(
    "INSERT INTO runtime_logs(source,level,message,created_at) VALUES('engine','error','core',?)",
  ).run(sample);
  const response = await request('/api/settings', 'PUT', {
    metricsRetentionDays: null,
    logRetentionDays: '',
  });
  assert.equal(response.status, 400);
  assert.deepEqual(getSettings(), settings);
  assert.equal(maintenance.mock.callCount(), 0);
  for (const table of ['traffic_samples', 'events', 'runtime_logs'])
    assert.equal(
      db
        .prepare('SELECT COUNT(*) n FROM ' + table + ' WHERE created_at=?')
        .get(sample).n,
      1,
    );
});

test('a failed diagnostic write does not break error responses or readiness', async () => {
  db.exec('PRAGMA query_only=ON');
  try {
    for (let n = 0; n < 2; n++)
      assert.equal((await request('/api/groups', 'POST', {})).status, 400);
    assert.equal((await request('/readyz')).status, 200);
  } finally {
    db.exec('PRAGMA query_only=OFF');
  }
});

test('dashboard errors survive generation changes and more than 50 newer messages', async () => {
  const add = db.prepare(
    'INSERT INTO runtime_logs (source,level,message,created_at) VALUES (?,?,?,?)',
  );
  const at = new Date().toISOString();
  db.exec('BEGIN');
  add.run('xray', 'error', 'visible', at);
  for (let i = 0; i < 55; i++) {
    add.run('engine', 'error', 'Monitoring cleanup failed: fixture', at);
    add.run('engine', 'info', 'noise', at);
  }
  db.exec('COMMIT');
  runtime.startedAt = new Date(Date.now() + 1).toISOString();
  const state = await (await request('/api/state?view=dashboard')).json();
  assert.deepEqual(
    state.overviewErrors.map((row) => row.message),
    ['visible'],
  );
  assert.deepEqual(state.runtimeLogs, []);
  assert.ok(state.settings.revision);
  for (const source of [
    'engine',
    'engine',
    'engine',
    'engine',
    'engine',
    'api',
    'other',
  ])
    add.run(source, 'error', source, at);
  for (let i = 0; i < 2; i++) {
    const latest = await (await request('/api/state?view=dashboard')).json();
    assert.deepEqual(
      latest.overviewErrors.map((row) => row.source),
      ['other', 'api', 'engine', 'engine'],
    );
  }
});

test('malformed share link escapes return a validation error without echoing the URI', async () => {
  const response = await request('/api/groups/grp_us/nodes', 'POST', {
    uri: 'socks://127.0.0.1:1234#bad%ZZ',
  });
  assert.equal(response.status, 400);
  assert.doesNotMatch((await response.json()).error, /127\.0|bad%ZZ/);
});

test('short history ranges share the same clipped reads across concurrent clients', async () => {
  db.prepare(
    "INSERT INTO traffic_samples(group_id,bytes_in_per_second,interval_ms,created_at) VALUES('grp_us',123,5000,?)",
  ).run(new Date().toISOString());
  for (const preset of ['30m', '1h']) {
    const rows = await Promise.all(
      [1, 2, 3].map(async () => {
        const response = await request('/api/metrics/history?range=' + preset);
        assert.equal(response.status, 200);
        return response.json();
      }),
    );
    for (const row of rows) {
      assert.equal(row.end, rows[0].end);
      assert.equal(row.ports[0].bytesIn, 615);
      assert.equal(row.range, preset);
    }
  }
});
