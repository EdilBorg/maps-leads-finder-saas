'use strict';

/** Commercial quota in search units. Provider finances remain in providerUsageService. */
const { lockUserForUpdate } = require('./freeSearchHold');
const subscriptionService = require('./subscriptionService');
const providerUsageService = require('./providerUsageService');

const FREE_SEARCH_UNITS = 5;
const PRO_SEARCH_UNITS = 30;
const ALLOWED_SEARCH_LIMITS = Object.freeze([100, 200, 300, 400, 500]);
function getPool() { return require('../db/pool').getPool(); }

function calculateSearchUnits(requestedLimit) {
  const limit = Number(requestedLimit);
  if (!Number.isInteger(limit) || limit < 100 || limit > 500) {
    const err = new Error('Limite inválido. Usa um valor entre 100 e 500.');
    err.code = 'VALIDATION';
    throw err;
  }
  return limit <= 300 ? 1 : 2;
}

function validateSearchLimit(requestedLimit) {
  const limit = Number(requestedLimit);
  if (!Number.isInteger(limit) || !ALLOWED_SEARCH_LIMITS.includes(limit)) {
    const err = new Error('Limite inválido. Usa 100, 200, 300, 400 ou 500.');
    err.code = 'VALIDATION';
    throw err;
  }
  return limit;
}

async function getConsumption(client, { userId, quotaType, periodStart = null }) {
  const { rows } = await client.query(
    `SELECT
       COALESCE(SUM(units) FILTER (WHERE status = 'committed'), 0)::int AS used,
       COALESCE(SUM(units) FILTER (WHERE status IN ('held', 'pending_remote')), 0)::int AS reserved
     FROM search_quota_holds
     WHERE user_id = $1 AND quota_type = $2
       AND ($3::timestamptz IS NULL OR period_start = $3::timestamptz)`,
    [userId, quotaType, periodStart]
  );
  return {
    used: Number(rows[0] && rows[0].used) || 0,
    reserved: Number(rows[0] && rows[0].reserved) || 0,
  };
}

async function insertHold(client, {
  userId, searchId, requestedLimit, units, quotaType, period = null,
}) {
  const { rows } = await client.query(
    `INSERT INTO search_quota_holds (
       user_id, search_id, quota_type, period_start, period_end,
       requested_limit, units, status, idempotency_key, hold_expires_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'held',$8,NOW() + INTERVAL '20 minutes')
     RETURNING id, user_id, search_id, quota_type, period_start, period_end,
               requested_limit, units, status, hold_expires_at`,
    [
      userId, searchId, quotaType,
      period && period.periodStart || null,
      period && period.periodEnd || null,
      requestedLimit, units, `search-quota:${userId}:${searchId}`,
    ]
  );
  return rows[0];
}

