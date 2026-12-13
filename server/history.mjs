import { rangeDefinition } from './monitoring.mjs';

const DAY = 86400000;

// Explicit windows use UTC epoch milliseconds. Bound the number of buckets
// even when the entire 30-day retention period is selected.
export function historyRequest(params) {
  if (
    !params.has('start') &&
    !params.has('end') &&
    params.get('range') !== 'custom'
  )
    return rangeDefinition(params.get('range') ?? '1h').key;
  const start = Number(params.get('start'));
  const end = Number(params.get('end'));
  if (
    !/^\d+$/.test(params.get('start')) ||
    !/^\d+$/.test(params.get('end')) ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end > 8640000000000000 ||
    end - start < 1000 ||
    end - start > 30 * DAY
  )
    throw Object.assign(
      new Error('Invalid time window (1 second to 30 days).'),
      { statusCode: 400 },
    );
  return { start, end };
}

export function queryTrafficTrend(db, range) {
  const custom = typeof range === 'object';
  const definition = custom ? null : rangeDefinition(range);
  const end = custom ? range.end : Date.now();
  const start = custom ? range.start : end - definition.seconds * 1000;
  const bucketSeconds =
    definition?.bucketSeconds ??
    [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200].find(
      (seconds) => end - start <= seconds * 480000,
    );
  const bucket = bucketSeconds * 1000;
  const startIso = new Date(start).toISOString();
  const endIso = new Date(end).toISOString();
  // A sample describes the interval ending at created_at. Include the first
  // subsequent reading per port and clip both edges before splitting buckets.
  const rows = db
    .prepare(`
    WITH RECURSIVE readings AS (
      SELECT * FROM traffic_samples WHERE created_at > ? AND created_at <= ?
      UNION ALL
      SELECT * FROM traffic_samples WHERE id IN (
        SELECT (SELECT id FROM traffic_samples WHERE group_id=g.id AND created_at > ?
                ORDER BY created_at LIMIT 1) FROM proxy_groups g
      )
    ), samples AS (
      SELECT group_id, bytes_in_per_second AS up, bytes_out_per_second AS down, active_connections AS connections,
        CAST(round((julianday(created_at)-2440587.5)*86400000) AS INTEGER) AS finish, interval_ms
      FROM readings WHERE interval_ms > 0
    ), spans(group_id,up,down,connections,begin,finish,epoch) AS (
      SELECT group_id,up,down,connections,MAX(finish-interval_ms,?),MIN(finish,?),
        CAST(MAX(finish-interval_ms,?) / ? AS INTEGER)*? FROM samples
      UNION ALL
      SELECT group_id,up,down,connections,begin,finish,epoch+? FROM spans WHERE epoch+? < finish
    ), weights AS (
      SELECT *, MIN(finish,epoch+?) - MAX(begin,epoch) AS ms FROM spans
    )
    SELECT epoch,group_id,SUM(up*ms) AS up,SUM(down*ms) AS down,
      SUM(ms) AS duration,SUM(1.0*connections*ms)/SUM(ms) AS conns
    FROM weights WHERE ms>0 GROUP BY epoch,group_id
  `)
    .all(
      startIso,
      endIso,
      endIso,
      start,
      end,
      start,
      bucket,
      bucket,
      bucket,
      bucket,
      bucket,
    );
  const byTime = new Map();
  const ports = new Map();
  for (const row of rows) {
    const point = byTime.get(row.epoch) ?? {
      bytesInPerSecond: 0,
      bytesOutPerSecond: 0,
      activeConnections: 0,
    };
    point.bytesInPerSecond += row.up / row.duration;
    point.bytesOutPerSecond += row.down / row.duration;
    point.activeConnections += row.conns;
    byTime.set(row.epoch, point);
    const port = ports.get(row.group_id) ?? {
      groupId: row.group_id,
      bytesIn: 0,
      bytesOut: 0,
    };
    port.bytesIn += row.up / 1000;
    port.bytesOut += row.down / 1000;
    ports.set(row.group_id, port);
  }
  const points = [];
  if (rows.length)
    for (
      let epoch = Math.floor(start / bucket) * bucket;
      epoch < end;
      epoch += bucket
    ) {
      const row = byTime.get(epoch);
      points.push({
        createdAt: new Date(Math.max(start, epoch)).toISOString(),
        bytesInPerSecond: row?.bytesInPerSecond ?? null,
        bytesOutPerSecond: row?.bytesOutPerSecond ?? null,
        activeConnections: row?.activeConnections ?? null,
      });
    }
  return {
    range: definition?.key ?? 'custom',
    label: definition?.label ?? '',
    start,
    end,
    bucketSeconds,
    points,
    ports: [...ports.values()],
  };
}
