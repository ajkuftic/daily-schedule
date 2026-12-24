'use strict';

const axios  = require('axios');
const { RRule } = require('rrule');

/**
 * Fetch events from a public ICS feed URL.
 *
 * credentials: { url: 'https://...' }
 * metadata:    { displayName: 'Holidays' }
 */
async function fetchICSEvents({ credentials, metadata = {}, isoDate, defaultTz }) {
  const name = metadata.displayName || 'ICS';
  try {
    const { data } = await axios.get(credentials.url, { timeout: 10000, responseType: 'text' });
    const totalVevents = (data.match(/BEGIN:VEVENT/g) || []).length;
    const events = parseICS(data, isoDate, defaultTz, name);
    console.log(`[ics] "${name}": ${totalVevents} total VEVENTs in feed, ${events.length} match ${isoDate}`);
    if (events.length > 0) {
      for (const e of events) console.log(`[ics]   → "${e.title}" allDay=${e.allDay} start=${e.start}`);
    }
    return events;
  } catch (err) {
    console.error(`[ics] "${name}": Failed to fetch feed:`, err.message);
    return [];
  }
}

function parseICS(icsText, isoDate, defaultTz, calendarName) {
  const events = [];

  // Unfold continuation lines (CRLF/LF followed by SPACE or TAB)
  const normalized = icsText
    .replace(/\r\n[ \t]/g, '')
    .replace(/\n[ \t]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  // VALARM blocks carry their own DESCRIPTION/SUMMARY, which are not the event's
  const vevents = (normalized.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) || [])
    .map(block => block.replace(/BEGIN:VALARM[\s\S]*?END:VALARM/g, ''));

  // Pre-pass: any VEVENT with a RECURRENCE-ID replaces (moved) or removes
  // (cancelled) one instance of a series, so the RRULE must not generate it too.
  // Timed instances are matched by the instant they were originally due, because
  // RECURRENCE-ID may be written in UTC or another zone than the series uses.
  const overriddenInstances = new Set(); // "uid:epochMillis" or "uid:YYYYMMDD"
  for (const block of vevents) {
    const uid = block.match(/^UID(?:;[^:]*)?:(.+)$/m)?.[1]?.trim();
    const [, params, recId] = block.match(/^RECURRENCE-ID((?:;[^:]*)?):(.+)$/m) || [];
    if (!uid || !recId) continue;
    const value = recId.trim();
    const tzid  = resolveTz(params.match(/TZID=([^;:]+)/)?.[1], defaultTz);
    overriddenInstances.add(`${uid}:${/^\d{8}$/.test(value) ? value : icalToUtc(value, tzid).getTime()}`);
  }

  for (const block of vevents) {
    // Skip cancelled instance overrides — they are not real events
    const status = block.match(/^STATUS(?:;[^:]*)?:(.+)$/m)?.[1]?.trim();
    if (status === 'CANCELLED') continue;
    // Get the value of a property (stripping any ;param=value parameters)
    const getProp = (key) => {
      const m = block.match(new RegExp(`^${key}(?:;[^:]*)?:(.+)$`, 'm'));
      return m ? m[1].trim() : null;
    };

    // Get a specific parameter from a property line (e.g. TZID from DTSTART;TZID=America/Chicago:...)
    const getParam = (key, param) => {
      const m = block.match(new RegExp(`^${key};[^:]*?${param}=([^;:\r\n]+)`, 'm'));
      return m ? m[1].trim() : null;
    };

    const dtstart = getProp('DTSTART');
    if (!dtstart) continue;

    const rruleStr   = getProp('RRULE');
    const dtend      = getProp('DTEND');
    const uid        = getProp('UID') || '';
    const isAllDay   = /^\d{8}$/.test(dtstart);

    // Collect ALL EXDATE lines (Google may emit one per excluded date)
    const exdateValues = [...block.matchAll(/^EXDATE(?:;[^:]*)?:(.+)$/gm)].map(m => m[1].trim());

    // Determine the timezone for this event's DTSTART
    const eventTzid = dtstart.endsWith('Z')
      ? 'UTC'
      : resolveTz(getParam('DTSTART', 'TZID'), defaultTz);

    let rawDate = null;
    let start, end;

    if (isAllDay) {
      rawDate = `${dtstart.substring(0,4)}-${dtstart.substring(4,6)}-${dtstart.substring(6,8)}`;
      // DTEND is exclusive. Without one the event lasts DURATION, or else one day.
      let endDate = dtend && `${dtend.substring(0,4)}-${dtend.substring(4,6)}-${dtend.substring(6,8)}`;
      if (!endDate || endDate <= rawDate) endDate = addDays(rawDate, durationDays(getProp('DURATION')));

      if (rruleStr) {
        // Recurring all-day: find an occurrence that covers isoDate. A multi-day
        // one may have started on an earlier day.
        const span = daysBetween(rawDate, endDate);
        let occStart = null;
        for (let back = 0; back < span && !occStart; back++) {
          const day = addDays(isoDate, -back);
          if (day < rawDate || overriddenInstances.has(`${uid}:${day.replace(/-/g, '')}`)) continue;
          if (isAllDayOccurrence(rawDate, rruleStr, exdateValues, day)) occStart = day;
        }
        if (!occStart) continue;
        console.log(`[ics:allday] "${getProp('SUMMARY')}" matched via RRULE — DTSTART=${rawDate} RRULE=${rruleStr}`);
        rawDate = occStart;
        start   = new Date(`${occStart}T00:00:00`);
        end     = new Date(`${addDays(occStart, span)}T00:00:00`);
      } else {
        // Single / multi-day: include if isoDate falls within [rawDate, endDate)
        if (isoDate < rawDate || isoDate >= endDate) continue;
        console.log(`[ics:allday] "${getProp('SUMMARY')}" matched directly — DTSTART=${rawDate} DTEND=${endDate}`);
        start = new Date(`${rawDate}T00:00:00`);
        end   = new Date(`${endDate}T00:00:00`);
      }
    } else {
      if (rruleStr) {
        // Recurring timed event: find the single occurrence on isoDate
        const isOverridden = (occ) =>
          overriddenInstances.has(`${uid}:${occ.getTime()}`) ||
          overriddenInstances.has(`${uid}:${utcToWall(occ, eventTzid).toISOString().substring(0, 10).replace(/-/g, '')}`);
        const occ = getTimedOccurrenceOnDate(dtstart, eventTzid, rruleStr, exdateValues, dtend, isoDate, defaultTz, isOverridden);
        if (!occ) continue;
        ({ start, end } = occ);
      } else {
        // Non-recurring timed event — pass through; orchestrator filters by date
        const endTzid = resolveTz(getParam('DTEND', 'TZID'), eventTzid);
        start = icalToUtc(dtstart, eventTzid);
        end   = dtend ? icalToUtc(dtend, endTzid) : start;
      }
    }

    events.push({
      title:    (getProp('SUMMARY') || '(No title)').replace(/\\,/g, ',').replace(/\\n/g, ' ').replace(/\\;/g, ';'),
      start:    start.toISOString(),
      end:      end.toISOString(),
      timezone: defaultTz,
      rawDate,
      location: (getProp('LOCATION')    || '').replace(/\\n/g, ' ').replace(/\\,/g, ','),
      notes:    (getProp('DESCRIPTION') || '').replace(/\\n/g, '\n').replace(/\\,/g, ','),
      allDay:   isAllDay,
      calendar: calendarName,
    });
  }

  return events;
}

