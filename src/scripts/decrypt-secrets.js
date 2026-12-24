'use strict';

// Writes stored secrets back as plain text, for going back to an older version.
// Stop the app first, then: npm run decrypt-secrets

require('dotenv').config();

const path     = require('path');
const fs       = require('fs');
const Database = require('better-sqlite3');
const { decryptAll } = require('../db/secrets');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '../../data');
const DB_PATH  = path.join(DATA_DIR, 'daily-schedule.db');

try {
  if (!fs.existsSync(DB_PATH)) throw new Error(`No database at ${DB_PATH}`);
  const count = decryptAll(new Database(DB_PATH));
  console.log(`Decrypted ${count} stored value(s). Do not start this version again with ENCRYPTION_KEY set unless you want them re-encrypted.`);
} catch (err) {
  console.error(`Nothing was changed: ${err.message}`);
  process.exit(1);
}
