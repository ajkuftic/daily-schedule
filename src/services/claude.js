'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const crypto    = require('crypto');
const { getTravelDuration } = require('./directions');

const MODEL   = 'claude-haiku-4-5';
const RETRIES = 3;
const TIMEOUT = 30_000; // 30 s per attempt

const DEFAULT_BLURB_INSTRUCTION = `A 1-2 sentence blurb about the event itself. Friendly and warm, specific and helpful. Do NOT start with the event name. Do NOT use quotes. Under 40 words.`;

// Everything that changes the cached result belongs in the key, so that a new
// event location, travel origin or Maps key is picked up on the next run.
function blurbCacheKey(event, isoDate, travelInputs) {
  const parts = [event.title, event.start, isoDate, !!event.notes?.trim(), ...travelInputs];
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

async function enrichEventsWithBlurbs(events, city, dateStr, apiKey, isoDate) {
  const db          = require('../db/index');
  const config      = db.getAllConfig();
  const mapsApiKey  = config.google_maps_api_key || '';
  const homeAddress = config.home_address || '';

  if (config.blurbs_enabled === '0') {
    console.log('[blurb] Disabled — skipping blurbs');
    return;
  }
  if (!apiKey) {
    console.log('[blurb] No API key — skipping blurbs');
    return;
  }

  // Prune stale cache entries once per run
  db.pruneBlurbCache();

  const blurbInstruction = (config.blurb_instruction || '').trim() || DEFAULT_BLURB_INSTRUCTION;
  const client = new Anthropic({ apiKey });

  // Build per-account disabled-calendar sets
  const accounts = db.getCalendarAccounts();
  // Account-level master switch
  const accountBlurbsOff = new Set(accounts.filter(a => a.blurbs_enabled === 0).map(a => a.id));
  // Per-calendar disabled sets: { accountId -> Set<calendarId> }
  const calBlurbsOff = new Map(accounts.map(a => [
    a.id,
    new Set(a.metadata?.blurbsDisabledCalendarIds || []),
  ]));
  // Accounts excluded from travel origin calculations
  const travelExcludedAccountIds = new Set(
    accounts.filter(a => a.metadata?.travelLocationExcluded).map(a => a.id)
  );

  const timedEvents = events.filter(e => {
    if (e.allDay) return false;
    if (accountBlurbsOff.has(e.calendarAccountId)) return false;
    const disabledCals = calBlurbsOff.get(e.calendarAccountId);
    if (disabledCals && e.sourceCalendarId && disabledCals.has(e.sourceCalendarId)) return false;
    return true;
  });

  let baseLocation = homeAddress || city;
  for (const e of events) {
    if (e.allDay && e.location && !travelExcludedAccountIds.has(e.calendarAccountId)) {
      baseLocation = e.location;
      break;
    }
  }

  for (let i = 0; i < timedEvents.length; i++) {
    const event = timedEvents[i];

    // A description stands in for the blurb, but the event still needs travel time
    const hasNotes = !!event.notes?.trim();

    const isGenericLogistics = /^(breakfast|lunch|dinner|sleep|wake up|pack|unpack|laundry)$/i.test(event.title.trim());
    if (isGenericLogistics && !event.location) continue;

    const prevEvent       = i > 0 ? timedEvents[i - 1] : null;
    const prevUsable      = prevEvent && prevEvent.location && !travelExcludedAccountIds.has(prevEvent.calendarAccountId);
    const prevLocation    = prevUsable ? prevEvent.location : baseLocation;
    const needsTravel     = config.travel_enabled !== '0' && event.location && prevLocation && event.location !== prevLocation;

    if (hasNotes && !needsTravel) continue;

    const cacheKey = isoDate && blurbCacheKey(event, isoDate,
      needsTravel ? [prevLocation, event.location, mapsApiKey] : [event.location]);

    // Check cache first
    if (cacheKey) {
      const cached = db.getBlurbCache(cacheKey);
      if (cached) {
        if (cached.blurb) event.generatedBlurb = cached.blurb;
        if (cached.travel) {
          event.travelDuration     = cached.travel;
          event.travelFromLocation = prevLocation;
        }
        if (config.blurbs_debug === '1') {
          console.log(`[blurb:debug] Cache hit for "${event.title}"`);
        }
        continue;
      }
    }

    const timeStr         = formatTime(event.start, event.timezone) + ' – ' + formatTime(event.end, event.timezone);
    const locationContext = event.location ? `Location: ${event.location}` : `City context: ${city}`;

    // Try Google Maps first for travel duration
    let mapsDuration = null;
    if (needsTravel && mapsApiKey) {
      mapsDuration = await getTravelDuration(prevLocation, event.location, mapsApiKey);
      if (config.blurbs_debug === '1') {
        console.log(`[blurb:debug] Maps travel "${prevLocation}" → "${event.location}": ${mapsDuration || '(no result)'}`);
      }
    }

    const travelContext = needsTravel ? `\nPrevious location: ${prevLocation}` : '';

    // If Maps gave us a duration, tell Claude to skip the travel part
    const travelInstruction = config.travel_enabled === '0' || mapsDuration
      ? `2. Leave this part completely empty.\n\n`
      : `2. ONLY if the previous location and current location are different and both are known: `
        + `a single short travel duration — JUST the time estimate, nothing else. `
        + `Examples: 'About 20 minutes', 'Allow 30 minutes', 'About 45 min by metro'. `
        + `If no meaningful travel info applies, leave part 2 completely empty.\n\n`;

    const prompt = hasNotes
      ? `Give a driving travel time estimate from the previous location to the event location. `
        + `Reply with JUST the estimate, such as 'About 20 minutes', or NONE if you cannot tell.\n\n`
        + `Previous location: ${prevLocation}\n`
        + `${locationContext}`
      : `You are writing content for a family daily itinerary newsletter. `
      + `For this event, write two things separated by the exact string '---TRAVEL---':\n\n`
      + `1. ${blurbInstruction}\n\n`
      + travelInstruction
      + `Format your response as exactly:\n`
      + `[blurb text]---TRAVEL---[duration only, or blank]\n\n`
      + `Event: ${event.title}\n`
      + `${locationContext}\n`
      + `Time: ${timeStr}\n`
      + `Date: ${dateStr}`
      + travelContext;

    if (config.blurbs_debug === '1') {
      console.log(`[blurb:debug] ── "${event.title}" ──\nPrompt:\n${prompt}`);
    }

    // Claude is not needed when Maps has answered and there is no blurb to write
    const raw = hasNotes && mapsDuration ? '' : await callWithRetry(client, prompt);
    if (raw === null) continue;

    if (raw && config.blurbs_debug === '1') {
      console.log(`[blurb:debug] Raw response: ${raw}`);
    }

    const parts = raw.split('---TRAVEL---');
    if (!hasNotes) {
      if (!raw) continue;
      event.generatedBlurb = parts[0].trim();
    }

    // Prefer Maps duration; fall back to Claude's estimate
    const estimate = (hasNotes ? raw : parts[1] || '').trim();
    const duration = mapsDuration || (hasNotes && !/\d/.test(estimate) ? '' : estimate);

    if (config.blurbs_debug === '1') {
      console.log(`[blurb:debug] Blurb: "${event.generatedBlurb}" | Travel: "${duration || '(none)'}"`);
    }
    if (duration) {
      event.travelDuration     = duration;
      event.travelFromLocation = prevLocation;
    }

    // Cache the result
    if (cacheKey) {
      db.setBlurbCache(cacheKey, event.generatedBlurb || '', duration || '');
    }
  }
}

/** Call the Claude API with up to RETRIES attempts, retrying only on network errors. */
async function callWithRetry(client, prompt) {
  let lastErr;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const message = await client.messages.create({
        model:    MODEL,
        max_tokens: 150,
        messages: [{ role: 'user', content: prompt }],
      }, { timeout: TIMEOUT });
      return message.content[0]?.text?.trim() || '';
    } catch (err) {
      lastErr = err;
      const isNetworkError = err instanceof Anthropic.APIConnectionError
                          || err instanceof Anthropic.APIConnectionTimeoutError;
      if (!isNetworkError) {
        // Auth, quota, model-not-found, etc. — no point retrying
        console.error('[blurb] Non-retryable error:', err.message);
        return null;
      }
      const cause = err.cause?.message || err.cause?.code || '';
      if (attempt < RETRIES) {
        const delay = 1000 * attempt; // 1 s, 2 s
        console.warn(`[blurb] Connection error (attempt ${attempt}/${RETRIES}), retrying in ${delay}ms…${cause ? ' cause: ' + cause : ''}`);
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }
  const cause = lastErr.cause?.message || lastErr.cause?.code || '';
  console.error(`[blurb] Failed after ${RETRIES} attempts: ${lastErr.message}${cause ? ' — ' + cause : ''}`);
  return null;
}

function formatTime(date, tz) {
  return new Intl.DateTimeFormat('en-US', {
    hour:     'numeric',
    minute:   '2-digit',
    hour12:   true,
    timeZone: tz || 'America/New_York',
  }).format(new Date(date));
}

module.exports = { enrichEventsWithBlurbs };
