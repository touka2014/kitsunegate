import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Worker, parentPort, workerData } from 'node:worker_threads';

function invalid() {
  throw Object.assign(new Error('Invalid activity request.'), {
    statusCode: 400,
  });
}

function instant(value) {
  if (
    typeof value !== 'string' ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  )
    invalid();
  return value;
}

const checks = "event_type IN ('node.checked','node.summary','node.recovered')";
const pageSize = 50;

export function readActivity(db, input, boot, now = Date.now()) {
  if (!input || typeof input !== 'object') invalid();
  const {
    kind = 'logs',
    range = 'run',
    source = 'all',
    level = 'all',
    group = '',
    search = '',
    category = 'all',
    cursor,
    fold = true,
  } = input;
  const events = kind === 'events';
  if (
    (!events && kind !== 'logs') ||
    typeof search !== 'string' ||
    search.length > 200 ||
    typeof fold !== 'boolean' ||
    ![source, level, group].every(
      (s) => typeof s === 'string' && s.length <= 128,
    )
  )
    invalid();

  const filters = [];
  const args = [];
  function where(sql, ...values) {
    filters.push(sql);
    args.push(...values);
  }
  if (range === 'run') where('created_at >= ?', instant(boot));
  else if (range === 'hour' || range === 'day') {
    where(
      'created_at >= ?',
      new Date(now - (range === 'hour' ? 1 : 24) * 3600000).toISOString(),
    );
  } else if (range === 'custom' || range === 'since') {
    const start = instant(input.start);
    where('created_at >= ?', start);
    if (range === 'custom') {
      const end = instant(input.end);
      if (end <= start) invalid();
      where('created_at < ?', end);
    }
  } else if (range !== 'all') invalid();

  if (cursor != null) {
    if (!Number.isSafeInteger(cursor.id) || cursor.id < 1) invalid();
    where('(created_at, id) < (?, ?)', instant(cursor.at), cursor.id);
  }
  if (level !== 'all') where(events ? 'severity = ?' : 'level = ?', level);
  if (events) {
    if (group) where('group_id = ?', group);
    if (category === 'checks') where(checks);
    else if (category === 'routes') where("event_type = 'route.changed'");
    else if (category === 'changes')
      where('NOT ' + checks + " AND event_type != 'route.changed'");
    else if (category !== 'all') invalid();
  } else if (source !== 'all') where('source = ?', source);
  if (search.trim()) {
    const term = '%' + search.trim().replace(/[\\%_]/g, '\\$&') + '%';
    const field = events ? 'event_type' : 'source';
    where(
      "(message LIKE ? ESCAPE '\\' OR " + field + " LIKE ? ESCAPE '\\')",
      term,
      term,
    );
  }
  const fields = events
    ? 'severity AS level, event_type AS source, group_id AS groupId, node_id AS nodeId, first_at AS firstAt, occurrences AS count'
    : 'level, source, 1 AS count';
  const sql =
    'SELECT id, message, created_at AS createdAt, ' +
    fields +
    ' FROM ' +
    (events ? 'events' : 'runtime_logs') +
    (filters.length ? ' WHERE ' + filters.join(' AND ') : '') +
    ' ORDER BY created_at DESC,id DESC LIMIT ?';
  const rows = db.prepare(sql).all(...args, pageSize + 1);
  const more = rows.length > pageSize;
  if (more) rows.pop();
  const last = rows.at(-1);
  const items = [];
  const repeated = new Map();
  for (const row of rows) {
    row.firstAt ??= row.createdAt;
    if (fold && (row.level === 'error' || row.level === 'warning')) {
      const key = JSON.stringify([
        row.source,
        row.level,
        row.groupId,
        row.nodeId,
        row.message,
      ]);
      const recent = repeated.get(key);
      if (recent) {
        recent.count += row.count;
        recent.firstAt = row.firstAt;
        continue;
      }
      repeated.set(key, row);
    } else if (row.source === 'node.recovered') repeated.clear();
    items.push(row);
  }
  return {
    items,
    start: boot,
    next: more ? { at: last.createdAt, id: last.id } : null,
  };
}