async function reserveSearchQuota(client, { userId, searchId, requestedLimit }) {
  validateSearchLimit(requestedLimit);
  const units = calculateSearchUnits(requestedLimit);
  if (!userId || !searchId) {
    return { ok: false, reason: 'MISSING_IDS', message: 'Identificadores em falta para reserva de quota.' };
  }

  await lockUserForUpdate(client, userId);
  const prior = await client.query(
    `SELECT * FROM search_quota_holds WHERE search_id = $1 FOR UPDATE`, [searchId]
  );
  if (prior.rows[0]) {
    const row = prior.rows[0];
    if (String(row.user_id) !== String(userId)
      || Number(row.requested_limit) !== Number(requestedLimit)
      || Number(row.units) !== units) {
      const err = new Error('Reserva comercial idempotente incompatível com o pedido original.');
      err.code = 'SEARCH_QUOTA_IDEMPOTENCY_MISMATCH';
      throw err;
    }
    if (row.status === 'released') {
      return {
        ok: false, reason: 'SEARCH_QUOTA_ALREADY_RELEASED',
        message: 'A reserva desta pesquisa já foi libertada; inicia uma nova pesquisa.',
      };
    }
    return { ok: true, replayed: true, hold: row, quotaType: row.quota_type, units };
  }

  const sub = await subscriptionService.getActiveSubscriptionForUpdate(userId, client);
  const isPro = sub && String(sub.planName || '').trim().toLowerCase() === 'pro';
  if (isPro) {
    const period = subscriptionService.resolvePeriodWindow(sub, new Date());
    if (!period) return { ok: false, reason: 'SUBSCRIPTION_EXPIRED', message: 'A sua subscrição expirou.' };
    const planLimit = Number(sub.maxSearchesPerMonth) > 0 ? Number(sub.maxSearchesPerMonth) : PRO_SEARCH_UNITS;
    const usage = await getConsumption(client, { userId, quotaType: 'pro', periodStart: period.periodStart });
    if (planLimit - usage.used - usage.reserved < units) {
      return { ok: false, reason: 'QUOTA_EXHAUSTED', message: 'A quota de pesquisas deste ciclo foi esgotada.',
        quotaType: 'pro', units, planLimit, used: usage.used, reserved: usage.reserved,
        remaining: Math.max(0, planLimit - usage.used - usage.reserved), period };
    }
    const hold = await insertHold(client, { userId, searchId, requestedLimit, units, quotaType: 'pro', period });
    return { ok: true, quotaType: 'pro', mode: 'paid', units, limit: requestedLimit,
      planLimit, used: usage.used, reserved: usage.reserved,
      remaining: planLimit - usage.used - usage.reserved - units, period, subscription: sub, hold };
  }

  const { rows: userRows } = await client.query(
    `SELECT free_search_granted_at FROM users WHERE id = $1`, [userId]
  );
  if (userRows[0] && userRows[0].free_search_granted_at) {
    const usage = await getConsumption(client, { userId, quotaType: 'free' });
    if (FREE_SEARCH_UNITS - usage.used - usage.reserved >= units) {
      const hold = await insertHold(client, { userId, searchId, requestedLimit, units, quotaType: 'free' });
      return { ok: true, quotaType: 'free', mode: 'trial', units,
        limit: requestedLimit, planLimit: FREE_SEARCH_UNITS,
        used: usage.used, reserved: usage.reserved,
        remaining: FREE_SEARCH_UNITS - usage.used - usage.reserved - units, hold };
    }
  }

  if (!sub) {
    return {
      ok: false, reason: 'QUOTA_EXHAUSTED',
      message: 'As pesquisas gratuitas disponíveis foram utilizadas. É necessária uma subscrição Pro.',
    };
  }
  return { ok: false, reason: 'UNSUPPORTED_PLAN', message: 'Plano sem quota comercial de pesquisas configurada.' };
}

async function renewSearchQuotaHold(client, userId, holdId) {
  if (!holdId) return { renewed: false };
  const { rowCount, rows } = await client.query(
    `UPDATE search_quota_holds SET hold_expires_at = NOW() + INTERVAL '20 minutes', updated_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status = 'held'
     RETURNING hold_expires_at`, [holdId, userId]
  );
  return rowCount ? { renewed: true, holdUntil: rows[0].hold_expires_at } : { renewed: false };
}

async function commitSearchQuota(client, { userId, searchId }) {
  const { rows } = await client.query(
    `SELECT * FROM search_quota_holds WHERE search_id = $1 AND user_id = $2 FOR UPDATE`,
    [searchId, userId]
  );
  if (!rows[0]) return { ok: true, skipped: true };
  if (rows[0].status === 'committed') return { ok: true, replayed: true, units: rows[0].units };
  if (!['held', 'pending_remote'].includes(rows[0].status)) {
    const err = new Error('Reserva comercial não pode ser confirmada neste estado.');
    err.code = 'SEARCH_QUOTA_INVALID_STATE';
    throw err;
  }
  await client.query(
    `UPDATE search_quota_holds SET status = 'committed', hold_expires_at = NULL,
       committed_at = COALESCE(committed_at, NOW()), updated_at = NOW()
     WHERE id = $1`, [rows[0].id]
  );
  return { ok: true, units: rows[0].units };
}

