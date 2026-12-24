import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { activityCleanup, queryActivity, readActivity } from './activity.mjs';
import { handleRouteMessage, plannedHandoff } from './route-log.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-activity-'));
process.env.KITSUNEGATE_DATA_DIR = dir;
process.env.KITSUNEGATE_SEED_DEMO_NODES = '0';
const { db, databasePath, createNode, recordNodeHealth, updateGroup } =
  await import('./database.mjs');
after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const old = '2024-01-01T01:00:00.000Z';
const boot = '2024-01-02T00:00:00.000Z';
const live = '2024-01-02T02:00:00.000Z';
test('identical in-flight activity reads share a worker without retaining old pages', async () => {
  const input = { range: 'all', search: 'dedup-fixture' };
  const batch = await Promise.all(
    Array.from({ length: 6 }, () =>
      queryActivity(databasePath, { ...input }, boot),
    ),
  );
  assert.ok(batch.every((page) => page === batch[0]));
  assert.equal(batch[0].items.length, 0);
  const saved = db
    .prepare(
      "INSERT INTO runtime_logs(source,level,message,created_at) VALUES('engine','error','dedup-fixture',?)",
    )
    .run(live);
  try {
    const [all, filtered] = await Promise.all([
      queryActivity(databasePath, input, boot),
      queryActivity(databasePath, { ...input, level: 'info' }, boot),
    ]);
    assert.equal(all.items.length, 1);
    assert.equal(filtered.items.length, 0);
  } finally {
    db.prepare('DELETE FROM runtime_logs WHERE id=?').run(
      saved.lastInsertRowid,
    );
  }
});
function log(message, when, level = 'error') {
  db.prepare(
    "INSERT INTO runtime_logs(source,level,message,created_at) VALUES ('engine',?,?,?)",
  ).run(level, message, when);
}
function event(type, severity = 'info', time = old) {
  db.prepare(
    "INSERT INTO events(group_id,severity,event_type,message,created_at) VALUES ('grp_us',?,?,?,?)",
  ).run(severity, type, type, time);
}

test('activity defaults to this service start, filters literal wildcards and pages by time and id', async () => {
  log('old', old);
  log('test %_ with literal wildcard', boot);
  for (let i = 0; i < 60; i++) log('error', live);
  const first = await queryActivity(databasePath, {}, boot);
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].count, 50);
  const second = readActivity(db, { cursor: first.next }, boot);
  assert.equal(second.items[0].count, 10);
  assert.equal(second.items[1].createdAt, boot);
  assert.equal(second.next, null);
  assert.equal(readActivity(db, { search: '%_' }, boot).items.length, 1);
  assert.equal(readActivity(db, { fold: false }, boot).items.length, 50);
  assert.equal(
    readActivity(db, { range: 'custom', start: old, end: boot }, boot).items[0]
      .message,
    'old',
  );
  assert.equal(
    readActivity(db, { range: 'hour' }, boot, Date.parse(live)).items.length,
    1,
  );
  assert.equal(
    readActivity(db, { range: 'since', start: live }, boot).items[0].count,
    50,
  );
  assert.throws(
    () => readActivity(db, { range: 'custom', start: live, end: old }, boot),
    /Invalid/,
  );
  await assert.rejects(
    queryActivity(databasePath, { cursor: { id: -3 } }, boot),
    { statusCode: 400 },
  );
});

test('event filters keep groups, routes, configuration and node checks separate', () => {
  event('route.changed');
  event('node.checked', 'error');
  event('node.recovered', 'success');
  event('group.updated');
  const filter = { kind: 'events', group: 'grp_us', range: 'all' };
  const records = (params) =>
    readActivity(db, { ...filter, ...params }, boot).items;
  assert.equal(records({ category: 'routes' }).length, 1);
  assert.equal(records({ category: 'checks' }).length, 2);
  assert.equal(records({ category: 'checks', level: 'error' }).length, 1);
  assert.equal(records({ category: 'routes', group: 'grp_jp' }).length, 0);
  assert(
    records({ category: 'changes' }).some(
      (item) => item.source === 'group.updated',
    ),
  );
});

