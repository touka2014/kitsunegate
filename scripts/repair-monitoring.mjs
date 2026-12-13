import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import {
  pruneMonitoringHistory,
  readMonitoringSettings,
} from '../server/monitoring.mjs';

// The source is read-only. Publish a new file only after all checks pass.
const [sourcePath, outputPath] = process.argv.slice(2);
if (!sourcePath || !outputPath || process.argv.length !== 4)
  throw new Error(
    'Usage: node scripts/repair-monitoring.mjs <source.db> <new.db>',
  );
if (fs.existsSync(outputPath))
  throw new Error('The output file already exists.');

const work = fs.mkdtempSync(
  path.join(path.dirname(outputPath), '.monitoring-repair-'),
);
const copy = path.join(work, 'snapshot.db');
try {
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    // Pin a WAL snapshot so incoming samples cannot restart a long backup.
    source.exec('BEGIN');
    source.prepare('SELECT count(*) FROM sqlite_schema').get();
    await backup(source, copy);
  } finally {
    source.close();
  }
  fs.chmodSync(copy, 0o600);
  const db = new DatabaseSync(copy);
  try {
    db.exec('PRAGMA journal_mode = DELETE; BEGIN IMMEDIATE');
    db.exec(
      'REINDEX idx_events_created_at; REINDEX idx_traffic_samples_group_created',
    );
    pruneMonitoringHistory(db, readMonitoringSettings(db));
    db.exec('COMMIT');
    // Compact only the private copy, after repairing indexes and applying retention.
    db.exec('VACUUM');
    const result = db.prepare('PRAGMA integrity_check(1)').get();
    if (result.integrity_check !== 'ok')
      throw new Error(result.integrity_check);
    if (db.prepare('PRAGMA foreign_key_check').get())
      throw new Error(
        'Foreign key violations remain after applying the retention policy.',
      );
  } finally {
    db.close();
  }
  // linkSync fails atomically if another repair already published this path.
  fs.linkSync(copy, outputPath);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
console.log('Repaired copy passed SQLite integrity and foreign key checks.');