// A keyword search across retained messages can scan hundreds of thousands of
// rows. Never run it on the thread supervising the proxy processes.
const pendingReads = new Map();
export async function queryActivity(path, input, boot) {
  const key = JSON.stringify([path, boot, input]);
  if (pendingReads.has(key)) return pendingReads.get(key);
  if (pendingReads.size >= 4)
    throw Object.assign(new Error('Activity query busy.'), { statusCode: 429 });
  try {
    const task = new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./activity.mjs', import.meta.url), {
        workerData: { activity: true, path, input, boot },
      });
      const timer = setTimeout(() => void worker.terminate(), 12000);
      worker.once('message', (result) => {
        if (result.invalid)
          reject(
            Object.assign(new Error('Invalid activity request.'), {
              statusCode: 400,
            }),
          );
        else resolve(result);
      });
      worker.once('error', reject);
      worker.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('Activity reader stopped.'));
      });
    });
    pendingReads.set(key, task);
    return await task;
  } finally {
    pendingReads.delete(key);
  }
}

if (workerData?.activity) {
  const db = new DatabaseSync(workerData.path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    parentPort.postMessage(readActivity(db, workerData.input, workerData.boot));
  } catch (error) {
    if (error.statusCode !== 400) throw error;
    parentPort.postMessage({ invalid: true });
  } finally {
    db.close();
  }
}

// A preview authorizes only a fixed set of old rows. A concurrent retention
// pass can expire a preview, but cannot cause a new row to be substituted.
export function activityCleanup(db, boot) {
  const pending = new Map();
  const limit = 10000;
  function preview(input) {
    const kind = input?.kind;
    if (kind !== 'logs' && kind !== 'checks') invalid();
    const before = instant(input.before);
    if (before > new Date().toISOString()) invalid();
    const cutoff = before < boot ? before : boot;
    const table = kind === 'logs' ? 'runtime_logs' : 'events';
    const eligible =
      'created_at < ?' +
      (kind === 'checks'
        ? " AND severity='success' AND event_type IN ('node.checked','node.summary')"
        : '');
    const rows = db
      .prepare(
        'SELECT id FROM ' +
          table +
          ' WHERE ' +
          eligible +
          ' ORDER BY created_at,id LIMIT ?',
      )
      .all(cutoff, limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    const ticket = randomUUID();
    for (const [key, item] of pending)
      if (item.expires < Date.now()) pending.delete(key);
    if (pending.size >= 8) pending.delete(pending.keys().next().value);
    if (rows.length)
      pending.set(ticket, {
        table,
        kind,
        eligible,
        cutoff,
        ids: rows.map((r) => r.id),
        expires: Date.now() + 120000,
      });
    return {
      kind,
      cutoff,
      count: rows.length,
      more,
      ticket: rows.length ? ticket : null,
    };
  }
  function confirm(input) {
    const record = pending.get(input?.ticket);
    pending.delete(input?.ticket);
    const stale = Object.assign(new Error('Preview expired. Preview again.'), {
      statusCode: 409,
    });
    if (!record || record.expires < Date.now()) throw stale;
    const { table, kind, eligible, cutoff, ids } = record;
    db.exec('BEGIN IMMEDIATE');
    try {
      const { changes } = db
        .prepare(
          'DELETE FROM ' +
            table +
            ' WHERE ' +
            eligible +
            ' AND id IN (SELECT value FROM json_each(?))',
        )
        .run(cutoff, JSON.stringify(ids));
      if (changes !== ids.length) throw stale;
      db.prepare(
        "INSERT INTO events (severity,event_type,message,created_at) VALUES ('info','activity.cleaned',?,?)",
      ).run(
        'Deleted ' + changes + ' ' + kind + ' records before ' + cutoff,
        new Date().toISOString(),
      );
      db.exec('COMMIT');
      return { count: changes };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return { preview, confirm };
}
