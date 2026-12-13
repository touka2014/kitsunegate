import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { historyRequest, queryTrafficTrend } from './history.mjs';
import { overviewErrors } from './monitoring.mjs';

test('explicit history bounds are paired, ordered and limited to 30 days', () => {
  const parse = (s) => historyRequest(new URLSearchParams(s));
  assert.equal(parse('range=7d'), '7d');
  assert.equal(parse('range=constructor'), '1h');
  assert.deepEqual(parse('start=1&end=1001'), { start: 1, end: 1001 });
  for (const invalid of [
    'range=custom',
    'start=1',
    'end=2000',
    'start=0&end=500',
    'start=1000&end=0',
    'start=x&end=3000',
    'start=1&end=2678400000',
  ])
    assert.throws(() => parse(invalid), /Invalid time window/);
});

test('a zoom recomputes clipped bytes per port, including the reading after the right edge', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE proxy_groups(id TEXT PRIMARY KEY);
    INSERT INTO proxy_groups VALUES ('a'),('b');
    CREATE TABLE traffic_samples(id INTEGER PRIMARY KEY,group_id TEXT,created_at TEXT,interval_ms INTEGER,bytes_in_per_second REAL,bytes_out_per_second REAL,active_connections INTEGER);`);
  const insert = db.prepare(
    'INSERT INTO traffic_samples VALUES(NULL,?,?,?,?,?,?)',
  );
  const base = Date.UTC(2026, 0, 1);
  for (const [id, end, ms, up, down] of [
    ['a', 5000, 5000, 100, 300],
    ['a', 10000, 5000, 200, 400],
    ['b', 12000, 12000, 10, 20],
  ])
    insert.run(id, new Date(base + end).toISOString(), ms, up, down, 2);
  const get = (a, b) =>
    queryTrafficTrend(db, { start: base + a, end: base + b });
  const result = get(4500, 6500);
  assert.equal(result.bucketSeconds, 1);
  assert.deepEqual(
    result.points.map((p) => p.bytesOutPerSecond),
    [320, 420, 420],
  );
  assert.deepEqual(result.ports, [
    { groupId: 'a', bytesIn: 350, bytesOut: 750 },
    { groupId: 'b', bytesIn: 20, bytesOut: 40 },
  ]);
  assert.equal(result.points[0].createdAt, new Date(base + 4500).toISOString());
  assert.equal(result.points[0].activeConnections, 4);
  assert.deepEqual(get(12000, 14000).points, []);
  assert.deepEqual(get(-3000, -1000).ports, []);
  assert.equal(get(5000, 6000).ports[0].bytesIn, 200);
  assert.ok(get(0, 30 * 86400000).points.length <= 481);
});

test('overview excludes old runs and resolved maintenance messages without deleting logs', () => {
  const now = Date.UTC(2026, 0, 1, 12);
  const log = (age, message) => ({
    createdAt: new Date(now - age).toISOString(),
    source: 'engine',
    level: 'error',
    message,
  });
  const logs = [
    log(120000, 'Monitoring cleanup failed: database disk image is malformed'),
    log(500, 'Monitoring backup failed: busy'),
    log(200, 'unexpected exit'),
    log(3600001, 'old'),
  ];
  const engine = {
    startedAt: new Date(now - 60000).toISOString(),
    maintenance: {},
  };
  assert.deepEqual(overviewErrors(logs, engine, now), [logs[2]]);
  assert.deepEqual(overviewErrors(logs, { ...engine, startedAt: null }, now), [
    logs[2],
  ]);
  assert.equal(logs.length, 4);
});
