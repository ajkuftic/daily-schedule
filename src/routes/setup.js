'use strict';

const path       = require('path');
const fs         = require('fs');
const multer     = require('multer');
const express    = require('express');
const nodemailer = require('nodemailer');
const { DAVClient } = require('tsdav');
const db         = require('../db/index');
const { reschedule } = require('../scheduler');
const { isValidTimezone } = require('../services/timezone');
const { validateCsrf } = require('../middleware/csrf');

const DATA_DIR    = process.env.DATA_DIR || path.join(__dirname, '../../data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');

const logoUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename:    (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || '.png';
      cb(null, `logo${ext}`);
    },
  }),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2 MB
  fileFilter: (req, file, cb) => {
    if (/^image\/(png|jpeg|gif|svg\+xml|webp)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Logo must be an image file (PNG, JPG, GIF, SVG, WebP)'));
  },
});

const router = express.Router();

// ── helpers ───────────────────────────────────────────────────────────────────

/** Trimmed per-calendar timezone, or undefined when left blank. Throws if unknown. */
function parseDisplayTimezone(value) {
  const tz = (value || '').trim();
  if (tz && !isValidTimezone(tz)) throw new Error(`Unknown timezone "${tz}" — use a name like America/Chicago`);
  return tz || undefined;
}

function errRedirect(res, url, err) {
  const msg = encodeURIComponent((err && err.message) || String(err));
  res.redirect(`${url}?error=${msg}`);
}

