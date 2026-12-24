'use strict';

const DEFAULT_TIMEZONE = 'America/New_York';

function isValidTimezone(tz) {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Return tz if it is usable, else the fallback. Guards values already stored. */
function resolveTimezone(tz, fallback = DEFAULT_TIMEZONE) {
  if (isValidTimezone(tz)) return tz;
  if (tz) console.warn(`[timezone] Invalid timezone "${tz}" — using ${fallback}`);
  return fallback;
}

module.exports = { isValidTimezone, resolveTimezone };
