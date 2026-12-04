/**
 * Authorisation gate: commercial search units are selected by searchQuotaService.
 * Global TomTom quota is always enforced, including trial.
 *
 * pendingRemote: when a remote provider may still bill after local cancel/fail,
 * reservations are NOT released. A pending_remote_executions row is created for
 * later reconciliation. Never commit(actual=0) while pendingRemote — that would
 * free the financial reserve incorrectly.
 */
const planService = require('./planService');
const subscriptionService = require('./subscriptionService');
const leadQuotaService = require('./leadQuotaService');
const searchQuotaService = require('./searchQuotaService');
const providerUsageService = require('./providerUsageService');
const { lockUserForUpdate } = require('./freeSearchHold');
const { PROVIDER_MAX } = require('./searchEngine');
const DATAFORSEO_DEPTH = require('./providers/dataForSeoProvider').DATAFORSEO_DEPTH;

const TRIAL_MAX_LEADS = 5;
const DEFAULT_PAID_LIMITS = Object.freeze({
  dataforseo: { maxResults: null, maxCostMicroUsd: null, maxApiCalls: null },
  tomtom: { maxResults: null, maxCostMicroUsd: null, maxApiCalls: null },
  // historical
  apify: { maxResults: 1000, maxCostMicroUsd: null },
  brightdata: { maxResults: 1500, maxCostMicroUsd: null },
});

function getPool() {
  return require('../db/pool').getPool();
}

/**
 * Reserve global TomTom calls when the provider list includes tomtom or when
 * Bright Data may perform geocoding (1 call). Used by both trial and paid paths.
 */
async function reserveTrialGlobalTomTom(userId, searchId, providerCodes, client) {
  // Discover only: at most 1 call per search. Geocoding does not consume Discover quota.
  const needsTomTom = providerCodes.includes('tomtom');
  let estCalls = needsTomTom ? 1 : 0;
  if (estCalls === 0) return null;

  const globalReserve = await providerUsageService.reserveGlobalTomTomCalls(estCalls, {
    searchId,
    userId,
    idempotencyKey: `greserve-trial:${userId}:${searchId || 'none'}:tomtom`,
    client,
  });
  if (!globalReserve.ok) {
    return { denied: true, reason: 'GLOBAL_TOMTOM_LIMIT', remaining: globalReserve.remaining };
  }
  if (globalReserve.unlimited) return { unlimited: true };
  return globalReserve;
}

/**
 * @param {object} client - pg client inside open transaction
 */
async function authorizeAndReserve(client, {
  userId,
  searchId = null,
  requestedLimit = 100,
  providerCodes = ['dataforseo', 'tomtom'],
}) {
  const commercial = await searchQuotaService.reserveSearchQuota(client, { userId, searchId, requestedLimit });
  if (!commercial.ok) {
    return {
      mode: 'denied', reason: commercial.reason || 'QUOTA_EXHAUSTED',
      message: commercial.message || 'Quota de pesquisas esgotada.',
      holdToken: null, providers: [], commercial,
    };
  }
  const commercialMode = commercial.quotaType === 'free' ? 'trial' : 'paid';
  if (commercialMode === 'trial') {
    const global = await reserveTrialGlobalTomTom(userId, searchId, providerCodes, client);
    if (global && global.denied) {
      await searchQuotaService.releaseSearchQuota(client, { userId, searchId, reason: 'provider_quota_denied' });
      return {
        mode: 'denied',
        reason: 'GLOBAL_TOMTOM_LIMIT',
        message: 'Quota global TomTom esgotada. Tente mais tarde.',
        holdToken: null,
        providers: [],
      };
    }
    return {
      mode: commercialMode,
      quotaType: commercial.quotaType,
      quotaUnits: commercial.units,
      quotaHoldId: commercial.hold.id,
      limit: requestedLimit,
      providers: providerCodes.map((code) => ({
        code,
        allowed: true,
        reason: null,
        reserve: null,
      })),
      globalTomTom: global && !global.unlimited ? global : null,
    };
  }

  if (!searchId) {
    return {
      mode: 'denied',
      reason: 'MISSING_SEARCH_ID',
      message: 'Identificador de pesquisa em falta para reserva de quotas.',
      holdToken: null,
      providers: [],
    };
  }

  const sub = await subscriptionService.getActiveSubscription(userId, client);
  if (!sub) {
    return {
      mode: 'denied',
      reason: 'NO_QUOTA',
      message: 'Quota gratuita indisponível. É necessária uma subscrição activa.',
      holdToken: null,
      providers: [],
    };
  }

  const window = subscriptionService.resolvePeriodWindow(sub, new Date());
  if (!window) {
    return {
      mode: 'denied',
      reason: 'SUBSCRIPTION_EXPIRED',
      message: 'A sua subscrição expirou.',
      holdToken: null,
      providers: [],
    };
  }

  const planLimits = await planService.listProviderLimits(sub.planId, client);
  const limitByCode = {};
  for (const pl of planLimits) limitByCode[pl.providerCode] = pl;

  const allowed = [];
  const skipped = [];

  for (const code of providerCodes) {
    const pl = limitByCode[code] || {};
    const defaults = DEFAULT_PAID_LIMITS[code] || {};
    const maxResults = pl.maxResultsPerPeriod != null ? pl.maxResultsPerPeriod
      : (defaults.maxResults != null ? defaults.maxResults : null);
    const maxCost = pl.maxCostMicroUsdPerPeriod != null ? pl.maxCostMicroUsdPerPeriod
      : (defaults.maxCostMicroUsd != null ? defaults.maxCostMicroUsd : null);
    const maxApiCalls = pl.maxApiCallsPerPeriod != null ? pl.maxApiCallsPerPeriod
      : (defaults.maxApiCalls != null ? defaults.maxApiCalls : null);

    const wantResults = Math.min(
      PROVIDER_MAX[code] || 200,
      code === 'dataforseo' ? DATAFORSEO_DEPTH : (requestedLimit || 200),
      maxResults != null ? maxResults : (PROVIDER_MAX[code] || 200)
    );

    let globalReserve = null;
    let geoBlocked = false;

    if (code === 'tomtom') {
      const estCalls = 1;
      globalReserve = await providerUsageService.reserveGlobalTomTomCalls(estCalls, {
        searchId,
        userId,
        idempotencyKey: `greserve:${userId}:${searchId}:tomtom`,
        client,
      });
      if (!globalReserve.ok) {
        skipped.push({ code, allowed: false, reason: 'GLOBAL_TOMTOM_LIMIT', reserve: null });
        continue;
      }
    }

    // Bright Data is not an active search provider. Do not reserve Discover quota for geocoding.
    // Historical BD path: geoBlocked stays false; geocode must not touch Discover ledger.

    const reserveResult = await providerUsageService.reserve({
      userId,
      providerCode: code,
      periodStart: window.periodStart,
      periodEnd: window.periodEnd,
      results: wantResults,
      apiCalls: code === 'tomtom' ? 1 : 1,
      includeFixedCost: code === 'apify',
      searchId,
      idempotencyKey: `reserve:${userId}:${searchId}:${code}`,
      limits: { maxResults, maxCostMicroUsd: maxCost, maxApiCalls },
      client,
    });

    if (!reserveResult.ok) {
      if (globalReserve && globalReserve.ok && !globalReserve.unlimited && globalReserve.periodStart) {
        await providerUsageService.releaseGlobalTomTomCalls(
          globalReserve.periodStart, globalReserve.reservedCalls, {
            idempotencyKey: `grelease:${userId}:${searchId}:tomtom`,
            searchId, userId,
            client,
          }
        );
      }
      if (globalReserve && globalReserve.geo && !globalReserve.geo.unlimited) {
        await providerUsageService.releaseGlobalTomTomCalls(
          globalReserve.geo.periodStart, globalReserve.geo.reservedCalls, {
            idempotencyKey: `grelease-geo:${userId}:${searchId}:bd`,
            searchId, userId,
            client,
          }
        );
      }
      skipped.push({ code, allowed: false, reason: reserveResult.reason, reserve: null });
      continue;
    }

    allowed.push({
      code,
      allowed: true,
      reason: null,
      geoBlocked: !!geoBlocked,
      reserve: {
        ...reserveResult,
        periodStart: window.periodStart,
        periodEnd: window.periodEnd,
        // Preserve the explicit unlimited marker as a durable distinction from
        // an expected finite reservation whose event/period may be missing.
        global: globalReserve || null,
        unitCostMicroUsd: reserveResult.unitCostMicroUsd,
        fixedExecutionCostMicroUsd: reserveResult.fixedExecutionCostMicroUsd,
        includeFixedCost: reserveResult.includeFixedCost,
        geoBlocked: !!geoBlocked,
      },
    });
  }

  if (allowed.length === 0) {
    await searchQuotaService.releaseSearchQuota(client, { userId, searchId, reason: 'providers_exhausted' });
    return {
      mode: 'denied',
      reason: 'PROVIDERS_EXHAUSTED',
      message: 'Todos os providers disponíveis esgotaram a quota deste ciclo.',
      holdToken: null,
      subscription: sub,
      period: window,
      providers: skipped,
    };
  }

  const planCap = sub.maxResultsPerSearch != null && sub.maxResultsPerSearch > 0
    ? sub.maxResultsPerSearch : requestedLimit;
  const limit = Math.min(requestedLimit, planCap);

  return {
    mode: 'paid',
    quotaType: commercial.quotaType,
    quotaUnits: commercial.units,
    quotaHoldId: commercial.hold.id,
    subscription: sub,
    period: window,
    limit,
    providers: [...allowed, ...skipped],
  };
}

