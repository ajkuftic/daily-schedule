'use strict';

const { DAVClient } = require('tsdav');
const { parseICS } = require('./ics');

/**
 * Fetch events from a CalDAV server (Apple iCloud, Fastmail, Nextcloud, etc.)
 *
 * credentials: {
 *   serverUrl:     'https://caldav.fastmail.com',
 *   username:      'user@fastmail.com',
 *   password:      'app-specific-password',
 *   authMethod:    'Basic' | 'Digest' | 'OAuth'
 * }
 * metadata: {
 *   calendarUrls:   ['/dav/calendars/user@fastmail.com/calendar/'],  // optional filter
 *   isReminder:     false,
 *   displayName:    'Fastmail'
 * }
 */
async function fetchCalDAVEvents({
  credentials,
  metadata = {},
  dayStart,
  dayEnd,
  isoDate,
  defaultTz,
}) {
  const client = new DAVClient({
    serverUrl:  credentials.serverUrl,
    credentials: {
      username: credentials.username,
      password: credentials.password,
    },
    authMethod:    credentials.authMethod || 'Basic',
    defaultAccountType: 'caldav',
  });

  await client.login();

  const calendars = await client.fetchCalendars();
  const allEvents = [];

  // Ask the server for a day either side, so that no timezone offset drops an
  // event; parseICS and the orchestrator then keep only the target date.
  const DAY = 86400000;
  const timeRange = {
    start: new Date(dayStart.getTime() - DAY).toISOString(),
    end:   new Date(dayEnd.getTime() + DAY).toISOString(),
  };

  const targetCalendars = metadata.calendarUrls?.length
    ? calendars.filter(c => metadata.calendarUrls.includes(c.url))
    : calendars;

  for (const cal of targetCalendars) {
    try {
      const objects = await client.fetchCalendarObjects({
        calendar:    cal,
        timeRange,
      });
      const calendarName = metadata.displayName || cal.displayName || 'CalDAV';

      // One object holds a whole series, including its moved and cancelled instances
      for (const obj of objects) {
        allEvents.push(...parseICS(obj.data, isoDate, defaultTz, calendarName));
      }
    } catch (err) {
      console.error(`[caldav] Error fetching calendar ${cal.url}:`, err.message);
    }
  }

  return allEvents;
}

module.exports = { fetchCalDAVEvents };