async function validateIcsUrl(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ICS URL`);
  const text = await res.text();
  if (!text.includes('BEGIN:VCALENDAR')) throw new Error('URL does not appear to be a valid ICS/iCal feed');
}

async function fetchCalDAVCalendars({ serverUrl, username, password, authMethod }) {
  const client = new DAVClient({
    serverUrl,
    credentials: { username, password },
    authMethod:  authMethod || 'Basic',
    defaultAccountType: 'caldav',
  });
  await client.login();
  const cals = await client.fetchCalendars();
  return cals.map(c => ({ url: c.url, displayName: c.displayName || c.url }));
}

// ── DASHBOARD ─────────────────────────────────────────────────
router.get('/', (req, res) => {
  const config       = db.getAllConfig();
  const logs         = db.getRecentLogs(10);
  const calendars    = db.getCalendarAccounts();
  const emailAccount = db.getEmailAccount();
  const recipients   = db.getRecipients();
  res.render('index', { config, logs, calendars, emailAccount, recipients, flash: req.query });
});

// ── FAMILY / GENERAL SETTINGS ─────────────────────────────────
router.get('/family', (req, res) => {
  const config = db.getAllConfig();
  res.render('setup-family', { config, flash: req.query });
});

router.post('/family', (req, res) => {
  try {
    const { family_name, from_name, timezone, default_city, default_lat, default_lon, home_address, alert_email } = req.body;
    if (!family_name) throw new Error('Family name is required');
    const tz = (timezone || '').trim();
    if (!tz)                  throw new Error('Timezone is required');
    if (!isValidTimezone(tz)) throw new Error(`Unknown timezone "${tz}" — use a name like America/Chicago`);
    db.setConfig('family_name',  family_name);
    db.setConfig('from_name',    from_name || `The Daily ${family_name}`);
    db.setConfig('timezone',     tz);
    db.setConfig('default_city', default_city);
    db.setConfig('default_lat',  default_lat);
    db.setConfig('default_lon',  default_lon);
    db.setConfig('home_address', home_address || '');
    db.setConfig('alert_email',  alert_email || '');
    reschedule(); // the send time is in the family timezone
    res.redirect('/setup/family?saved=1');
  } catch (err) {
    errRedirect(res, '/setup/family', err);
  }
});

// ── API KEYS ──────────────────────────────────────────────────
router.get('/api-keys', (req, res) => {
  const config = db.getAllConfig();
  res.render('setup-api-keys', { config, flash: req.query });
});

router.post('/api-keys', (req, res) => {
  try {
    const { claude_api_key, html2pdf_api_key, google_maps_api_key, epson_connect_email, epson_enabled } = req.body;
    if (claude_api_key       && !claude_api_key.startsWith('••'))       db.setConfig('claude_api_key',       claude_api_key);
    if (html2pdf_api_key     && !html2pdf_api_key.startsWith('••'))     db.setConfig('html2pdf_api_key',     html2pdf_api_key);
    if (google_maps_api_key  && !google_maps_api_key.startsWith('••'))  db.setConfig('google_maps_api_key',  google_maps_api_key);
    db.setConfig('epson_connect_email', epson_connect_email || '');
    db.setConfig('epson_enabled', epson_enabled === '1' ? '1' : '');
    res.redirect('/setup/api-keys?saved=1');
  } catch (err) {
    errRedirect(res, '/setup/api-keys', err);
  }
});

// ── CALENDARS ─────────────────────────────────────────────────
router.get('/calendars', (req, res) => {
  const accounts = db.getCalendarAccounts();
  res.render('setup-calendars', { accounts, flash: req.query });
});

// Save CalDAV account — validate credentials, fetch calendar list, redirect to picker
router.post('/calendars/caldav', async (req, res) => {
  try {
    const { name, server_url, username, password, auth_method, is_reminder } = req.body;
    if (!server_url) throw new Error('Server URL is required');
    if (!username)   throw new Error('Username is required');
    if (!password)   throw new Error('Password is required');
    const calendars = await fetchCalDAVCalendars({ serverUrl: server_url, username, password, authMethod: auth_method || 'Basic' });
    req.session.pendingCalDAVCreds     = { name, server_url, username, password, auth_method, is_reminder };
    req.session.pendingCalDAVCalendars = calendars;
    res.redirect('/setup/calendars/caldav-pick');
  } catch (err) {
    errRedirect(res, '/setup/calendars', err);
  }
});

// CalDAV calendar picker (after credential validation)
router.get('/calendars/caldav-pick', (req, res) => {
  const calendars = req.session.pendingCalDAVCalendars;
  if (!calendars) return res.redirect('/setup/calendars?error=session-expired');
  res.render('setup-caldav-pick', {
    calendars,
    editMode:    false,
    account:     null,
    currentUrls: new Set(),
    flash:       req.query,
  });
});

router.post('/calendars/caldav-pick', (req, res) => {
  const creds = req.session.pendingCalDAVCreds;
  if (!creds) return res.redirect('/setup/calendars?error=session-expired');
  const selectedUrls = [].concat(req.body.calendar_urls || []);
  const accountId    = creds.accountId ? parseInt(creds.accountId, 10) : undefined;
  const name         = (req.body.account_name || creds.name || 'CalDAV').trim();
  // Get existing account for metadata merge (edit mode)
  const existingAccount = accountId ? db.getCalendarAccount(accountId) : null;
  const baseMeta = (existingAccount && existingAccount.metadata) || {};
  let displayTimezone;
  try {
    displayTimezone = parseDisplayTimezone(req.body.display_timezone);
  } catch (err) {
    return errRedirect(res, accountId ? `/setup/calendars/${accountId}/edit` : '/setup/calendars/caldav-pick', err);
  }
  const newMeta = {
    ...baseMeta,
    displayName:     name,
    calendarUrls:    selectedUrls,
    skipAllDay:      req.body.skip_all_day === '1',
    filterKeywords:  (req.body.filter_keywords || '').split('\n').map(s => s.trim()).filter(Boolean),
    displayTimezone,
  };
  db.upsertCalendarAccount({
    id:          accountId,
    name,
    provider:    'caldav',
    is_reminder: !!creds.is_reminder,
    credentials: { serverUrl: creds.server_url, username: creds.username, password: creds.password, authMethod: creds.auth_method || 'Basic' },
    metadata:    newMeta,
  });
  delete req.session.pendingCalDAVCreds;
  delete req.session.pendingCalDAVCalendars;
  res.redirect('/setup/calendars?saved=caldav');
});

// Save ICS feed
router.post('/calendars/ics', async (req, res) => {
  try {
    const { name, url, is_reminder } = req.body;
    if (!url) throw new Error('ICS URL is required');
    await validateIcsUrl(url);
    db.upsertCalendarAccount({
      name,
      provider:    'ics',
      is_reminder: !!is_reminder,
      credentials: { url },
      metadata:    { displayName: name },
    });
    res.redirect('/setup/calendars?saved=ics');
  } catch (err) {
    errRedirect(res, '/setup/calendars', err);
  }
});

// Toggle blurbs for a calendar
router.post('/calendars/:id/blurbs', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const enabled = [].concat(req.body.blurbs_enabled).some(x => x === 'on' || x === '1');
  db.setCalendarBlurbs(id, enabled);
  res.redirect('/setup/calendars?saved=blurbs');
});

// Toggle travel-location exclusion for a calendar
router.post('/calendars/:id/travel', (req, res) => {
  const id      = parseInt(req.params.id, 10);
  const account = db.getCalendarAccount(id);
  if (!account) return res.redirect('/setup/calendars?error=Calendar+not+found');
  const excluded = [].concat(req.body.travel_excluded).some(x => x === 'on' || x === '1');
  const newMeta  = { ...(account.metadata || {}), travelLocationExcluded: excluded };
  db.upsertCalendarAccount({ ...account, metadata: newMeta });
  res.redirect('/setup/calendars?saved=travel');
});

// Edit calendar account
router.get('/calendars/:id/edit', async (req, res) => {
  const id      = parseInt(req.params.id, 10);
  const account = db.getCalendarAccount(id);
  if (!account) return res.redirect('/setup/calendars?error=Calendar+not+found');

  if (account.provider === 'caldav') {
    try {
      const calendars  = await fetchCalDAVCalendars({ ...account.credentials, authMethod: account.credentials.authMethod });
      const currentUrls = new Set(account.metadata?.calendarUrls || []);
      // Store creds in session so POST /caldav-pick can save with the existing account id
      req.session.pendingCalDAVCreds     = { ...account.credentials, server_url: account.credentials.serverUrl, name: account.name, is_reminder: account.is_reminder, accountId: id };
      req.session.pendingCalDAVCalendars = calendars;
      return res.render('setup-caldav-pick', { calendars, editMode: true, account, currentUrls, flash: req.query });
    } catch (err) {
      return errRedirect(res, '/setup/calendars', err);
    }
  }

  // ICS and other providers: rename only
  res.render('setup-calendar-rename', { account, flash: req.query });
});

router.post('/calendars/:id/edit', (req, res) => {
  try {
    const id      = parseInt(req.params.id, 10);
    const account = db.getCalendarAccount(id);
    if (!account) return res.redirect('/setup/calendars?error=Calendar+not+found');
    const newName = (req.body.account_name || '').trim() || account.name;
    const newMeta = {
      ...(account.metadata || {}),
      skipAllDay:      req.body.skip_all_day === '1',
      filterKeywords:  (req.body.filter_keywords || '').split('\n').map(s => s.trim()).filter(Boolean),
      displayTimezone: parseDisplayTimezone(req.body.display_timezone),
    };
    db.upsertCalendarAccount({ ...account, name: newName, metadata: newMeta });
    res.redirect('/setup/calendars?saved=edited');
  } catch (err) {
    errRedirect(res, `/setup/calendars/${parseInt(req.params.id, 10)}/edit`, err);
  }
});

// Delete calendar account
router.post('/calendars/delete/:id', (req, res) => {
  db.deleteCalendarAccount(parseInt(req.params.id, 10));
  res.redirect('/setup/calendars?deleted=1');
});

// ── EMAIL ─────────────────────────────────────────────────────
router.get('/email', (req, res) => {
  const account = db.getEmailAccount();
  res.render('setup-email', { account, flash: req.query });
});

router.post('/email/smtp', async (req, res) => {
  try {
    const { host, port, user, password, from } = req.body;
    if (!host || !user) throw new Error('Host and username are required');

    // Allow blank password on edit — keep the existing one
    let finalPassword = password;
    if (!finalPassword) {
      const existing = db.getEmailAccount();
      if (!existing) throw new Error('Password is required for a new configuration');
      finalPassword = existing.credentials.password;
    }

    const portNum  = parseInt(port, 10) || 587;
    const secure   = portNum === 465;
    const transport = nodemailer.createTransport({
      host,
      port:       portNum,
      secure,
      requireTLS: !secure,
      auth:       { user, pass: finalPassword },
    });
    await transport.verify();
    db.upsertEmailAccount({
      provider:    'smtp',
      credentials: { host, port: portNum, secure, user, password: finalPassword, from: from || user },
    });
    res.redirect('/setup/email?saved=smtp');
  } catch (err) {
    errRedirect(res, '/setup/email', err);
  }
});

// ── SCHEDULE ──────────────────────────────────────────────────
router.get('/schedule', (req, res) => {
  res.redirect('/setup/recipients');
});

router.post('/schedule', (req, res) => {
  try {
    const raw = (req.body.send_time || '').trim();
    if (!raw) throw new Error('A send time is required');

    let hour, minute;

    // "4:13 PM", "9 AM", "9:00am"
    const ampm = raw.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
    if (ampm) {
      hour   = parseInt(ampm[1], 10);
      minute = ampm[2] ? parseInt(ampm[2], 10) : 0;
      const pm = ampm[3].toLowerCase() === 'pm';
      if (hour < 1 || hour > 12) throw new Error('Hour must be 1–12 when using AM/PM');
      if (hour === 12) hour = pm ? 12 : 0;
      else if (pm) hour += 12;
    } else {
      // "14:30", "9:00", "21"
      const hhmm = raw.match(/^(\d{1,2})(?::(\d{2}))?$/);
      if (!hhmm) throw new Error('Could not parse time — try "9:00 PM" or "21:00"');
      hour   = parseInt(hhmm[1], 10);
      minute = hhmm[2] ? parseInt(hhmm[2], 10) : 0;
    }

    if (isNaN(hour) || isNaN(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      throw new Error('Invalid time value');
    }
    db.setConfig('schedule_hour',   hour);
    db.setConfig('schedule_minute', minute);
    db.setConfig('setup_complete', true);
    reschedule();
    res.redirect('/setup/recipients?saved=1');
  } catch (err) {
    errRedirect(res, '/setup/recipients', err);
  }
});

// ── BLURBS ────────────────────────────────────────────────────
const DEFAULT_BLURB_INSTRUCTION = `A 1-2 sentence blurb about the event itself. Friendly and warm, specific and helpful. Do NOT start with the event name. Do NOT use quotes. Under 40 words.`;

router.get('/blurbs', (req, res) => {
  const config = db.getAllConfig();
  res.render('setup-blurbs', { config, DEFAULT_BLURB_INSTRUCTION, flash: req.query });
});

router.post('/blurbs', (req, res) => {
  try {
    const { blurbs_enabled, travel_enabled, blurbs_debug, blurb_instruction } = req.body;
    // Accept 'on' (bare checkbox) or '1' (checkbox with hidden-field fallback)
    const boolField = v => [].concat(v).some(x => x === 'on' || x === '1');
    db.setConfig('blurbs_enabled', boolField(blurbs_enabled) ? '1' : '0');
    db.setConfig('travel_enabled', boolField(travel_enabled) ? '1' : '0');
    db.setConfig('blurbs_debug',   boolField(blurbs_debug)   ? '1' : '0');
    const instruction = (blurb_instruction || '').trim();
    db.setConfig('blurb_instruction', instruction || DEFAULT_BLURB_INSTRUCTION);
    res.redirect('/setup/blurbs?saved=1');
  } catch (err) {
    errRedirect(res, '/setup/blurbs', err);
  }
});

// ── BRANDING ──────────────────────────────────────────────────
router.get('/branding', (req, res) => {
  const config = db.getAllConfig();
  res.render('setup-branding', { config, flash: req.query });
});

router.post('/branding', logoUpload.single('branding_logo_file'), (req, res) => {
  if (!validateCsrf(req, res)) return;
  try {
    const { branding_primary_color_hex, branding_accent_color_hex, branding_logo_url } = req.body;
    const hexRe = /^#[0-9a-fA-F]{6}$/;
    if (branding_primary_color_hex && !hexRe.test(branding_primary_color_hex)) throw new Error('Primary color must be a valid hex code (e.g. #1a2e4a)');
    if (branding_accent_color_hex  && !hexRe.test(branding_accent_color_hex))  throw new Error('Accent color must be a valid hex code (e.g. #c9a96e)');
    db.setConfig('branding_primary_color', branding_primary_color_hex || '#1a2e4a');
    db.setConfig('branding_accent_color',  branding_accent_color_hex  || '#c9a96e');
    db.setConfig('seasonal_themes_enabled', req.body.seasonal_themes_enabled === '1' ? '1' : '0');

    // File upload takes priority over URL; if neither provided keep existing
    if (req.file) {
      db.setConfig('branding_logo_url', `/uploads/${req.file.filename}`);
    } else if ((branding_logo_url || '').trim()) {
      db.setConfig('branding_logo_url', branding_logo_url.trim());
    }

    res.redirect('/setup/branding?saved=1');
  } catch (err) {
    errRedirect(res, '/setup/branding', err);
  }
});

router.post('/branding/remove-logo', (req, res) => {
  const current = db.getConfig('branding_logo_url') || '';
  if (current.startsWith('/uploads/')) {
    const filePath = path.join(UPLOADS_DIR, path.basename(current));
    fs.unlink(filePath, () => {});
  }
  db.setConfig('branding_logo_url', '');
  res.redirect('/setup/branding?saved=1');
});

// ── WEBHOOKS ──────────────────────────────────────────────────
router.get('/webhooks', (req, res) => {
  // Auto-generate a secret on first visit
  if (!db.getConfig('webhook_secret')) {
    const crypto = require('crypto');
    db.setConfig('webhook_secret', crypto.randomBytes(24).toString('hex'));
  }
  const config = db.getAllConfig();
  const host     = req.headers.host || `localhost:${process.env.PORT || 3000}`;
  const protocol = req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  res.render('setup-webhooks', { config, host, protocol, flash: req.query });
});

router.post('/webhooks', (req, res) => {
  try {
    const { action, webhook_outgoing_url, webhook_distribution_url, webhook_distribution_secret } = req.body;

    if (action === 'regenerate') {
      const crypto = require('crypto');
      db.setConfig('webhook_secret', crypto.randomBytes(24).toString('hex'));
    }

    if (action === 'save-outgoing') {
      db.setConfig('webhook_outgoing_url',      webhook_outgoing_url || '');
      db.setConfig('webhook_outgoing_template', req.body.webhook_outgoing_template || '');
    }

    if (action === 'save-distribution') {
      db.setConfig('webhook_distribution_url',    webhook_distribution_url    || '');
      // The secret is never sent back to the page, so blank means "keep"
      if (req.body.webhook_distribution_secret_remove === '1') {
        db.setConfig('webhook_distribution_secret', '');
      } else if (webhook_distribution_secret) {
        db.setConfig('webhook_distribution_secret', webhook_distribution_secret);
      }
    }

    if (action === 'save-ifttt') {
      db.setConfig('ifttt_enabled', req.body.ifttt_enabled === '1' ? '1' : '');
    }

    res.redirect('/setup/webhooks?saved=1');
  } catch (err) {
    errRedirect(res, '/setup/webhooks', err);
  }
});

// ── STORAGE ───────────────────────────────────────────────────
const { buildAuthUrl, exchangeCode } = require('../services/storage/google-drive');
const { uploadPDF } = require('../services/storage/index');

router.get('/storage', (req, res) => {
  const config = db.getAllConfig();
  res.render('setup-storage', { config, flash: req.query });
});

router.post('/storage', (req, res) => {
  try {
    const {
      storage_provider,
      storage_google_drive_client_id,
      storage_google_drive_client_secret,
      storage_google_drive_folder_id,
      storage_s3_sub_provider,
      storage_s3_endpoint,
      storage_s3_region,
      storage_s3_bucket,
      storage_s3_access_key_id,
      storage_s3_secret_access_key,
      storage_local_keep,
    } = req.body;

    db.setConfig('storage_provider', storage_provider || '');

    // Google Drive
    db.setConfig('storage_google_drive_client_id',     storage_google_drive_client_id     || '');
    if (storage_google_drive_client_secret) {
      db.setConfig('storage_google_drive_client_secret', storage_google_drive_client_secret);
    }
    db.setConfig('storage_google_drive_folder_id',     storage_google_drive_folder_id     || '');

    // S3-compatible
    db.setConfig('storage_s3_sub_provider',      storage_s3_sub_provider      || '');
    db.setConfig('storage_s3_endpoint',          storage_s3_endpoint          || '');
    db.setConfig('storage_s3_region',            storage_s3_region            || '');
    db.setConfig('storage_s3_bucket',            storage_s3_bucket            || '');
    db.setConfig('storage_s3_access_key_id',     storage_s3_access_key_id     || '');
    if (storage_s3_secret_access_key) {
      db.setConfig('storage_s3_secret_access_key', storage_s3_secret_access_key);
    }

    // Local
    db.setConfig('storage_local_keep', storage_local_keep || '30');

    res.redirect('/setup/storage?saved=1');
  } catch (err) {
    errRedirect(res, '/setup/storage', err);
  }
});

// ── GOOGLE DRIVE OAUTH FLOW ───────────────────────────────────
function gdriveRedirectUri(req) {
  // Build an absolute redirect URI from the incoming request so it works
  // regardless of host, port, or reverse-proxy prefix.
  const proto = req.headers['x-forwarded-proto'] || req.protocol;
  const host  = req.headers['x-forwarded-host']  || req.get('host');
  return `${proto}://${host}/setup/storage/google-drive/callback`;
}