async function commitProviderMetrics(userId, searchId, providerCode, reservation, metrics) {
  if (!reservation) return null;
  const actualResults = metrics && metrics.rawCount != null ? Number(metrics.rawCount) : 0;
  let actualApiCalls = metrics && metrics.apiCalls != null ? Number(metrics.apiCalls) : 0;
  if (!Number.isFinite(actualApiCalls)) actualApiCalls = 0;
  if (providerCode === 'tomtom' && actualApiCalls === 0 && metrics && metrics.requestSent) {
    actualApiCalls = 1;
  }
  const geocodeCalls = metrics && metrics.geocodeCalls != null ? Number(metrics.geocodeCalls) : 0;
  const pendingRemote = !!(metrics && metrics.pendingRemote);

  // Never commit actual=0 with pendingRemote via this path when we want to keep the reserve.
  // pendingRemote handling belongs in markPendingRemote / reconciler.
  if (pendingRemote) {
    const pendingMetrics = providerCode === 'tomtom'
      ? { ...metrics, unknownRemote: true, allowMissingId: true, reason: 'tomtom_discover_outcome_uncertain' }
      : metrics;
    await markPendingRemote(userId, searchId, providerCode, reservation, pendingMetrics);
    return { ok: true, pendingRemote: true };
  }

  // Keep integer micro-USD exact through to providerUsageService.
  const actualCostMicroUsd = metrics && metrics.costMicroUsd != null ? String(metrics.costMicroUsd) : null;

  const commitArgs = {
    userId,
    providerCode,
    periodStart: reservation.periodStart,
    reservedResults: reservation.reservedResults || 0,
    reservedCostMicroUsd: reservation.reservedCostMicroUsd || 0,
    reservedApiCalls: reservation.reservedApiCalls || 0,
    actualResults: Number.isFinite(actualResults) ? actualResults : 0,
    actualApiCalls: Number.isFinite(actualApiCalls) ? actualApiCalls : 0,
    includeFixedCost: reservation.includeFixedCost != null
      ? reservation.includeFixedCost
      : (providerCode === 'apify'),
    actualCostMicroUsd,
    searchId,
    idempotencyKey: `commit:${userId}:${searchId}:${providerCode}`,
    pendingRemote: false,
    unitCostMicroUsd: reservation.unitCostMicroUsd,
    fixedExecutionCostMicroUsd: reservation.fixedExecutionCostMicroUsd,
  };

  const hasGlobalTomTomReserve = reservation.global && reservation.global.periodStart && !reservation.global.geo;
  let result;
  if (providerCode === 'tomtom' && hasGlobalTomTomReserve) {
    // Discover quota only — never include geocodeCalls
    let calls = Number.isFinite(actualApiCalls) ? actualApiCalls : 0;
    // Conservative: if Discover request was sent, count at least 1
    if (calls === 0 && metrics && metrics.requestSent) calls = 1;
    calls = Math.min(1, Math.max(0, calls));

    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await providerUsageService.commitGlobalTomTomCalls(
        reservation.global.periodStart,
        reservation.global.reservedCalls || 0,
        calls,
        { idempotencyKey: `gcommit:${userId}:${searchId}:tomtom`, searchId, userId, client }
      );
      result = await providerUsageService.commit({ ...commitArgs, client });
      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw err;
    } finally {
      client.release();
    }
  } else {
    result = await providerUsageService.commit(commitArgs);
  }

  // Geocoding is tracked only via metrics.geocodeCalls for audit — never on Discover ledger.

  // Normal path already committed usage. Mark any pending_remote_executions row resolved
  // WITHOUT a second commit (reconciler uses a different idempotency key).
  if (providerCode === 'dataforseo' || providerCode === 'apify'
    || providerCode === 'brightdata' || providerCode === 'tomtom') {
    try {
      await resolvePendingRemoteAfterCommit(userId, searchId, providerCode, {
        results: Number.isFinite(actualResults) ? actualResults : 0,
        apiCalls: Number.isFinite(actualApiCalls) ? actualApiCalls : 0,
      });
    } catch (e) {
      // Non-fatal for the search: usage is already committed; pending row can be cleaned by reconciler skip
      console.error('[resolve-pending-after-commit]', searchId, providerCode, e && e.message);
    }
  }

  return result;
}

