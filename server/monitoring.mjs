export const DEFAULT_SETTINGS = Object.freeze({
  metricsSampleIntervalSeconds: 2,
  metricsRetentionDays: 7,
  logLevel: 'info',
  logRetentionDays: 7,
  uiLanguage: 'en',
});

export const LOG_LEVELS = Object.freeze(['debug', 'info', 'warning', 'error']);
export const UI_LANGUAGES = Object.freeze(['en', 'zh-CN', 'ja', 'fr', 'ko']);

const RANGE_DEFINITIONS = Object.freeze({
  '30m': { seconds: 30 * 60, bucketSeconds: 5, label: '30 分钟' },
  '1h': { seconds: 60 * 60, bucketSeconds: 10, label: '1 小时' },
  '6h': { seconds: 6 * 60 * 60, bucketSeconds: 60, label: '6 小时' },
  '12h': { seconds: 12 * 60 * 60, bucketSeconds: 120, label: '12 小时' },
  '24h': { seconds: 24 * 60 * 60, bucketSeconds: 300, label: '24 小时' },
  '7d': { seconds: 7 * 24 * 60 * 60, bucketSeconds: 1800, label: '7 天' },
});

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, parsed));
}

// Keep tolerant reads for old databases, but never coerce an invalid write
// into a shorter retention period.
export function validateSettingsUpdate(input) {
  function invalid() {
    throw Object.assign(new Error('Invalid monitoring settings.'), {
      statusCode: 400,
    });
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
  for (const [field, max] of [
    ['metricsSampleIntervalSeconds', 60],
    ['metricsRetentionDays', 30],
    ['logRetentionDays', 90],
  ]) {
    if (!Object.hasOwn(input, field)) continue;
    const raw = input[field];
    const value =
      typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
    if (!Number.isInteger(value) || value < 1 || value > max) invalid();
  }
  if ('logLevel' in input && !LOG_LEVELS.includes(input.logLevel)) invalid();
  if ('uiLanguage' in input && !UI_LANGUAGES.includes(input.uiLanguage))
    invalid();
}

export function normalizeSettings(input = {}, current = DEFAULT_SETTINGS) {
  const logLevel = LOG_LEVELS.includes(input.logLevel)
    ? input.logLevel
    : current.logLevel;
  const uiLanguage = UI_LANGUAGES.includes(input.uiLanguage)
    ? input.uiLanguage
    : current.uiLanguage;
  return {
    metricsSampleIntervalSeconds: boundedInteger(
      input.metricsSampleIntervalSeconds,
      current.metricsSampleIntervalSeconds,
      1,
      60,
    ),
    metricsRetentionDays: boundedInteger(
      input.metricsRetentionDays,
      current.metricsRetentionDays,
      1,
      30,
    ),
    logLevel,
    logRetentionDays: boundedInteger(
      input.logRetentionDays,
      current.logRetentionDays,
      1,
      90,
    ),
    uiLanguage,
  };
}

export function rangeDefinition(range) {
  const key = Object.hasOwn(RANGE_DEFINITIONS, range) ? range : '1h';
  return { key, ...RANGE_DEFINITIONS[key] };
}

export function readMonitoringSettings(db) {
  const stored = {};
  for (const { key, value } of db
    .prepare('SELECT key, value FROM app_settings')
    .all()) {
    try {
      stored[key] = JSON.parse(value);
    } catch {
      // One invalid value should fall back to its default independently.
    }
  }
  return normalizeSettings(stored);
}

export function pruneMonitoringHistory(db, settings, batchSize) {
  const now = Date.now();
  const logThreshold = new Date(
    now - settings.logRetentionDays * 86_400_000,
  ).toISOString();
  const metricsThreshold = new Date(
    now - settings.metricsRetentionDays * 86_400_000,
  ).toISOString();
  for (const [table, threshold] of [
    ['runtime_logs', logThreshold],
    ['events', logThreshold],
    ['traffic_samples', metricsThreshold],
  ]) {
    // Offline repairs run inside their own transaction. The supervisor yields
    // between bounded deletes so a retention change cannot monopolize the API.
    if (!batchSize) {
      db.prepare('DELETE FROM ' + table + ' WHERE created_at < ?').run(
        threshold,
      );
      continue;
    }
    const result = db
      .prepare(
        'DELETE FROM ' +
          table +
          ' WHERE id IN (SELECT id FROM ' +
          table +
          ' WHERE created_at < ? ORDER BY created_at LIMIT ?)',
      )
      .run(threshold, batchSize);
    if (result.changes === batchSize) return true;
  }
  return false;
}

export function levelAllows(configuredLevel, messageLevel) {
  const threshold = LOG_LEVELS.indexOf(configuredLevel);
  const level = LOG_LEVELS.indexOf(messageLevel);
  return level >= Math.max(0, threshold) || level < 0;
}

export function parseHAProxyActiveSessionBytes(output) {
  const totals = new Map();
  for (const block of String(output).split(/(?=^0x[0-9a-f]+:)/m)) {
    const proxy = block.match(/^\s*frontend=(pool_[^\s]+)\s/m)?.[1];
    if (!proxy) continue;
    const bytesIn = Number(block.match(/^\s*req=.*\btotal=(\d+)/m)?.[1] ?? 0);
    const bytesOut = Number(block.match(/^\s*res=.*\btotal=(\d+)/m)?.[1] ?? 0);
    const current = totals.get(proxy) ?? { bytesIn: 0, bytesOut: 0 };
    current.bytesIn += bytesIn;
    current.bytesOut += bytesOut;
    totals.set(proxy, current);
  }
  return totals;
}

export function advanceMonotonicCounter(previousValue, observedValue) {
  const previous = Math.max(0, Number(previousValue) || 0);
  const observed = Math.max(0, Number(observedValue) || 0);
  const current = Math.max(previous, observed);
  return { current, delta: current - previous };
}

// The overview shows recent errors from this run. Maintenance failures have
// their own persistent status, which also records recovery. Keep all logs intact.
export function overviewErrors(logs, engine, now = Date.now()) {
  const since = Math.max(Date.parse(engine.startedAt) || 0, now - 3600000);
  const errors = [];
  for (const log of logs) {
    if (log.level !== 'error' || !(Date.parse(log.createdAt) >= since))
      continue;
    if (
      engine.maintenance &&
      log.source === 'engine' &&
      /^Monitoring (cleanup|backup) failed:/.test(log.message)
    )
      continue;
    errors.push(log);
    if (errors.length === 4) break;
  }
  return errors;
}