async function releaseSearchQuota(client, { userId, searchId, reason = 'not_sent' }) {
  const { rows } = await client.query(
    `SELECT * FROM search_quota_holds WHERE search_id = $1 AND user_id = $2 FOR UPDATE`,
    [searchId, userId]
  );
  if (!rows[0]) return { ok: true, skipped: true };
  if (rows[0].status === 'released') return { ok: true, replayed: true };
  const reconciledNoSend = rows[0].status === 'pending_remote' && reason === 'reconciled_not_sent';
  if (rows[0].status !== 'held' && !reconciledNoSend) return { ok: true, skipped: true, status: rows[0].status };
  await client.query(
    `UPDATE search_quota_holds SET status = 'released', hold_expires_at = NULL,
       release_reason = $2, updated_at = NOW() WHERE id = $1`,
    [rows[0].id, String(reason).slice(0, 200)]
  );
  return { ok: true, released: rows[0].units };
}

async function markSearchQuotaPendingRemote(client, { userId, searchId }) {
  const { rows } = await client.query(
    `UPDATE search_quota_holds SET status = 'pending_remote', hold_expires_at = NULL,
       updated_at = NOW()
     WHERE search_id = $1 AND user_id = $2 AND status IN ('held', 'pending_remote')
     RETURNING id, units`, [searchId, userId]
  );
  return rows[0] ? { ok: true, pendingRemote: true, units: rows[0].units } : { ok: true, skipped: true };
}

function classifyProviderState(providers) {
  let sent = false;
  let uncertain = false;
  let observed = false;
  for (const provider of Array.isArray(providers) ? providers : []) {
    if (!provider || typeof provider !== 'object') continue;
    observed = true;
    const metrics = provider && provider.metrics || {};
    if (provider.pendingRemote === true || metrics.pendingRemote === true || provider.status === 'running') return 'pending_remote';
    if (provider.requestSent === true || metrics.requestSent === true || Number(metrics.apiCalls) > 0) {
      sent = true;
      continue;
    }
    const explicitlySkipped = typeof provider.status === 'string'
      && (provider.status.startsWith('skipped_') || provider.status === 'not_configured');
    const provedNotSent = (provider.requestSent === false || metrics.requestSent === false)
      && Number(metrics.apiCalls || 0) === 0
      && provider.pendingRemote !== true && metrics.pendingRemote !== true;
    if (explicitlySkipped || provedNotSent) continue;
    uncertain = true;
  }
  if (sent) return 'sent';
  if (uncertain || !observed) return 'unknown';
  return 'not_sent';
}

async function settleSearchQuota(client, { userId, searchId, providers = [], reason = 'search_finished' }) {
  const state = classifyProviderState(providers);
  if (state === 'pending_remote') return markSearchQuotaPendingRemote(client, { userId, searchId });
  if (state === 'sent') return commitSearchQuota(client, { userId, searchId });
  if (state === 'unknown') return markSearchQuotaPendingRemote(client, { userId, searchId });

  const { rows } = await client.query(
    `SELECT 1 FROM pending_remote_executions
     WHERE user_id = $1 AND search_id = $2
       AND status IN ('pending', 'reconciling', 'intervention') LIMIT 1`, [userId, searchId]
  );
  if (rows.length) return markSearchQuotaPendingRemote(client, { userId, searchId });
  const { rows: holdRows } = await client.query(
    `SELECT status FROM search_quota_holds WHERE user_id = $1 AND search_id = $2 FOR UPDATE`,
    [userId, searchId]
  );
  if (holdRows[0] && holdRows[0].status === 'pending_remote') {
    return resolvePendingRemoteQuota(client, { userId, searchId, sent: false });
  }
  return releaseSearchQuota(client, { userId, searchId, reason });
}