/**
 * After a successful normal-path commit, close the pending_remote_executions row
 * without re-committing usage (prevents double billing with reconciler).
 */
/**
 * Normal search path (no reconciler lease): close pending rows after usage was
 * already committed with key commit:user:search:provider.
 *
 * Only updates status = 'pending'. Rows in 'reconciling' stay with the lease
 * owner; resolveSuccess uses the same idempotency key (no double-bill).
 */
async function resolvePendingRemoteAfterCommit(userId, searchId, providerCode, actual = {}) {
  if (!searchId || !providerCode) return { ok: false, reason: 'missing_ids' };
  const pool = getPool();
  const { rows } = await pool.query(
    `UPDATE pending_remote_executions SET
       status = 'resolved',
       actual_results = COALESCE($4, actual_results),
       actual_api_calls = COALESCE($5, actual_api_calls),
       resolved_at = clock_timestamp(),
       lease_owner = NULL,
       lease_expires_at = NULL,
       updated_at = clock_timestamp(),
       last_error = NULL
     WHERE user_id = $1 AND search_id = $2 AND provider_code = $3
       AND (status = 'pending' OR (provider_code = 'tomtom' AND status = 'intervention'))
       AND (
         provider_code <> 'tomtom'
         OR (
           metadata->>'financial_identity' IS DISTINCT FROM 'unverified'
           AND metadata->>'global_identity' IS DISTINCT FROM 'unverified'
           AND CASE
             WHEN metadata->>'financial_identity' = 'not_applicable' THEN
               period_start IS NULL AND reserved_results = 0
               AND reserved_cost_micro_usd = 0 AND reserved_api_calls = 0
             ELSE
               period_start IS NOT NULL AND reserved_results IS NOT NULL
               AND reserved_cost_micro_usd IS NOT NULL AND reserved_api_calls IS NOT NULL
           END
         )
       )
       AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
     RETURNING id`,
    [
      userId,
      searchId,
      providerCode,
      actual.results != null ? Number(actual.results) : null,
      actual.apiCalls != null ? Number(actual.apiCalls) : null,
    ]
  );
  return { ok: true, resolved: rows.length, ids: rows.map((r) => r.id) };
}

/**
 * Persist a pending remote execution and KEEP the usage reservation held.
 * Does not call commit/release on provider_usage.
 */
