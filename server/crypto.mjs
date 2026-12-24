import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const dataDirectory = path.resolve(
  process.env.KITSUNEGATE_DATA_DIR ?? process.env.RELAYDECK_DATA_DIR ?? 'data',
);
const keyPath = path.join(dataDirectory, '.secret');

let key;

export function readEncryptionKey(directory) {
  const configuredSecret =
    process.env.KITSUNEGATE_SECRET ?? process.env.RELAYDECK_SECRET;
  if (configuredSecret) {
    return crypto.createHash('sha256').update(configuredSecret).digest();
  }
  return Buffer.from(
    fs.readFileSync(path.join(directory, '.secret'), 'utf8').trim(),
    'base64',
  );
}

// Authenticate all records, including disabled nodes and pre-Xray links.
// A backup must never create or replace a key.
export function verifyNodeSecrets(db, encryptionKey) {
  const columns = db.prepare('PRAGMA table_info(proxy_nodes)').all();
  if (!columns.length) return;
  if (encryptionKey.length !== 32)
    throw new Error('Invalid node encryption key.');
  const config = columns.some((c) => c.name === 'encrypted_config')
    ? 'encrypted_config'
    : 'NULL';
  const rows = db.prepare(
    'SELECT encrypted_uri, ' + config + ' AS payload FROM proxy_nodes',
  );
  for (const row of rows.iterate()) {
    try {
      if (!row.encrypted_uri && !row.payload) throw new Error();
      if (row.encrypted_uri) decryptSecret(row.encrypted_uri, encryptionKey);
      if (row.payload) {
        const value = JSON.parse(decryptSecret(row.payload, encryptionKey));
        if (!value || typeof value !== 'object' || Array.isArray(value))
          throw new Error();
      }
    } catch {
      throw new Error(
        'Cannot verify node data. Check the database and encryption key.',
      );
    }
  }
}

export function initializeEncryption(db) {
  const configured =
    process.env.KITSUNEGATE_SECRET ?? process.env.RELAYDECK_SECRET;
  if (!configured && !fs.existsSync(keyPath)) {
    if (
      db.prepare('PRAGMA table_info(proxy_nodes)').get() &&
      db.prepare('SELECT 1 FROM proxy_nodes LIMIT 1').get()
    )
      throw new Error(
        'Missing encryption key for existing nodes. Restore the matching key.',
      );
    fs.writeFileSync(keyPath, crypto.randomBytes(32).toString('base64'), {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
  }
  const loaded = readEncryptionKey(dataDirectory);
  if (loaded.length !== 32) throw new Error('Invalid node encryption key.');
  verifyNodeSecrets(db, loaded);
  key = loaded;
}

export function encryptSecret(value) {
  if (!value) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(value, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    'v1',
    iv.toString('base64url'),
    tag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join('.');
}

export function decryptSecret(value, encryptionKey = key) {
  if (!value) return '';
  const [version, ivText, tagText, encryptedText] = value.split('.');
  if (version !== 'v1' || !ivText || !tagText || !encryptedText) {
    throw new Error(
      'Unable to read the node encryption key; check the local key file.',
    );
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    encryptionKey,
    Buffer.from(ivText, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedText, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

export function maskProxyUri(value) {
  if (!value) return '';
  try {
    const protocol = value.split('://')[0]?.toUpperCase() || 'PROXY';
    const label = decodeURIComponent(value.split('#')[1] ?? '').trim();
    return label ? `${protocol} · ${label}` : `${protocol} · encrypted`;
  } catch {
    return 'Node credentials are encrypted';
  }
}
