'use strict';

/**
 * Which stored values are secret, and how they move between plain and encrypted.
 */

const path = require('path');
const { loadKey, isEncrypted, encrypt, decrypt } = require('../crypto');

const SECRET_CONFIG_KEYS = new Set([
  'claude_api_key',
  'html2pdf_api_key',
  'google_maps_api_key',
  'storage_google_drive_client_secret',
  'storage_google_drive_refresh_token',
  'storage_s3_access_key_id',
  'storage_s3_secret_access_key',
  'webhook_secret',
  'webhook_distribution_secret',
  'webhook_distribution_url',
  'webhook_outgoing_url',
]);

// Row in `config` that shows the database is encrypted and which key was used
const CHECK_KEY   = 'encryption_check';
const CHECK_VALUE = 'ok';

const context = {
  config:   name => `config:${name}`,
  calendar: 'calendar_accounts.credentials',
  email:    'email_account.credentials',
  session:  'sessions.sess',
};

let key = null;

/** Encrypt a value before it is written. A no-op without a key. */
function seal(value, ctx) {
  return key && value ? encrypt(key, value, ctx) : value;
}

/** Decrypt a value after it is read. Plain values pass through. */
function open(value, ctx) {
  if (!isEncrypted(value)) return value;
  if (!key) throw new Error('Found an encrypted value but ENCRYPTION_KEY is not set');
  return decrypt(key, value, ctx);
}

/** Every stored secret, as { value, ctx, table, column, idColumn, id }. */
function listSecrets(db) {
  const found = [];
  const add = (table, column, idColumn, where, ctxFor) => {
    for (const row of db.prepare(`SELECT ${idColumn} AS id, ${column} AS value FROM ${table} ${where}`).all()) {
      if (row.value) found.push({ table, column, idColumn, id: row.id, value: row.value, ctx: ctxFor(row.id) });
    }
  };
  const names = [...SECRET_CONFIG_KEYS].map(k => `'${k}'`).join(',');
  add('config', 'value', 'key', `WHERE key IN (${names})`, context.config);
  add('calendar_accounts', 'credentials', 'id', '', () => context.calendar);
  add('email_account', 'credentials', 'id', '', () => context.email);
  // The session store creates this table, so a new database may not have it yet
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get()) {
    add('sessions', 'sess', 'sid', '', () => context.session);
  }
  return found;
}

function write(db, s, value) {
  db.prepare(`UPDATE ${s.table} SET ${s.column} = ? WHERE ${s.idColumn} = ?`).run(value, s.id);
}

// Rewrite the file so old values don't survive in free pages or the write-ahead log
function compact(db) {
  db.exec('VACUUM');
  db.pragma('wal_checkpoint(TRUNCATE)');
}

/**
 * Load the key, check it against the database, and encrypt anything still in
 * plain text. Throws, changing nothing, if the key is missing or wrong.
 */
function initEncryption(db, dataDir) {
  key = loadKey();
  const check = db.prepare('SELECT value FROM config WHERE key = ?').get(CHECK_KEY);

  if (!key) {
    if (check) throw new Error('This database is encrypted. Set ENCRYPTION_KEY to the key that was used.');
    console.warn('[encryption] ENCRYPTION_KEY is not set: passwords and API keys are stored unencrypted');
    return;
  }

  if (check) {
    try {
      decrypt(key, check.value, context.config(CHECK_KEY));
    } catch {
      throw new Error('ENCRYPTION_KEY does not match the key this database was encrypted with.');
    }
  }

  const plain = listSecrets(db).filter(s => !isEncrypted(s.value));
  if (check && plain.length === 0) return;

  let backup = null;
  if (plain.some(s => s.table !== 'sessions')) {
    backup = path.join(dataDir, `backup-pre-encryption-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
    const umask = process.umask(0o077); // readable by the app's user only
    try {
      db.prepare('VACUUM INTO ?').run(backup);
    } finally {
      process.umask(umask);
    }
  }

  db.transaction(() => {
    for (const s of plain) {
      const sealed = encrypt(key, s.value, s.ctx);
      if (decrypt(key, sealed, s.ctx) !== s.value) throw new Error(`Encryption check failed (${s.ctx})`);
      write(db, s, sealed);
    }
    db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)')
      .run(CHECK_KEY, encrypt(key, CHECK_VALUE, context.config(CHECK_KEY)));
  })();

  if (plain.length === 0) return;
  compact(db);
  console.log(`[encryption] Encrypted ${plain.length} stored value(s)`);
  if (backup) {
    console.warn(`[encryption] Unencrypted backup saved to ${backup}. Delete it once you have checked that email and calendars still work.`);
  }
}

/** Turn everything back into plain text, for downgrading. */
function decryptAll(db) {
  key = loadKey();
  if (!key) throw new Error('Set ENCRYPTION_KEY to the key the database was encrypted with.');
  let count = 0;
  db.transaction(() => {
    for (const s of listSecrets(db)) {
      if (!isEncrypted(s.value)) continue;
      write(db, s, decrypt(key, s.value, s.ctx));
      count++;
    }
    db.prepare('DELETE FROM config WHERE key = ?').run(CHECK_KEY);
  })();
  compact(db);
  return count;
}

module.exports = {
  SECRET_CONFIG_KEYS,
  context,
  seal,
  open,
  initEncryption,
  decryptAll,
  isEnabled: () => key !== null,
};