test('cleanup previews one scope, never includes the current run, and cannot be replayed', () => {
  const cleanup = activityCleanup(db, boot);
  assert.throws(
    () => cleanup.preview({ kind: 'events', before: live }),
    /Invalid/,
  );
  assert.throws(
    () => cleanup.preview({ kind: 'checks', before: 'invalid' }),
    /Invalid/,
  );
  const plan = cleanup.preview({ kind: 'logs', before: live });
  assert.equal(plan.count, 1);
  assert.equal(plan.cutoff, boot);
  log('late arrival', old);
  assert.equal(cleanup.confirm({ ticket: plan.ticket }).count, 1);
  assert.throws(() => cleanup.confirm({ ticket: plan.ticket }), {
    statusCode: 409,
  });
  assert.equal(
    readActivity(db, { range: 'all', search: 'late arrival' }, boot).items
      .length,
    1,
  );
  assert.equal(readActivity(db, {}, boot).items[0].count, 50);
  event('node.checked', 'success');
  event('node.summary', 'success');
  event('node.checked', 'success', boot);
  const checks = cleanup.preview({ kind: 'checks', before: live });
  assert.equal(checks.count, 2);
  assert.equal(cleanup.confirm(checks).count, 2);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM events WHERE created_at=? AND event_type IN ('node.recovered','node.checked','group.updated','route.changed')",
      )
      .get(old).n,
    4,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM events WHERE event_type='activity.cleaned'",
      )
      .get().n,
    2,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM events WHERE created_at=? AND event_type='node.checked'",
      )
      .get(boot).n,
    1,
  );
});

test('concurrent retention invalidates a preview without removing the other rows', () => {
  const cleanup = activityCleanup(db, boot);
  log('expired', old);
  const plan = cleanup.preview({ kind: 'logs', before: boot });
  db.prepare("DELETE FROM runtime_logs WHERE message='expired'").run();
  assert.throws(() => cleanup.confirm(plan), { statusCode: 409 });
  assert.equal(cleanup.preview({ kind: 'logs', before: boot }).count, 1);
});

test('only routine healthy checks share a summary, errors and recovery stay distinct', () => {
  updateGroup('grp_jp', { riseThreshold: 1, fallThreshold: 2 });
  const node = createNode('grp_jp', { uri: 'socks://127.0.0.1:18880' });
  const pass = { ok: true, statusCode: 204, latencyMs: 23 };
  const fail = { ok: false, error: 'Timed out', latencyMs: null };
  for (const result of [
    pass,
    pass,
    pass,
    fail,
    fail,
    pass,
    pass,
    { ...pass, attempts: [fail, pass] },
  ])
    recordNodeHealth(node.id, result, true);
  recordNodeHealth(node.id, pass);
  const items = readActivity(
    db,
    { kind: 'events', group: 'grp_jp', category: 'checks' },
    boot,
  ).items;
  assert.equal(items.filter((row) => row.source === 'node.summary').length, 2);
  assert.equal(items.find((row) => row.level === 'error').count, 2);
  assert.equal(
    items.filter((row) => row.source === 'node.recovered').length,
    1,
  );
  assert.equal(
    items.filter((row) => row.message.includes('fallback target')).length,
    1,
  );
  assert.equal(
    items.reduce((sum, row) => sum + row.count, 0),
    9,
  );
});

test('only an acknowledged handoff folds the two matching HAProxy diagnostics', () => {
  const gen = {};
  const logs = [],
    events = [];
  const begin = () =>
    plannedHandoff(
      gen,
      'pool_a',
      'old',
      'new',
      (line) => logs.push(line),
      (lines) => events.push(lines),
    );
  const up =
    '[WARNING]  (42) : Server pool_a/new is UP/READY (leaving forced maintenance).';
  const down =
    '[WARNING] (42) : Server pool_a/old is going DOWN for maintenance. 1 active and 0 backup servers left. 0 sessions active, 0 requeued, 0 remaining in queue.';
  const interrupted = begin();
  assert(!handleRouteMessage({}, up));
  assert(!handleRouteMessage(gen, down));
  assert(handleRouteMessage(gen, up));
  interrupted.cancel();
  assert.deepEqual(logs, [up]);
  const change = begin();
  assert(!handleRouteMessage(gen, up.replace('pool_a', 'pool_b')));
  assert(handleRouteMessage(gen, up));
  change.disabling();
  assert(!handleRouteMessage(gen, down.replace('1 active', '0 active')));
  assert(
    !handleRouteMessage(
      gen,
      'Server pool_a/old is DOWN, reason: Layer4 timeout',
    ),
  );
  change.commit();
  assert(handleRouteMessage(gen, down));
  assert.deepEqual(events, [[up, down]]);
  assert(!handleRouteMessage(gen, down));
});