/** Shift a 'YYYY-MM-DD' date by a number of days. */
function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().substring(0, 10);
}

function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Whole days in an all-day DURATION such as 'P3D' or 'P1W'; 1 if absent. */
function durationDays(duration) {
  const m = duration?.match(/^\+?P(?:(\d+)W)?(?:(\d+)D)?/);
  return (parseInt(m?.[1] || 0, 10) * 7 + parseInt(m?.[2] || 0, 10)) || 1;
}

/**
 * Check whether isoDate is a valid occurrence of an all-day recurring event.
 * @param {string} rawStart - 'YYYY-MM-DD' of DTSTART
 * @param {string} rruleStr - RRULE value, e.g. 'FREQ=WEEKLY;BYDAY=MO'
 * @param {string|null} exdateStr
 * @param {string} isoDate  - 'YYYY-MM-DD' target date
 */
function isAllDayOccurrence(rawStart, rruleStr, exdateStr, isoDate) {
  try {
    const dtstart = new Date(`${rawStart}T00:00:00Z`);

    // Some calendar apps (e.g. Apple Calendar birthday exports) emit
    // FREQ=YEARLY;BYMONTHDAY=N without BYMONTH. Per RFC 5545 that expands
    // to the Nth of *every* month, not just the start month — clearly not
    // the intent for a birthday. Inject BYMONTH from DTSTART to fix it.
    let fixedRrule = rruleStr;
    if (/FREQ=YEARLY/i.test(rruleStr) && /BYMONTHDAY=/i.test(rruleStr) && !/BYMONTH=/i.test(rruleStr)) {
      const month = parseInt(rawStart.split('-')[1], 10);
      fixedRrule = rruleStr + `;BYMONTH=${month}`;
    }

    const rule = new RRule({ ...RRule.parseString(fixedRrule), dtstart });

    // Build exclusion set
    const exdates = buildExdateSet(exdateStr, 'UTC');

    // Search a ±1-day window around isoDate
    const from = new Date(`${isoDate}T00:00:00Z`);
    from.setUTCDate(from.getUTCDate() - 1);
    const to = new Date(`${isoDate}T00:00:00Z`);
    to.setUTCDate(to.getUTCDate() + 2);

    for (const occ of rule.between(from, to, true)) {
      const occDate = occ.toISOString().substring(0, 10);
      if (occDate === isoDate && !exdates.has(occDate)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Find the single occurrence of a recurring timed event that falls on isoDate
 * (interpreted in defaultTz). Returns { start, end } as Date objects or null.
 */
function getTimedOccurrenceOnDate(dtstart, eventTzid, rruleStr, exdateStr, dtend, isoDate, defaultTz, isOverridden) {
  try {
    const origStart  = icalToUtc(dtstart, eventTzid);
    const origEnd    = dtend ? icalToUtc(dtend, eventTzid) : null;
    const durationMs = origEnd ? origEnd - origStart : 60 * 60 * 1000;

    const exdates = buildExdateSet(exdateStr, eventTzid);

    // Expand in the event's local wall-clock time, so that a 5 PM event stays at
    // 5 PM on both sides of a daylight saving change. RRule only does UTC maths,
    // so the wall-clock fields are carried in the UTC slots of each Date.
    const options = { ...RRule.parseString(rruleStr), dtstart: utcToWall(origStart, eventTzid) };
    if (options.until && /UNTIL=\d{8}T\d{6}Z/i.test(rruleStr)) {
      options.until = utcToWall(options.until, eventTzid);
    }
    const rule = new RRule(options);

    // Search ±1 UTC day around isoDate to safely catch timezone offsets
    const from = new Date(`${isoDate}T00:00:00Z`);
    from.setUTCDate(from.getUTCDate() - 1);
    const to = new Date(`${isoDate}T00:00:00Z`);
    to.setUTCDate(to.getUTCDate() + 2);

    for (const wallOcc of rule.between(from, to, true)) {
      const occ = wallToUtc(wallOcc, eventTzid);
      // Check the occurrence falls on isoDate in the display timezone
      const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: defaultTz }).format(occ);
      if (localDate !== isoDate) continue;
      if (exdates.has(occ.toISOString().substring(0, 10))) continue;
      if (isOverridden(occ)) continue;
      return { start: occ, end: new Date(occ.getTime() + durationMs) };
    }
    return null;
  } catch (err) {
    console.warn('[ics] RRULE expansion error:', err.message);
    return null;
  }
}

/**
 * Convert an ICS datetime string to a UTC Date, honouring the TZID.
 * For a 'Z' suffix: parse as UTC.
 * For local time strings: treat as the given TZID.
 */
function icalToUtc(str, tzid) {
  if (str.endsWith('Z')) return parseICalDate(str);

  const part = (from, to) => parseInt(str.substring(from, to), 10) || 0;
  return wallToUtc(new Date(Date.UTC(
    part(0, 4), part(4, 6) - 1, part(6, 8),
    part(9, 11), part(11, 13), part(13, 15),
  )), tzid);
}

/** Local time in tzid for a UTC instant, returned in the UTC fields of a Date. */
function utcToWall(date, tzid) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tzid, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date);
  const get = (t) => parseInt(parts.find(p => p.type === t).value, 10);
  return new Date(Date.UTC(
    get('year'), get('month') - 1, get('day'),
    get('hour'), get('minute'), get('second'),
  ));
}