async function deferCancelledSearchQuota(client, { userId, searchId, providers = [] }) {
  const state = classifyProviderState(providers);
  if (state === 'pending_remote') return markSearchQuotaPendingRemote(client, { userId, searchId });
  if (state === 'sent') return commitSearchQuota(client, { userId, searchId });
  if (state === 'unknown') return markSearchQuotaPendingRemote(client, { userId, searchId });
  const { rows: remoteRows } = await client.query(
    `SELECT 1 FROM pending_remote_executions WHERE user_id = $1 AND search_id = $2
     AND status IN ('pending', 'reconciling', 'intervention') LIMIT 1`, [userId, searchId]
  );
  if (remoteRows.length) return markSearchQuotaPendingRemote(client, { userId, searchId });
  const { rows } = await client.query(
    `SELECT status FROM search_quota_holds WHERE user_id = $1 AND search_id = $2 FOR UPDATE`,
    [userId, searchId]
  );
  if (rows[0] && rows[0].status === 'pending_remote') return { ok: true, pendingRemote: true, deferred: true };
  return releaseSearchQuota(client, { userId, searchId, reason: 'cancelled_before_send' });
}

async function resolvePendingRemoteQuota(client, { userId, searchId, sent }) {
  return sent
    ? commitSearchQuota(client, { userId, searchId })
    : releaseSearchQuota(client, { userId, searchId, reason: 'reconciled_not_sent' });
}

async function persistOpenRecoveryIntervention(client, candidate) {
  const { rows } = await client.query(
    `INSERT INTO search_quota_recovery_interventions
       (hold_id,user_id,search_id,status,reason)
     VALUES ($1,$2,$3,'open','orphaned_free_quota_outcome_unknown')
     ON CONFLICT (hold_id) DO NOTHING
     RETURNING id`,
    [candidate.hold_id, candidate.user_id, candidate.search_id]
  );
  if (rows[0]) return { id: rows[0].id, created: true };
  const { rows: existing } = await client.query(
    `SELECT id,status FROM search_quota_recovery_interventions WHERE hold_id=$1 FOR UPDATE`,
    [candidate.hold_id]
  );
  if (!existing[0] || existing[0].status !== 'open') {
    const err = new Error('Open Free quota recovery intervention could not be preserved.');
    err.code = 'SEARCH_QUOTA_INTERVENTION_PERSIST_FAILED';
    throw err;
  }
  return { id: existing[0].id, created: false };
}

