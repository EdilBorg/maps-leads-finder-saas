/**
 * Periodic recovery of abandoned running searches.
 * If unlock fails, the connection is destroyed (not returned to the pool).
 * Enable: ENABLE_ABANDONED_SEARCH_RECOVERY=1
 */

const {
  recoverAbandonedSearches,
  FREE_SEARCH_HOLD_MINUTES,
} = require('./freeSearchHold');
const leadQuotaService = require('./leadQuotaService');
const searchQuotaService = require('./searchQuotaService');

function defaultGetPool() {
  return require('../db/pool').getPool();
}

const ADVISORY_KEY = 87003145;
const INTERVAL_MS =
  parseInt(process.env.ABANDONED_SEARCH_RECOVERY_INTERVAL_MS || '300000', 10) || 300000;

let timer = null;
let startupTimeout = null;
let running = false;
let stopRequested = false;

function log(level, msg, extra) {
  const payload = extra ? ` ${JSON.stringify(extra)}` : '';
  const line = `[abandoned-recovery] ${msg}${payload}`;
  if (level === 'error') console.error(line);
  else console.log(line);
}

function safeRelease(client, destroy) {
  if (!client || typeof client.release !== 'function') return;
  try {
    if (destroy) client.release(true);
    else client.release();
  } catch (_) {
    try { client.release(true); } catch (_) {}
  }
}

async function runOnce(deps = {}) {
  const getPoolFn = deps.getPool || defaultGetPool;
  const recoverFn = deps.recoverAbandonedSearches || recoverAbandonedSearches;
  const startedAt = Date.now();
  log('info', 'start');
  const pool = getPoolFn();
  const client = await pool.connect();
  let lockHeld = false;
  let destroyClient = false;

  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [ADVISORY_KEY]);
    if (!rows[0] || !rows[0].ok) {
      log('info', 'skip', { reason: 'lock_held', ms: Date.now() - startedAt });
      return { skipped: true, reason: 'lock_held' };
    }
    lockHeld = true;
    const result = await recoverFn(client, { graceMinutes: FREE_SEARCH_HOLD_MINUTES + 5 });
    let leadQuotaRecovery = null;
    let searchQuotaRecovery = null;
    try {
      const recoverLead = deps.recoverOrphanedLeadHolds || leadQuotaService.recoverOrphanedLeadHolds;
      leadQuotaRecovery = await recoverLead({ limit: 100, client });
      log('info', 'lead_quota_orphans', {
        checked: leadQuotaRecovery.checked,
        released: leadQuotaRecovery.released,
        skipped: leadQuotaRecovery.skipped,
        failed: leadQuotaRecovery.failed,
      });
    } catch (lqErr) {
      log('error', 'lead_quota_orphan_failed', {
        message: lqErr && lqErr.message ? lqErr.message : String(lqErr),
      });
      leadQuotaRecovery = { failed: 1, error: lqErr && lqErr.message };
    }
    try {
      searchQuotaRecovery = await searchQuotaService.recoverOrphanedSearchQuotaHolds({ limit: 100 });
      log('info', 'search_quota_orphans', searchQuotaRecovery);
    } catch (sqErr) {
      log('error', 'search_quota_orphan_failed', {
        message: sqErr && sqErr.message ? sqErr.message : String(sqErr),
      });
      searchQuotaRecovery = { failed: 1, error: sqErr && sqErr.message };
    }
    log('info', 'done', {
      abandoned: result.abandoned,
      holdsReleased: result.holdsReleased,
      leadQuotaReleased: leadQuotaRecovery && leadQuotaRecovery.released,
      searchQuotaReleased: searchQuotaRecovery && searchQuotaRecovery.released,
      ms: Date.now() - startedAt,
    });
    return { skipped: false, ...result, leadQuotaRecovery, searchQuotaRecovery };
  } catch (err) {
    log('error', 'failed', {
      message: err && err.message ? err.message : String(err),
      ms: Date.now() - startedAt,
    });
    throw err;
  } finally {
    if (lockHeld) {
      try {
        const unlock = await client.query('SELECT pg_advisory_unlock($1) AS ok', [ADVISORY_KEY]);
        const ok = unlock.rows && unlock.rows[0] && unlock.rows[0].ok === true;
        if (!ok) {
          log('error', 'unlock_returned_false', { key: ADVISORY_KEY });
          destroyClient = true;
        }
      } catch (unlockErr) {
        log('error', 'unlock_failed', {
          message: unlockErr && unlockErr.message ? unlockErr.message : String(unlockErr),
        });
        destroyClient = true;
      }
    }
    safeRelease(client, destroyClient);
  }
}

async function tick() {
  if (stopRequested) return;
  if (running) {
    log('info', 'skip', { reason: 'already_running_in_process' });
    return;
  }
  running = true;
  try {
    await runOnce();
  } catch (_) {
  } finally {
    running = false;
  }
}

function startAbandonedSearchRecovery() {
  if (process.env.ENABLE_ABANDONED_SEARCH_RECOVERY !== '1') {
    return { started: false, reason: 'disabled' };
  }
  if (timer) return { started: true, reason: 'already_running' };

  stopRequested = false;
  timer = setInterval(() => { tick(); }, INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();

  startupTimeout = setTimeout(() => {
    startupTimeout = null;
    tick();
  }, 15000);
  if (typeof startupTimeout.unref === 'function') startupTimeout.unref();

  log('info', 'scheduler_started', { intervalMs: INTERVAL_MS });
  return { started: true, intervalMs: INTERVAL_MS };
}

function stopAbandonedSearchRecovery() {
  stopRequested = true;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (startupTimeout) {
    clearTimeout(startupTimeout);
    startupTimeout = null;
  }
  log('info', 'scheduler_stopped');
}

async function waitForIdle(timeoutMs = 8000) {
  const start = Date.now();
  while (running && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return !running;
}

function _setRunningForTests(value) {
  running = Boolean(value);
}

function isRunning() {
  return running;
}

module.exports = {
  runOnce,
  startAbandonedSearchRecovery,
  stopAbandonedSearchRecovery,
  waitForIdle,
  isRunning,
  _setRunningForTests,
  ADVISORY_KEY,
  INTERVAL_MS,
};
