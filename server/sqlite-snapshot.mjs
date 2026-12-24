import * as sqlite from 'node:sqlite';

// The destination is always a private, unpublished file. The caller checks it
// before publication and closes the dedicated read-only source connection.
export async function copySnapshot(source, file) {
  if (typeof sqlite.backup !== 'function') {
    // Node 22.13–22.15 and early 23.x do not expose the native backup API.
    // VACUUM INTO has its own snapshot transaction and never replaces the source.
    source.prepare('VACUUM INTO ?').run(file);
    return;
  }
  source.exec('BEGIN');
  source.prepare('SELECT count(*) FROM sqlite_schema').get();
  await sqlite.backup(source, file);
}