async function markPendingRemote(userId, searchId, providerCode, reservation, metrics = {}, options = {}) {
  const financialIdentity = metrics.financialIdentity
    || (reservation && reservation.periodStart ? 'recorded' : 'unverified');
  const canOmitPeriod = providerCode === 'tomtom'
    && ['unverified', 'not_applicable'].includes(financialIdentity);
  if (!reservation || (!reservation.periodStart && !canOmitPeriod)) {
    const err = new Error('markPendingRemote requires reservation.periodStart');
    err.code = 'PENDING_REMOTE_INVALID';
    throw err;
  }
  // Partial unique index and all recovery paths require a real search_id.
  if (searchId == null || searchId === '' || (typeof searchId === 'string' && !searchId.trim())) {
    const err = new Error('markPendingRemote requires a valid searchId');
    err.code = 'PENDING_REMOTE_INVALID_SEARCH_ID';
    throw err;
  }
  if (providerCode !== 'apify' && providerCode !== 'brightdata'
    && providerCode !== 'dataforseo' && providerCode !== 'tomtom') return null;

  const externalRunId = metrics.externalRunId || metrics.runId || metrics.snapshotId || null;
  const unknownRemote = !externalRunId && (
    metrics.unknownRemote === true || metrics.allowMissingId === true
  );

  if (!externalRunId && !unknownRemote) {
    const err = new Error('markPendingRemote requires externalRunId/runId/snapshotId');
    err.code = 'PENDING_REMOTE_MISSING_ID';
    throw err;
  }

  const meta = {
    source: 'markPendingRemote',
    global: reservation.global || null,
    unknownRemote: !!unknownRemote,
    requestSent: metrics.requestSent === true,
    financial_identity: financialIdentity,
    financial_identity_reason: metrics.financialIdentityReason || null,
    global_identity: metrics.globalIdentity || (reservation.global && reservation.global.periodStart
      ? 'recorded' : (reservation.global && reservation.global.unlimited ? 'not_applicable' : 'unverified')),
    global_identity_reason: metrics.globalIdentityReason || null,
    reason: metrics.reason || (unknownRemote ? 'remote_id_missing' : null),
    metrics: {
      rawCount: metrics.rawCount,
      apiCalls: metrics.apiCalls,
      geocodeCalls: metrics.geocodeCalls,
      requestSent: metrics.requestSent,
      pendingRemote: metrics.pendingRemote,
    },
  };
  const unverifiedFinancialIdentity = financialIdentity === 'unverified';
  const persistedPeriodStart = canOmitPeriod ? null : reservation.periodStart;

  const incomingStatus = unverifiedFinancialIdentity
    || (unknownRemote && metrics.deferredIntervention !== true) ? 'intervention' : 'pending';
  const incomingRunId = externalRunId ? String(externalRunId) : null;

  const externalClient = options.client || null;
  const ownClient = !externalClient;
  const client = externalClient || (await getPool().connect());

  try {
    if (ownClient) {
      await client.query('BEGIN');
      // Same lock key as releaseAllReservations — serializes writers for (search, provider).
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1::text), hashtext($2::text))`,
        [String(searchId), String(providerCode)]
      );
    }

    const { rows } = await client.query(
      `INSERT INTO pending_remote_executions (
         user_id, search_id, provider_code, status, external_run_id,
         period_start, reserved_results, reserved_cost_micro_usd, reserved_api_calls,
         unit_cost_micro_usd, fixed_execution_cost_micro_usd, include_fixed_cost,
         pricing_version, metadata, next_attempt_at, last_error
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,
         clock_timestamp(),
         CASE WHEN $4 = 'intervention'
           THEN 'remote_id_missing: reservation held for intervention'
           ELSE NULL
         END
       )
       ON CONFLICT (search_id, provider_code)
         WHERE search_id IS NOT NULL
           AND status IN ('pending', 'reconciling', 'intervention')
       DO UPDATE SET
         external_run_id = CASE
           WHEN pending_remote_executions.external_run_id IS NULL
             THEN EXCLUDED.external_run_id
           ELSE pending_remote_executions.external_run_id
         END,
         status = CASE
           WHEN pending_remote_executions.provider_code = 'tomtom' THEN
             CASE
               WHEN pending_remote_executions.metadata->>'financial_identity' = 'unverified'
                 OR EXCLUDED.metadata->>'financial_identity' = 'unverified'
                 OR pending_remote_executions.status = 'intervention'
                 OR EXCLUDED.status = 'intervention'
                 THEN 'intervention'
               ELSE pending_remote_executions.status
             END
           WHEN pending_remote_executions.status = 'intervention'
             AND EXCLUDED.external_run_id IS NOT NULL
             THEN 'pending'
           ELSE pending_remote_executions.status
         END,
         next_attempt_at = CASE
           WHEN pending_remote_executions.provider_code = 'tomtom'
             AND (pending_remote_executions.status = 'intervention' OR EXCLUDED.status = 'intervention')
             THEN pending_remote_executions.next_attempt_at
           WHEN EXCLUDED.status = 'intervention'
             AND pending_remote_executions.external_run_id IS NULL
             THEN clock_timestamp()
           WHEN pending_remote_executions.status = 'intervention'
             AND EXCLUDED.external_run_id IS NOT NULL
             THEN clock_timestamp()
           ELSE pending_remote_executions.next_attempt_at
         END,
         last_error = CASE
           WHEN pending_remote_executions.provider_code = 'tomtom'
             AND pending_remote_executions.status = 'intervention'
             THEN pending_remote_executions.last_error
           WHEN pending_remote_executions.provider_code = 'tomtom'
             AND EXCLUDED.status = 'intervention'
             THEN 'tomtom_outcome_uncertain: manual evidence required'
           WHEN EXCLUDED.status = 'intervention'
             AND pending_remote_executions.external_run_id IS NULL
             THEN 'tomtom_outcome_uncertain: manual evidence required'
           WHEN pending_remote_executions.status = 'intervention'
             AND EXCLUDED.external_run_id IS NOT NULL
             THEN NULL
           ELSE pending_remote_executions.last_error
         END,
         updated_at = clock_timestamp()
       WHERE pending_remote_executions.user_id = EXCLUDED.user_id
         AND pending_remote_executions.period_start IS NOT DISTINCT FROM EXCLUDED.period_start
         AND pending_remote_executions.reserved_results IS NOT DISTINCT FROM EXCLUDED.reserved_results
         AND pending_remote_executions.reserved_cost_micro_usd IS NOT DISTINCT FROM EXCLUDED.reserved_cost_micro_usd
         AND pending_remote_executions.reserved_api_calls IS NOT DISTINCT FROM EXCLUDED.reserved_api_calls
         AND pending_remote_executions.unit_cost_micro_usd IS NOT DISTINCT FROM EXCLUDED.unit_cost_micro_usd
         AND pending_remote_executions.fixed_execution_cost_micro_usd IS NOT DISTINCT FROM EXCLUDED.fixed_execution_cost_micro_usd
         AND pending_remote_executions.include_fixed_cost = EXCLUDED.include_fixed_cost
         AND pending_remote_executions.pricing_version IS NOT DISTINCT FROM EXCLUDED.pricing_version
         AND (
           pending_remote_executions.external_run_id IS NULL
           OR EXCLUDED.external_run_id IS NULL
           OR pending_remote_executions.external_run_id = EXCLUDED.external_run_id
         )
       RETURNING id, status, external_run_id`,
      [
        userId,
        searchId,
        providerCode,
        incomingStatus,
        incomingRunId,
        persistedPeriodStart,
        unverifiedFinancialIdentity ? null : (reservation.reservedResults || 0),
        unverifiedFinancialIdentity ? null : String(reservation.reservedCostMicroUsd || 0),
        unverifiedFinancialIdentity ? null : (reservation.reservedApiCalls || 0),
        reservation.unitCostMicroUsd != null ? String(reservation.unitCostMicroUsd) : null,
        reservation.fixedExecutionCostMicroUsd != null ? String(reservation.fixedExecutionCostMicroUsd) : null,
        !!reservation.includeFixedCost,
        reservation.pricingVersion || null,
        JSON.stringify(meta),
      ]
    );

    if (!rows.length) {
      const err = new Error('Existing pending remote execution has a different remote ID or financial reservation');
      err.code = 'PENDING_REMOTE_RESERVATION_CONFLICT';
      throw err;
    }

    if (ownClient) await client.query('COMMIT');
    return {
      ok: true,
      pendingRemote: true,
      id: rows[0].id,
      externalRunId: rows[0].external_run_id || null,
      status: rows[0].status,
    };
  } catch (err) {
    if (ownClient) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    throw err;
  } finally {
    if (ownClient) client.release();
  }
}

/** Persist TomTom intent before Discover is invoked. Unknown Discover requests
 * are parked directly in intervention because TomTom has no task/status API. */
async function persistTomTomIntent({ userId, searchId, reservation, commercialHold = false }) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await lockUserForUpdate(client, userId);
    const { rows: searches } = await client.query('SELECT status FROM searches WHERE id=$1 AND user_id=$2 FOR UPDATE', [searchId, userId]);
    if (!searches[0] || searches[0].status !== 'running') {
      const err = new Error('Search cancelled before external request'); err.code = 'CANCELLED'; throw err;
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1::text), hashtext($2::text))', [String(searchId), 'tomtom']);
    if (commercialHold) {
      const hold = await searchQuotaService.markSearchQuotaPendingRemote(client, { userId, searchId });
      if (hold.skipped) { const err = new Error('Commercial search quota hold is no longer active'); err.code = 'CANCELLED'; throw err; }
    }
    const row = await markPendingRemote(userId, searchId, 'tomtom', reservation, {
      unknownRemote: true, allowMissingId: true, requestSent: false,
      financialIdentity: reservation.trial ? 'not_applicable'
        : (reservation.periodStart ? 'recorded' : 'unverified'),
      globalIdentity: reservation.global && reservation.global.periodStart ? 'recorded'
        : (reservation.global && reservation.global.unlimited ? 'not_applicable' : 'unverified'),
      reason: 'tomtom_discover_intent_persisted',
    }, { client });
    await client.query('COMMIT');
    return row;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally { client.release(); }
}

async function markTomTomRequestSent(userId, searchId) {
  const { rows } = await getPool().query(
    `UPDATE pending_remote_executions SET
       metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('requestSent', TRUE, 'request_started_at', clock_timestamp()),
       updated_at = clock_timestamp()
     WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom'
       AND status IN ('pending','intervention')
     RETURNING id`, [userId, searchId]
  );
  if (!rows.length) { const err = new Error('TomTom intent row is missing'); err.code = 'REMOTE_PERSIST_FAILED'; throw err; }
  return { ok: true, id: rows[0].id };
}

/** A provider callback proves Discover was not invoked; release all ledgers atomically. */
async function resolveTomTomNotSent({ userId, searchId, reservation, commercialHold = false }) {
  const client = await getPool().connect();
  let transactionCommitted = false;
  try {
    await client.query('BEGIN');
    await lockUserForUpdate(client, userId);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1::text), hashtext($2::text))', [String(searchId), 'tomtom']);
    const { rows: pendingRows } = await client.query(
      `SELECT * FROM pending_remote_executions
       WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom'
         AND status IN ('pending','intervention') FOR UPDATE`, [userId, searchId]
    );
    const pending = pendingRows[0];
    if (!pending) {
      await client.query('COMMIT');
      transactionCommitted = true;
      return { ok: true, released: false };
    }
    const financialProof = await providerUsageService.getSearchReservationProof(client, {
      userId, searchId, providerCode: 'tomtom', required: !(reservation && reservation.trial),
      expected: reservation && !reservation.trial ? reservation : null,
    });
    const expectedGlobal = reservation && reservation.global || null;
    const globalRequired = !!(expectedGlobal && expectedGlobal.unlimited !== true
      && expectedGlobal.periodStart) || !(expectedGlobal && expectedGlobal.unlimited === true);
    const globalProof = await providerUsageService.getGlobalTomTomReservationProof(client, {
      userId, searchId, required: globalRequired, expected: expectedGlobal,
    });
    const pendingMetadata = pending.metadata || {};
    const bad = !financialProof.ok
      ? { key: 'financial_identity', reason: financialProof.reason || 'financial_identity_unverified' }
      : (!globalProof.ok ? { key: 'global_identity', reason: globalProof.reason || 'global_identity_unverified' }
        : (pendingMetadata.financial_identity === 'unverified' && financialProof.status !== 'verified'
          ? { key: 'financial_identity', reason: pendingMetadata.financial_identity_reason || 'financial_identity_unverified' }
          : (pendingMetadata.global_identity === 'unverified' && globalProof.status !== 'verified'
            ? { key: 'global_identity', reason: pendingMetadata.global_identity_reason || 'global_identity_unverified' } : null)));
    if (bad) {
      await client.query(
        `UPDATE pending_remote_executions SET metadata=COALESCE(metadata,'{}'::jsonb) || $2::jsonb,
           last_error=$3, updated_at=clock_timestamp() WHERE id=$1`,
        [pending.id, JSON.stringify({ [bad.key]: 'unverified', [`${bad.key}_reason`]: bad.reason }),
          `quota_integrity_unverified:${bad.key}:${bad.reason}`]
      );
      await client.query('COMMIT');
      transactionCommitted = true;
      const err = new Error(`TomTom no-send resolution blocked: ${bad.key} is unverified`);
      err.code = bad.key === 'financial_identity'
        ? 'TOMTOM_FINANCIAL_IDENTITY_UNVERIFIED' : 'TOMTOM_GLOBAL_IDENTITY_UNVERIFIED';
      throw err;
    }
    const finance = financialProof.status === 'verified' ? financialProof.reservation : null;
    const global = globalProof.status === 'verified' ? globalProof.reservation : null;
    await client.query(
      `UPDATE pending_remote_executions SET status='expired', period_start=$2,
         reserved_results=$3,reserved_cost_micro_usd=$4,reserved_api_calls=$5,
         resolved_at=clock_timestamp(), last_error='confirmed_not_sent',
         lease_owner=NULL,lease_expires_at=NULL,updated_at=clock_timestamp(),
         metadata=COALESCE(metadata,'{}'::jsonb) || $6::jsonb
       WHERE id=$1 AND status IN ('pending','intervention')`,
      [pending.id, finance ? finance.periodStart : null,
        finance ? finance.reservedResults : 0,
        finance ? finance.reservedCostMicroUsd : 0,
        finance ? finance.reservedApiCalls : 0,
        JSON.stringify({ confirmedNotSent: true,
          financial_identity: finance ? 'verified' : 'not_applicable',
          global: global || { unlimited: true, reservedCalls: 0 },
          global_identity: global ? 'verified' : 'not_applicable' })]
    );
    if (finance) {
      await providerUsageService.release({
        userId, providerCode: 'tomtom', periodStart: finance.periodStart,
        reservedResults: finance.reservedResults,
        reservedCostMicroUsd: finance.reservedCostMicroUsd,
        reservedApiCalls: finance.reservedApiCalls, searchId,
        idempotencyKey: `release:${userId}:${searchId}:tomtom`, client, reason: 'confirmed_not_sent',
      });
    }
    if (global) {
      await providerUsageService.releaseGlobalTomTomCalls(
        global.periodStart, global.reservedCalls,
        { idempotencyKey: reservation.trial
          ? `grelease-trial:${userId}:${searchId}:tomtom`
          : `grelease:${userId}:${searchId}:tomtom`, searchId, userId, client }
      );
    }
    if (commercialHold) await searchQuotaService.releaseSearchQuota(client, { userId, searchId, reason: 'reconciled_not_sent' });
    await client.query('COMMIT');
    transactionCommitted = true;
    return { ok: true, released: true };
  } catch (err) {
    if (!transactionCommitted) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    throw err;
  } finally { client.release(); }
}

async function commitTrialGlobalTomTom(userId, searchId, globalReserve, metricsByProvider) {
  if (!globalReserve) return;
  // Discover quota only — ignore geocodeCalls
  let actual = 0;
  const tomtomMetrics = metricsByProvider && metricsByProvider.tomtom;
  if (tomtomMetrics && tomtomMetrics.pendingRemote) {
    await markPendingRemote(userId, searchId, 'tomtom', {
      periodStart: null,
      reservedResults: 0, reservedCostMicroUsd: 0, reservedApiCalls: 0,
      global: globalReserve,
    }, {
      ...tomtomMetrics,
      unknownRemote: true,
      allowMissingId: true,
      financialIdentity: 'not_applicable',
      globalIdentity: globalReserve.periodStart ? 'recorded'
        : (globalReserve.unlimited ? 'not_applicable' : 'unverified'),
      reason: 'tomtom_discover_outcome_uncertain',
    });
    return { ok: true, pendingRemote: true };
  }
  if (globalReserve.unlimited || !globalReserve.periodStart) return;
  if (tomtomMetrics && Number.isFinite(tomtomMetrics.apiCalls)) {
    actual = Math.min(1, Math.max(0, Number(tomtomMetrics.apiCalls)));
  }
  // Conservative: if request was sent but status error/timeout, still count 1
  if (actual === 0 && tomtomMetrics && tomtomMetrics.requestSent) {
    actual = 1;
  }
  await providerUsageService.commitGlobalTomTomCalls(
    globalReserve.periodStart,
    globalReserve.reservedCalls || 0,
    actual,
    { idempotencyKey: `gcommit-trial:${userId}:${searchId}:tomtom`, searchId, userId }
  );
}

/**
 * Release reservations only when safe.
 * For apify/brightdata after a remote trigger may have started: mark pendingRemote
 * and DO NOT release financial reserves. Reconciler will commit actual or release later.
 *
 * force=true: hard release (admin / confirmed no remote cost).
 */
/**
 * Look up an active pending_remote_executions row for (user, search, provider).
 * Memory objects on cancel/error may lack externalRunId even after onRemoteStarted
 * persisted a row — DB is the source of truth before any financial release.
 */
/**
 * Look up an active pending_remote_executions row for (user, search, provider).
 * When client is provided, runs inside the caller's transaction (must already hold the advisory lock).
 */
async function findActivePendingRemote(userId, searchId, providerCode, client = null) {
  if (!userId || !searchId || !providerCode) return null;
  const q = client || getPool();
  const { rows } = await q.query(
    `SELECT id, status, external_run_id, lease_owner, lease_expires_at
     FROM pending_remote_executions
     WHERE user_id = $1
       AND search_id = $2
       AND provider_code = $3
       AND status IN ('pending', 'reconciling', 'intervention')
     ORDER BY
       CASE status WHEN 'reconciling' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
       created_at ASC
     LIMIT 1
     FOR UPDATE`,
    [userId, searchId, providerCode]
  );
  return rows[0] || null;
}

/**
 * Close an active pending_remote row during administrative force-release.
 * Must run under the same transaction + advisory lock as the financial release.
 */
async function closePendingRemoteAdmin(client, rowId, reason) {
  const { rows } = await client.query(
    `UPDATE pending_remote_executions SET
       status = 'expired',
       last_error = $2,
       lease_owner = NULL,
       lease_expires_at = NULL,
       resolved_at = clock_timestamp(),
       updated_at = clock_timestamp(),
       metadata = COALESCE(metadata, '{}'::jsonb) || $3::jsonb
     WHERE id = $1
       AND status IN ('pending', 'reconciling', 'intervention')
     RETURNING id, status`,
    [
      rowId,
      String(reason || 'admin_force_release').slice(0, 500),
      JSON.stringify({
        admin_force_release: true,
        closed_at: new Date().toISOString(),
        reason: reason || 'admin_force_release',
      }),
    ]
  );
  return rows[0] || null;
}

/**
 * Release reservations only when safe.
 * For remote providers: advisory lock is held for the entire (lookup + protect/release) transaction
 * so markPendingRemote cannot insert an active row between check and financial release.
 *
 * force=true: administrative path — closes active pending_remote rows and releases reserves
 * in the same transaction (explicit no remote cost confirmation by admin).
 */
async function releaseAllReservations(userId, searchId, providers, {
  force = false,
  globalTomTom = null,
  throwOnError = true,
} = {}) {
  const results = [];
  const failures = [];

  for (const p of providers || []) {
    if (!p.allowed || !p.reserve) continue;

    try {
      if (p.code === 'apify' || p.code === 'brightdata' || p.code === 'dataforseo') {
        const metrics = (p.metrics && typeof p.metrics === 'object') ? { ...p.metrics } : {};
        const externalRunId =
          metrics.externalRunId ||
          metrics.runId ||
          metrics.snapshotId ||
          p.externalRunId ||
          p.reserve.externalRunId ||
          p.reserve.runId ||
          p.reserve.snapshotId ||
          null;

        const mayHaveStarted =
          p.pendingRemote === true ||
          metrics.pendingRemote === true ||
          metrics.requestSent === true ||
          p.requestSent === true ||
          p.errorCode === 'REMOTE_PERSIST_FAILED' ||
          metrics.errorCode === 'REMOTE_PERSIST_FAILED';

        const pool = getPool();
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(
            `SELECT pg_advisory_xact_lock(hashtext($1::text), hashtext($2::text))`,
            [String(searchId), String(p.code)]
          );

          const activeRow = await findActivePendingRemote(userId, searchId, p.code, client);

          if (activeRow && !force) {
            // Keep reserve held — pending | reconciling | intervention
            await client.query('COMMIT');
            results.push({
              providerCode: p.code,
              action: 'held_existing_pending_remote',
              id: activeRow.id,
              status: activeRow.status,
              externalRunId: activeRow.external_run_id || null,
            });
            continue;
          }

          if (activeRow && force) {
            // Administrative force: close remote row + release finance atomically
            await closePendingRemoteAdmin(
              client,
              activeRow.id,
              'admin_force_release: no remote cost confirmed'
            );
            await providerUsageService.release({
              userId,
              providerCode: p.code,
              periodStart: p.reserve.periodStart,
              reservedResults: p.reserve.reservedResults || 0,
              reservedCostMicroUsd: p.reserve.reservedCostMicroUsd || 0,
              reservedApiCalls: p.reserve.reservedApiCalls || 0,
              searchId,
              idempotencyKey: `release:${userId}:${searchId}:${p.code}`,
              client,
              reason: 'admin_force_release',
            });
            if (p.reserve.global && p.reserve.global.periodStart && !p.reserve.global.geo) {
              await providerUsageService.releaseGlobalTomTomCalls(
                p.reserve.global.periodStart,
                p.reserve.global.reservedCalls || 0,
                { idempotencyKey: `grelease:${userId}:${searchId}:${p.code}:tomtom`, searchId, userId, client }
              );
            }
            await client.query('COMMIT');
            results.push({
              providerCode: p.code,
              action: 'force_released',
              id: activeRow.id,
              closedStatus: 'expired',
            });
            continue;
          }

          // No active row under lock
          if (!force && externalRunId) {
            const held = await markPendingRemote(
              userId, searchId, p.code, p.reserve,
              { ...metrics, externalRunId, pendingRemote: true, reason: 'release_protect_known_remote' },
              { client }
            );
            if (!held || !held.id) {
              const err = new Error('markPendingRemote did not persist pending row');
              err.code = 'PENDING_REMOTE_PERSIST_FAILED';
              throw err;
            }
            await client.query('COMMIT');
            results.push({ providerCode: p.code, action: 'held_pending_remote', id: held.id });
            continue;
          }

          if (!force && mayHaveStarted) {
            const held = await markPendingRemote(
              userId, searchId, p.code, p.reserve,
              {
                ...metrics,
                unknownRemote: true,
                allowMissingId: true,
                pendingRemote: true,
                reason: 'release_protect_unknown_remote',
              },
              { client }
            );
            if (!held || !held.id) {
              const err = new Error('markPendingRemote did not persist intervention row');
              err.code = 'PENDING_REMOTE_PERSIST_FAILED';
              throw err;
            }
            await client.query('COMMIT');
            results.push({ providerCode: p.code, action: 'held_intervention', id: held.id });
            continue;
          }

          // Safe to release financially while still holding the lock
          await providerUsageService.release({
            userId,
            providerCode: p.code,
            periodStart: p.reserve.periodStart,
            reservedResults: p.reserve.reservedResults || 0,
            reservedCostMicroUsd: p.reserve.reservedCostMicroUsd || 0,
            reservedApiCalls: p.reserve.reservedApiCalls || 0,
            searchId,
            idempotencyKey: `release:${userId}:${searchId}:${p.code}`,
            client,
          });
          if (p.reserve.global && p.reserve.global.periodStart && !p.reserve.global.geo) {
            await providerUsageService.releaseGlobalTomTomCalls(
              p.reserve.global.periodStart,
              p.reserve.global.reservedCalls || 0,
              { idempotencyKey: `grelease:${userId}:${searchId}:${p.code}:tomtom`, searchId, userId, client }
            );
          }
          await client.query('COMMIT');
          results.push({ providerCode: p.code, action: 'released' });
        } catch (innerErr) {
          try { await client.query('ROLLBACK'); } catch (_) {}
          throw innerErr;
        } finally {
          client.release();
        }
        continue;
      }

      if (p.code === 'tomtom') {
        const client = await getPool().connect();
        try {
          await client.query('BEGIN');
          const metrics = (p.metrics && typeof p.metrics === 'object') ? p.metrics : {};
          const mayHaveStarted = p.pendingRemote === true || p.requestSent === true
            || metrics.pendingRemote === true || metrics.requestSent === true
            || p.errorCode === 'REMOTE_PERSIST_FAILED';
          if (mayHaveStarted) {
            await client.query(
              `SELECT pg_advisory_xact_lock(hashtext($1::text), hashtext($2::text))`,
              [String(searchId), 'tomtom']
            );
            const held = await markPendingRemote(userId, searchId, 'tomtom', p.reserve, {
              ...metrics,
              requestSent: true,
              pendingRemote: true,
              unknownRemote: true,
              allowMissingId: true,
              reason: 'tomtom_discover_outcome_uncertain',
            }, { client });
            if (!held || !held.id) throw new Error('TomTom pending intervention could not be persisted');
            await client.query('COMMIT');
            results.push({ providerCode: p.code, action: 'held_intervention', id: held.id });
            continue;
          }
          if (p.reserve.global && p.reserve.global.periodStart && !p.reserve.global.geo) {
            await providerUsageService.releaseGlobalTomTomCalls(
              p.reserve.global.periodStart,
              p.reserve.global.reservedCalls || 0,
              {
                idempotencyKey: `grelease:${userId}:${searchId}:${p.code}:tomtom`,
                searchId,
                userId,
                client,
              }
            );
          }
          await providerUsageService.release({
            userId,
            providerCode: p.code,
            periodStart: p.reserve.periodStart,
            reservedResults: p.reserve.reservedResults || 0,
            reservedCostMicroUsd: p.reserve.reservedCostMicroUsd || 0,
            reservedApiCalls: p.reserve.reservedApiCalls || 0,
            searchId,
            idempotencyKey: `release:${userId}:${searchId}:${p.code}`,
            client,
          });
          await client.query('COMMIT');
          results.push({ providerCode: p.code, action: 'released' });
        } catch (err) {
          try { await client.query('ROLLBACK'); } catch (_) {}
          throw err;
        } finally {
          client.release();
        }
        continue;
      }

      // Other non-remote providers — no pending_remote path
      await providerUsageService.release({
        userId,
        providerCode: p.code,
        periodStart: p.reserve.periodStart,
        reservedResults: p.reserve.reservedResults || 0,
        reservedCostMicroUsd: p.reserve.reservedCostMicroUsd || 0,
        reservedApiCalls: p.reserve.reservedApiCalls || 0,
        searchId,
        idempotencyKey: `release:${userId}:${searchId}:${p.code}`,
      });
      if (p.reserve.global && p.reserve.global.periodStart && !p.reserve.global.geo) {
        await providerUsageService.releaseGlobalTomTomCalls(
          p.reserve.global.periodStart,
          p.reserve.global.reservedCalls || 0,
          { idempotencyKey: `grelease:${userId}:${searchId}:${p.code}:tomtom`, searchId, userId }
        );
      }
      results.push({ providerCode: p.code, action: 'released' });
    } catch (err) {
      failures.push({
        providerCode: p.code,
        code: err && err.code ? err.code : 'RESERVATION_RELEASE_FAILED',
        message: err && err.message ? err.message : String(err),
      });
    }
  }

  if (globalTomTom && globalTomTom.periodStart && !globalTomTom.unlimited) {
    try {
      await providerUsageService.releaseGlobalTomTomCalls(
        globalTomTom.periodStart,
        globalTomTom.reservedCalls || 0,
        { idempotencyKey: `grelease-trial:${userId}:${searchId}:tomtom`, searchId, userId }
      );
      results.push({ providerCode: 'tomtom_global', action: 'released_global' });
    } catch (err) {
      failures.push({
        providerCode: 'tomtom_global',
        code: err && err.code ? err.code : 'GLOBAL_RELEASE_FAILED',
        message: err && err.message ? err.message : String(err),
      });
    }
  }

  const summary = {
    ok: failures.length === 0,
    results,
    failures,
  };

  if (!summary.ok && throwOnError) {
    const err = new Error(
      `Failed to reconcile ${failures.length} financial reservation(s)`
    );
    err.code = 'RELEASE_RESERVATIONS_FAILED';
    err.failures = failures;
    err.results = results;
    throw err;
  }

  return summary;
}

async function getClientQuotaView(userId) {
  const pool = getPool();
  const { rows: userRows } = await pool.query(
    `SELECT free_search_granted_at FROM users WHERE id = $1`,
    [userId]
  );
  const u = userRows[0] || {};
  const sub = await subscriptionService.getActiveSubscription(userId);
  let period = null;
  if (sub) {
    period = subscriptionService.resolvePeriodWindow(sub, new Date());
  }

  const freeGranted = Boolean(u.free_search_granted_at);
  const freeUsage = freeGranted
    ? await searchQuotaService.getQuotaUsage(userId, 'free')
    : { used: 0, reserved: 0 };
  const freeRemaining = freeGranted
    ? Math.max(0, searchQuotaService.FREE_SEARCH_UNITS - freeUsage.used - freeUsage.reserved)
    : 0;
  const proUsage = sub && period
    ? await searchQuotaService.getQuotaUsage(userId, 'pro', period.periodStart)
    : { used: 0, reserved: 0 };
  const proLimit = sub
    ? (Number(sub.maxSearchesPerMonth) > 0 ? Number(sub.maxSearchesPerMonth) : searchQuotaService.PRO_SEARCH_UNITS)
    : null;
  const proActive = Boolean(sub && String(sub.planName || '').trim().toLowerCase() === 'pro' && period);
  const searchQuota = proActive ? {
    type: 'pro', limit: proLimit, used: proUsage.used, reserved: proUsage.reserved,
    remaining: Math.max(0, proLimit - proUsage.used - proUsage.reserved),
    periodStart: period && period.periodStart, periodEnd: period && period.periodEnd,
    nextRenewalAt: sub.endsAt || null,
  } : {
    type: 'free', limit: freeGranted ? searchQuotaService.FREE_SEARCH_UNITS : 0,
    used: freeUsage.used, reserved: freeUsage.reserved, remaining: freeRemaining,
    granted: freeGranted, grantedAt: u.free_search_granted_at || null,
    renews: false,
  };

  // Keep delivered-lead fields for existing API consumers and historical reporting.
  let deliveredResults = 0;
  let duplicatesRemoved = 0;
  let legacyLeadLimit = null;

  if (sub && period && period.periodStart && period.periodEnd) {
    const { rows: delRows } = await pool.query(
      `SELECT
         COALESCE(SUM(total_after_filters), 0)::int AS delivered,
         COALESCE(SUM(GREATEST(COALESCE(total_normalized, 0) - COALESCE(total_after_dedup, 0), 0)), 0)::int AS dupes
       FROM searches
       WHERE user_id = $1
         AND status IN ('completed', 'partial')
         AND completed_at IS NOT NULL
         AND completed_at >= $2::timestamptz
         AND completed_at < $3::timestamptz
         AND COALESCE(filters->>'quotaMode', '') = 'paid'`,
      [userId, period.periodStart, period.periodEnd]
    );
    deliveredResults = delRows[0] ? Number(delRows[0].delivered) || 0 : 0;
    duplicatesRemoved = delRows[0] ? Number(delRows[0].dupes) || 0 : 0;
    if (sub.maxResultsPerMonth != null && Number(sub.maxResultsPerMonth) > 0) {
      legacyLeadLimit = Number(sub.maxResultsPerMonth);
    }
  } else {
    const { rows: trialRows } = await pool.query(
      `SELECT
         COALESCE(SUM(total_after_filters), 0)::int AS delivered,
         COALESCE(SUM(GREATEST(COALESCE(total_normalized, 0) - COALESCE(total_after_dedup, 0), 0)), 0)::int AS dupes
       FROM searches
       WHERE user_id = $1
         AND status IN ('completed', 'partial')
         AND completed_at IS NOT NULL
         AND COALESCE(filters->>'quotaMode', '') = 'trial'`,
      [userId]
    );
    deliveredResults = trialRows[0] ? Number(trialRows[0].delivered) || 0 : 0;
    duplicatesRemoved = trialRows[0] ? Number(trialRows[0].dupes) || 0 : 0;
  }

  let reservedLeads = 0;
  if (sub && period && period.periodStart) {
    try {
      reservedLeads = await leadQuotaService.getReservedForUser(userId, period.periodStart);
    } catch (resErr) {
      const err = new Error('Não foi possível calcular leads reservados neste ciclo.');
      err.code = 'QUOTA_VIEW_RESERVED_FAILED';
      err.cause = resErr;
      throw err;
    }
  }
  const remainingLeads = legacyLeadLimit != null
    ? Math.max(0, legacyLeadLimit - deliveredResults - reservedLeads)
    : null;

  let planStatus = 'Disponível';
  if (sub) {
    const st = String(sub.status || '').toLowerCase();
    if (st === 'active') planStatus = 'Activo';
    else if (st === 'cancelled' || st === 'canceled') planStatus = 'Cancelado';
    else if (st === 'expired') planStatus = 'Expirado';
    else if (st === 'pending') planStatus = 'Pendente';
    else planStatus = sub.status || 'Activo';
  } else if (!freeGranted) {
    planStatus = 'Sem oferta Free';
  } else if (freeRemaining === 0 && freeUsage.reserved > 0) {
    planStatus = 'Pesquisa em curso';
  } else if (freeRemaining === 0) {
    planStatus = 'Concluído';
  }

  return {
    trial: {
      available: !proActive && freeGranted && freeRemaining > 0,
      usable: !proActive && freeGranted && freeRemaining > 0,
      used: freeUsage.used > 0,
      granted: freeGranted,
      grantedAt: u.free_search_granted_at || null,
      maxSearches: searchQuotaService.FREE_SEARCH_UNITS,
      searchesUsed: freeUsage.used,
      searchesReserved: freeUsage.reserved,
      searchesRemaining: freeRemaining,
      renews: false,
      inProgress: freeUsage.reserved > 0,
      reservedWhilePro: proActive,
    },
    subscription: sub ? {
      id: sub.id, status: sub.status, planId: sub.planId, planName: sub.planName,
      startsAt: sub.startsAt, endsAt: sub.endsAt, nextRenewalAt: sub.endsAt,
      maxResultsPerMonth: sub.maxResultsPerMonth != null ? Number(sub.maxResultsPerMonth) : null,
      maxResultsPerSearch: sub.maxResultsPerSearch != null ? Number(sub.maxResultsPerSearch) : null,
      maxSearchesPerMonth: proLimit,
      searchesUsed: proUsage.used,
      searchesReserved: proUsage.reserved,
      searchesRemaining: Math.max(0, proLimit - proUsage.used - proUsage.reserved),
      periodDays: period && period.periodDays != null ? period.periodDays : (sub.periodDays != null ? sub.periodDays : null),
      priceCents: sub.priceCents != null ? Number(sub.priceCents) : null,
      currency: sub.currency || 'USD',
    } : null,
    period,
    // Unified client-facing plan + usage (trial and paid share this shape)
    currentPlan: {
      type: sub ? 'paid' : 'trial',
      name: sub ? (sub.planName || 'Plano') : 'Trial',
      status: planStatus,
      priceCents: sub && sub.priceCents != null ? Number(sub.priceCents) : null,
      currency: sub ? (sub.currency || 'USD') : null,
      startsAt: sub ? sub.startsAt : null,
      endsAt: sub ? (sub.endsAt || sub.nextRenewalAt) : null,
      periodDays: sub
        ? (period && period.periodDays != null ? period.periodDays : sub.periodDays)
        : null,
    },
    usage: {
      searchesUsed: searchQuota.used,
      searchesReserved: searchQuota.reserved,
      searchesAvailable: searchQuota.remaining,
      searchesLimit: searchQuota.limit,
      quotaType: searchQuota.type,
      nextRenewalAt: searchQuota.type === 'pro' ? searchQuota.nextRenewalAt : null,
      searchQuota,
      deliveredResults,
      reservedLeads,
      availableLeads: remainingLeads,
      planLimit: legacyLeadLimit,
      remaining: remainingLeads,
      duplicatesRemoved,
    },
  };
}

module.exports = {
  findActivePendingRemote,
  TRIAL_MAX_LEADS, DEFAULT_PAID_LIMITS,
  authorizeAndReserve, commitProviderMetrics, commitTrialGlobalTomTom,
  releaseAllReservations, markPendingRemote, resolvePendingRemoteAfterCommit,
  persistTomTomIntent, markTomTomRequestSent, resolveTomTomNotSent, getClientQuotaView,
};
