'use strict';

/**
 * AES-256-GCM encryption for stored passwords and API keys.
 *
 * The key is 32 random bytes written as 64 hex characters, supplied through
 * ENCRYPTION_KEY or a file named by ENCRYPTION_KEY_FILE. It is never generated,
 * stored or logged by the app.
 */

const crypto = require('crypto');
const fs     = require('fs');

const MARKER = 'enc:v1:';

/** Returns the key, or null when none is configured. Throws if it is unusable. */
function loadKey(env = process.env) {
  let hex = (env.ENCRYPTION_KEY || '').trim();
  if (!hex && env.ENCRYPTION_KEY_FILE) {
    hex = fs.readFileSync(env.ENCRYPTION_KEY_FILE, 'utf8').trim();
    if (!hex) throw new Error('ENCRYPTION_KEY_FILE is empty');
  }
  if (!hex) return null;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('The encryption key must be 64 hex characters (generate one with: openssl rand -hex 32)');
  }
  return Buffer.from(hex, 'hex');
}

function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(MARKER);
}

// `context` names where the value is stored. A ciphertext copied elsewhere will not decrypt.
function encrypt(key, plaintext, context) {
  const iv     = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context));
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return MARKER + [iv, cipher.getAuthTag(), enc].map(b => b.toString('hex')).join(':');
}

/** Throws on a wrong key or a damaged value; never hands back ciphertext. */
function decrypt(key, value, context) {
  const parts = value.slice(MARKER.length).split(':').map(p => Buffer.from(p, 'hex'));
  if (parts.length !== 3) throw new Error(`Damaged encrypted value (${context})`);
  const [iv, tag, enc] = parts;
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

module.exports = { loadKey, isEncrypted, encrypt, decrypt };
