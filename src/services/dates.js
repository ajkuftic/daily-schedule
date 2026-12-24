'use strict';

/** Tomorrow's date (YYYY-MM-DD) as seen in the given IANA timezone. */
function tomorrowIn(timezone) {
  const today     = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());
  const [y, m, d] = today.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().substring(0, 10);
}

/** True for a real calendar date written as YYYY-MM-DD. */
function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

module.exports = { tomorrowIn, isIsoDate };
