import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const directory = fileURLToPath(new URL('.', import.meta.url));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-safety-'));
  const env = {
    ...process.env,
    KITSUNEGATE_DATA_DIR: dir,
    KITSUNEGATE_SEED_DEMO_NODES: '0',
  };
  delete env.KITSUNEGATE_SECRET;
  delete env.RELAYDECK_SECRET;
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'kitsunegate.db');
  function run(...args) {
    return spawnSync(process.execPath, args, {
      cwd: directory,
      env,
      encoding: 'utf8',
    });
  }
  const open = (extra = '') =>
    run(
      '--input-type=module',
      '-e',
      "import { db, createNode } from './database.mjs';" + extra + 'db.close()',
    );
  return { dir, file, env, open, snapshot: () => run('backup.mjs', file) };
}

test('an installation with encrypted nodes cannot silently replace its lost key', (t) => {
  const { dir, open, snapshot } = fixture(t);
  const initial = open(
    "createNode('grp_us',{uri:'socks://127.0.0.1:1234',enabled:false});",
  );
  assert.equal(initial.status, 0, initial.stderr);
  const key = path.join(dir, '.secret');
  fs.renameSync(key, key + '.saved');
  assert.notEqual(open().status, 0);
  assert.equal(fs.existsSync(key), false);
  assert.notEqual(snapshot().status, 0);
  fs.renameSync(key + '.saved', key);
  assert.equal(open().status, 0);
  assert.equal(snapshot().status, 0);
});

test('wrong external key or damaged ciphertext cannot publish or rotate a backup', (t) => {
  const { dir, file, env, open, snapshot } = fixture(t);
  env.KITSUNEGATE_SECRET = 'fixture';
  const initial = open(
    "createNode('grp_us',{manual:{protocol:'socks',server:'localhost',serverPort:1234}});",
  );
  assert.equal(initial.status, 0, initial.stderr);
  const root = path.join(dir, 'backups');
  for (const year of [2001, 2002, 2003]) {
    const old = path.join(root, 'verified-' + year + '-01-01');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, '.kitsunegate-backup'), 'fixture');
  }
  const previous = fs.readdirSync(root);
  env.KITSUNEGATE_SECRET = 'incorrect';
  assert.notEqual(snapshot().status, 0);
  assert.deepEqual(fs.readdirSync(root), previous);
  env.KITSUNEGATE_SECRET = 'fixture';
  assert.equal(snapshot().status, 0);
  assert.equal(fs.existsSync(path.join(dir, '.secret')), false);
  const db = new DatabaseSync(file);
  db.exec("UPDATE proxy_nodes SET encrypted_config='damaged'");
  db.close();
  assert.notEqual(snapshot().status, 0);
  assert.notEqual(open().status, 0);
});

test('a backup rejects a missing node payload even when the key is correct', (t) => {
  const { file, open, snapshot } = fixture(t);
  assert.equal(
    open("createNode('grp_us',{uri:'socks://127.0.0.1:1234'});").status,
    0,
  );
  const db = new DatabaseSync(file);
  db.exec("UPDATE proxy_nodes SET encrypted_uri=''");
  db.close();
  assert.notEqual(snapshot().status, 0);
});

test('an orphaned legacy WAL stops startup without modifying the files', (t) => {
  const { dir, file, open } = fixture(t);
  assert.equal(open().status, 0);
  const wal = path.join(dir, 'relaydeck.db-wal');
  fs.writeFileSync(wal, 'interrupted');
  const before = fs.readFileSync(file);
  assert.notEqual(open().status, 0);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.readFileSync(wal, 'utf8'), 'interrupted');
});