/** Inverse of utcToWall: the UTC instant at which tzid shows the given local time. */
function wallToUtc(wall, tzid) {
  const offset = (t) => utcToWall(new Date(t), tzid).getTime() - t;
  const guess  = wall.getTime() - offset(wall.getTime());
  // Second pass corrects for a DST change between the guess and the real instant
  return new Date(wall.getTime() - offset(guess));
}

/** Return tzid if Intl recognises it (Outlook emits names it does not), else fallback. */
function resolveTz(tzid, fallback) {
  if (!tzid) return fallback;
  const name = tzid.replace(/"/g, '');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return name;
  } catch {
    return fallback;
  }
}

/** Build a Set of excluded date strings (YYYY-MM-DD) from an array of EXDATE property values. */
function buildExdateSet(exdateValues, tzid) {
  const set = new Set();
  for (const exdateStr of exdateValues) {
    for (const ex of exdateStr.split(',')) {
      try { set.add(icalToUtc(ex.trim(), tzid).toISOString().substring(0, 10)); } catch {}
    }
  }
  return set;
}

function parseICalDate(str) {
  const clean = str.replace(/Z$/, '');
  if (clean.length < 15) return new Date(clean);
  return new Date(
    `${clean.substring(0,4)}-${clean.substring(4,6)}-${clean.substring(6,8)}` +
    `T${clean.substring(9,11)}:${clean.substring(11,13)}:${clean.substring(13,15)}` +
    (str.endsWith('Z') ? 'Z' : '')
  );
}

module.exports = { fetchICSEvents, parseICS };
