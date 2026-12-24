'use strict';

const cron = require('node-cron');
const db   = require('./db/index');
const { sendDailyNewsletter } = require('./services/newsletter');
const { resolveTimezone } = require('./services/timezone');

let currentTask = null;

function startScheduler() {
  reschedule();
}

/**
 * (Re-)read the schedule from config and (re-)register the cron task.
 * Call this after the user changes the send time or timezone in the setup UI.
 */
function reschedule() {
  if (currentTask) {
    currentTask.stop();
    currentTask = null;
  }

  const config   = db.getAllConfig();
  const hour     = parseInt(config.schedule_hour   ?? 7, 10);
  const minute   = parseInt(config.schedule_minute ?? 0, 10);
  const timezone = resolveTimezone(config.timezone);

  if (!config.setup_complete) {
    console.log('[scheduler] Setup not complete — scheduler not started');
    return;
  }

  const expression = `${minute} ${hour} * * *`;
  const timeStr    = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  console.log(`[scheduler] Scheduling daily send at ${timeStr} ${timezone} (cron: ${expression})`);

  currentTask = cron.schedule(expression, async () => {
    console.log('[scheduler] Triggered — sending daily newsletter...');
    try {
      const freshConfig = db.getAllConfig();
      await sendDailyNewsletter(freshConfig);
    } catch (err) {
      // sendDailyNewsletter already logs the error, alerts, and logs to send_log
      console.error('[scheduler] Send failed:', err.message);
    }
  }, { timezone });
}

module.exports = { startScheduler, reschedule };
