import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { copySnapshot } from './sqlite-snapshot.mjs';
import { readEncryptionKey, verifyNodeSecrets } from './crypto.mjs';

const sourcePath = process.argv[2];
const directory = path.dirname(sourcePath);
const root = path.join(directory, 'backups');
const day = new Date().toISOString().slice(0, 10);
const destination = path.join(root, 'verified-' + day);
const localKey = !(
  process.env.KITSUNEGATE_SECRET ?? process.env.RELAYDECK_SECRET
);

function check(db, keyDirectory) {
  const result = db.prepare('PRAGMA integrity_check(1)').get();
  if (result.integrity_check !== 'ok') throw new Error(result.integrity_check);
  const violation = db.prepare('PRAGMA foreign_key_check').get();
  if (violation)
    throw new Error(
      `Invalid foreign key in ${violation.table}, row ${violation.rowid}`,
    );
  verifyNodeSecrets(db, readEncryptionKey(keyDirectory));
}

async function snapshot() {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temp = fs.mkdtempSync(path.join(root, '.pending-'));
  try {
    const file = path.join(temp, 'kitsunegate.db');
    const source = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      if (fs.existsSync(destination)) {
        source.exec('BEGIN');
        check(source, directory);
        const saved = new DatabaseSync(
          path.join(destination, 'kitsunegate.db'),
          { readOnly: true },
        );
        try {
          check(saved, destination);
        } finally {
          saved.close();
        }
        if (
          localKey &&
          !fs
            .readFileSync(path.join(destination, '.secret'))
            .equals(fs.readFileSync(path.join(directory, '.secret')))
        )
          throw new Error('Backup encryption key mismatch');
        return;
      }
      await copySnapshot(source, file);
    } finally {
      source.close();
    }
    fs.chmodSync(file, 0o600);
    if (localKey) {
      const key = path.join(temp, '.secret');
      fs.copyFileSync(path.join(directory, '.secret'), key);
      fs.chmodSync(key, 0o600);
    }
    const copy = new DatabaseSync(file);
    try {
      copy.exec('PRAGMA journal_mode = DELETE');
      check(copy, temp);
    } finally {
      copy.close();
    }
    fs.writeFileSync(path.join(temp, '.kitsunegate-backup'), day, {
      mode: 0o600,
    });
    fs.renameSync(temp, destination);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function rotate() {
  const snapshots = fs
    .readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        /^verified-\d{4}-\d{2}-\d{2}$/.test(entry.name) &&
        fs.existsSync(path.join(root, entry.name, '.kitsunegate-backup')),
    )
    .map((entry) => entry.name)
    .sort();
  for (const name of snapshots.slice(0, -3)) {
    if (name === path.basename(destination)) continue;
    const dir = path.join(root, name);
    if (
      fs
        .readdirSync(dir)
        .some(
          (f) =>
            !['kitsunegate.db', '.secret', '.kitsunegate-backup'].includes(f),
        )
    )
      continue;
    fs.rmSync(path.join(dir, 'kitsunegate.db'), { force: true });
    fs.rmSync(path.join(dir, '.secret'), { force: true });
    fs.unlinkSync(path.join(dir, '.kitsunegate-backup'));
    fs.rmdirSync(dir);
  }
}

try {
  await snapshot();
  rotate();
  console.log(
    fs.statSync(path.join(destination, 'kitsunegate.db')).mtime.toISOString(),
  );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
