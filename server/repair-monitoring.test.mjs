import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(
  new URL('../scripts/repair-monitoring.mjs', import.meta.url),
);

test('repair publishes only a verified copy and respects independent retention settings', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-repair-'));
  const source = path.join(dir, 'live.db');
  const output = path.join(dir, 'tested.db');
  const db = new DatabaseSync(source, { enableForeignKeyConstraints: false });
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE app_settings(key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO app_settings VALUES ('metricsRetentionDays','1'),('logRetentionDays','7');
    CREATE TABLE proxy_groups(id INTEGER PRIMARY KEY);
    CREATE TABLE traffic_samples(group_id INTEGER REFERENCES proxy_groups(id), created_at TEXT);
    CREATE INDEX idx_traffic_samples_group_created ON traffic_samples(group_id,created_at);
    CREATE TABLE events(created_at TEXT);
    CREATE INDEX idx_events_created_at ON events(created_at);
    CREATE TABLE runtime_logs(created_at TEXT);
  `);
  const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString();
  db.prepare('INSERT INTO events VALUES (?)').run(twoDaysAgo);
  db.prepare('INSERT INTO traffic_samples VALUES (1,?)').run(twoDaysAgo);
  const run = (dest) =>
    spawnSync(process.execPath, [script, source, dest], { encoding: 'utf8' });
  const success = run(output);
  assert.equal(success.status, 0, success.stderr);
  const repaired = new DatabaseSync(output, { readOnly: true });
  try {
    assert.equal(
      repaired.prepare('SELECT count(*) AS n FROM events').get().n,
      1,
    );
    assert.equal(
      repaired.prepare('SELECT count(*) AS n FROM traffic_samples').get().n,
      0,
    );
    assert.equal(
      db.prepare('SELECT count(*) AS n FROM traffic_samples').get().n,
      1,
    );
  } finally {
    repaired.close();
  }
  assert.notEqual(run(output).status, 0);
  db.prepare('INSERT INTO traffic_samples VALUES (2,?)').run(
    new Date().toISOString(),
  );
  const rejected = path.join(dir, 'rejected.db');
  assert.match(run(rejected).stderr, /Foreign key violations/);
  assert.equal(fs.existsSync(rejected), false);
});