async function recoverOrphanedSearchQuotaHolds({ limit = 100 } = {}) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT h.id AS hold_id, h.user_id, h.search_id,
            h.user_id AS "userId", h.search_id AS "searchId", h.quota_type
     FROM search_quota_holds h
     WHERE (h.status = 'held' AND h.hold_expires_at <= NOW())
        OR (h.status = 'pending_remote' AND h.updated_at <= NOW() - INTERVAL '2 minutes'
            AND NOT EXISTS (
              SELECT 1 FROM pending_remote_executions r
              WHERE r.user_id=h.user_id AND r.search_id=h.search_id
                AND r.status IN ('pending','reconciling','intervention')
            ))
     ORDER BY COALESCE(h.hold_expires_at, h.updated_at) ASC LIMIT $1`, [limit]
  );
  const result = { checked: rows.length, committed: 0, released: 0, held: 0, interventions: 0, failed: 0 };
  for (const candidate of rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await lockUserForUpdate(client, candidate.user_id);
      await client.query(`SELECT id FROM searches WHERE id = $1 AND user_id = $2 FOR UPDATE`, [candidate.search_id, candidate.user_id]);
      const { rows: searches } = await client.query(
        `SELECT status, providers_used, filters FROM searches WHERE id = $1 AND user_id = $2`,
        [candidate.search_id, candidate.user_id]
      );
      const searchMissing = searches.length === 0;
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1::text), hashtext($2::text))',
        [String(candidate.search_id), 'tomtom']);
      const { rows: activeRemote } = await client.query(
        `SELECT 1 FROM pending_remote_executions WHERE search_id = $1 AND user_id = $2
         AND status IN ('pending', 'reconciling', 'intervention') LIMIT 1`,
        [candidate.search_id, candidate.user_id]
      );
      let providers = searches[0] && searches[0].providers_used;
      if (typeof providers === 'string') {
        try { providers = JSON.parse(providers); } catch (_) { providers = []; }
      }
      if (!Array.isArray(providers)) providers = [];
      let filters = searches[0] && searches[0].filters;
      if (typeof filters === 'string') {
        try { filters = JSON.parse(filters); } catch (_) { filters = {}; }
      }
      if (!filters || typeof filters !== 'object') filters = {};
      // A retention deletion removes the evidence row, not the uncertain
      // remote operation represented by the commercial hold. Treat that
      // absence as unknown so recovery protects the units and audits a
      // resolvable intervention instead of inferring a pre-send failure.
      const state = searchMissing ? 'unknown' : classifyProviderState(providers);
      let transition;
      if (activeRemote.length) {
        transition = await markSearchQuotaPendingRemote(client, candidate);
        result.held += transition.pendingRemote ? 1 : 0;
      } else if (state === 'pending_remote' || state === 'unknown') {
        const tomtom = providers.find((provider) => provider && provider.code === 'tomtom'
          && (provider.status === 'running' || provider.pendingRemote === true
            || (provider.metrics && provider.metrics.pendingRemote === true)));
        if (tomtom) {
          const savedReservation = (Array.isArray(filters.reservations) ? filters.reservations : [])
            .find((item) => item && item.code === 'tomtom' && item.reserve);
          const financial = savedReservation && savedReservation.reserve || {};
          const globalSnapshot = financial.global || filters.globalTomTom || null;
          const financialProof = await providerUsageService.getSearchReservationProof(client, {
            userId: candidate.user_id,
            searchId: candidate.search_id,
            providerCode: 'tomtom',
            required: candidate.quota_type === 'pro' || !!savedReservation,
            expected: savedReservation ? financial : null,
          });
          const globalRequired = globalSnapshot && globalSnapshot.unlimited === true
            ? false
            : !!(globalSnapshot || (Array.isArray(filters.allowedProviders)
              && filters.allowedProviders.includes('tomtom')) || tomtom);
          const globalProof = await providerUsageService.getGlobalTomTomReservationProof(client, {
            userId: candidate.user_id,
            searchId: candidate.search_id,
            required: globalRequired,
            expected: globalSnapshot,
          });
          const financeVerified = financialProof.status === 'verified';
          const globalVerified = ['verified', 'not_applicable'].includes(globalProof.status);
          const global = globalProof.status === 'verified'
            ? globalProof.reservation
            : (globalProof.status === 'not_applicable' ? { unlimited: true, reservedCalls: 0 } : null);
          const reservation = {
            ...(financeVerified ? financialProof.reservation : {}),
            periodStart: financeVerified ? financialProof.reservation.periodStart : null,
            reservedResults: financeVerified ? financialProof.reservation.reservedResults
              : (financialProof.status === 'not_applicable' ? 0 : null),
            reservedCostMicroUsd: financeVerified ? financialProof.reservation.reservedCostMicroUsd
              : (financialProof.status === 'not_applicable' ? 0 : null),
            reservedApiCalls: financeVerified ? financialProof.reservation.reservedApiCalls
              : (financialProof.status === 'not_applicable' ? 0 : null),
            global,
          };
          const quotaService = require('./quotaService');
          await quotaService.markPendingRemote(candidate.user_id, candidate.search_id, 'tomtom', reservation, {
            unknownRemote: true,
            allowMissingId: true,
            requestSent: !!(tomtom.requestSent || (tomtom.metrics && tomtom.metrics.requestSent)),
            pendingRemote: true,
            financialIdentity: financeVerified ? 'verified'
              : (financialProof.status === 'not_applicable' ? 'not_applicable' : 'unverified'),
            financialIdentityReason: financialProof.reason || null,
            globalIdentity: globalVerified ? globalProof.status : 'unverified',
            globalIdentityReason: globalProof.reason || null,
            reason: 'orphaned_tomtom_outcome_unknown',
          }, { client });
        }
        const dataForSeo = providers.find((provider) => provider && provider.code === 'dataforseo');
        if (dataForSeo && (dataForSeo.pendingRemote === true || dataForSeo.requestSent === true
          || dataForSeo.status === 'running' || state === 'unknown')) {
          const savedReservation = (Array.isArray(filters.reservations) ? filters.reservations : [])
            .find((item) => item && item.code === 'dataforseo' && item.reserve);
          if (savedReservation && savedReservation.reserve && savedReservation.reserve.periodStart) {
            const financial = savedReservation.reserve;
            const proof = await providerUsageService.getSearchReservationProof(client, {
              userId: candidate.user_id,
              searchId: candidate.search_id,
              providerCode: 'dataforseo',
              required: true,
              expected: financial,
            });
            const quotaService = require('./quotaService');
            const externalRunId = dataForSeo.externalRunId || dataForSeo.runId || dataForSeo.snapshotId
              || (dataForSeo.metrics && (dataForSeo.metrics.externalRunId || dataForSeo.metrics.runId
                || dataForSeo.metrics.snapshotId)) || null;
            await quotaService.markPendingRemote(candidate.user_id, candidate.search_id, 'dataforseo', {
              ...(proof.status === 'verified' ? proof.reservation : financial),
            }, {
              ...(externalRunId ? { externalRunId, runId: dataForSeo.runId, snapshotId: dataForSeo.snapshotId } : {
                unknownRemote: true, allowMissingId: true,
              }),
              requestSent: dataForSeo.requestSent === true
                || !!(dataForSeo.metrics && dataForSeo.metrics.requestSent === true),
              pendingRemote: true,
              apiCalls: dataForSeo.metrics && dataForSeo.metrics.apiCalls,
              financialIdentity: proof.status === 'verified' ? 'verified' : 'unverified',
              financialIdentityReason: proof.reason || null,
              reason: externalRunId ? 'orphaned_dataforseo_task' : 'orphaned_dataforseo_outcome_unknown',
            }, { client });
          }
        }
        transition = await markSearchQuotaPendingRemote(client, candidate);
        result.held += transition.pendingRemote ? 1 : 0;
        if (candidate.quota_type === 'free' && transition.pendingRemote) {
          const { rows: remainingRemote } = await client.query(
            `SELECT 1 FROM pending_remote_executions WHERE user_id=$1 AND search_id=$2
             AND status IN ('pending','reconciling','intervention') LIMIT 1`,
            [candidate.user_id, candidate.search_id]
          );
          if (!remainingRemote.length) {
            const intervention = await persistOpenRecoveryIntervention(client, candidate);
            if (intervention.created) result.interventions += 1;
          }
        }
      } else if (state === 'sent') {
        transition = await commitSearchQuota(client, candidate);
        result.committed += transition.units ? 1 : 0;
      } else if (state === 'unknown') {
        transition = await markSearchQuotaPendingRemote(client, candidate);
        result.held += transition.pendingRemote ? 1 : 0;
      } else {
        transition = await releaseSearchQuota(client, { ...candidate, reason: 'abandoned_before_send' });
        result.released += transition.released ? 1 : 0;
      }
      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      result.failed += 1;
    } finally {
      client.release();
    }
  }
  return result;
}

async function getQuotaUsage(userId, quotaType, periodStart = null) {
  return getConsumption(getPool(), { userId, quotaType, periodStart });
}

module.exports = {
  FREE_SEARCH_UNITS, PRO_SEARCH_UNITS, ALLOWED_SEARCH_LIMITS,
  calculateSearchUnits, validateSearchLimit, reserveSearchQuota, renewSearchQuotaHold,
  commitSearchQuota, releaseSearchQuota, markSearchQuotaPendingRemote,
  settleSearchQuota, deferCancelledSearchQuota, resolvePendingRemoteQuota, recoverOrphanedSearchQuotaHolds,
  getQuotaUsage, getConsumption, classifyProviderState,
};