router.get('/storage/google-drive/connect', (req, res) => {
  const clientId = db.getConfig('storage_google_drive_client_id');
  if (!clientId) {
    return res.redirect('/setup/storage?error=' + encodeURIComponent('Save your Client ID first'));
  }
  res.redirect(buildAuthUrl(clientId, gdriveRedirectUri(req)));
});

router.get('/storage/google-drive/callback', async (req, res) => {
  const { code, error } = req.query;
  if (error) {
    return res.redirect('/setup/storage?error=' + encodeURIComponent(`Google auth denied: ${error}`));
  }
  if (!code) {
    return res.redirect('/setup/storage?error=' + encodeURIComponent('No authorisation code returned'));
  }
  try {
    const clientId     = db.getConfig('storage_google_drive_client_id');
    const clientSecret = db.getConfig('storage_google_drive_client_secret');
    const tokens = await exchangeCode(code, clientId, clientSecret, gdriveRedirectUri(req));
    db.setConfig('storage_google_drive_refresh_token', tokens.refresh_token);
    res.redirect('/setup/storage?saved=1&gdrive_connected=1');
  } catch (err) {
    errRedirect(res, '/setup/storage', err);
  }
});

// ── STORAGE TEST UPLOAD ───────────────────────────────────────
router.post('/storage/test', async (req, res) => {
  try {
    const config = db.getAllConfig();
    // Build a tiny PDF-like buffer — just enough to verify the upload path works.
    // We use a real minimal PDF so Drive accepts it without complaint.
    const testPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj ' +
      '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj ' +
      '3 0 obj<</Type/Page/MediaBox[0 0 100 100]/Parent 2 0 R>>endobj\n' +
      'xref\n0 4\n0000000000 65535 f\n0000000009 00000 n\n' +
      '0000000058 00000 n\n0000000115 00000 n\n' +
      'trailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF'
    );
    const filename = `test-upload-${Date.now()}.pdf`;
    const result   = await uploadPDF(testPdf, filename, config);
    if (!result) {
      return res.json({ ok: false, error: 'Storage provider not configured or upload returned null' });
    }
    res.json({ ok: true, url: result.url || result.path || 'uploaded' });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

module.exports = router;
