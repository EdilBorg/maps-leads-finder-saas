/**
 * Persist searches / results / leads with multi-tenant isolation.
 * Async start: creates search, returns searchId, runs providers in background.
 * Cancel: AbortController + status gate before persist (no results if cancelled).
 * Free-search: atomic hold + validated consume in the same TX as result inserts.
 * GLOBAL LOCK ORDER: users → searches.
 * Incremental provider progress is written to searches.providers_used while status=running.
 */
function getPool() {
  return require('../db/pool').getPool();
}

async function recordFinancialReconcileFailure({
  client = null, userId, searchId, context, error,
}) {
  if (!searchId || !userId) return false;

  const details = {
    context,
    code: error && error.code ? error.code : 'FINANCIAL_RECONCILE_FAILED',
    message: error && error.message ? error.message : String(error),
    failures: error && Array.isArray(error.failures) ? error.failures : undefined,
  };
  const marker = `financial_reconcile_failed:${JSON.stringify(details)}`;

  try {
    const db = client || getPool();
    const result = await db.query(
      `UPDATE searches
       SET error_summary = CASE
         WHEN COALESCE(error_summary, '') = '' THEN $2
         ELSE error_summary || E'\\n' || $2
       END
       WHERE id = $1 AND user_id = $3`,
      [searchId, marker, userId]
    );
    return result.rowCount === 1;
  } catch (recordErr) {
    console.error('[financial-reconcile-record]', searchId, context, recordErr && recordErr.message);
    return false;
  }
}
const {
  executeSearch,
  publicLead,
  clientMessageForOutcome,
  clientHintForOutcome,
  normalizeLimit,
  leadIdentityKey,
} = require('./searchEngine');
const {
  acquireFreeSearchHold,
  bindHoldToSearch,
  renewFreeSearchHold,
  consumeFreeSearchHold,
  releaseFreeSearchHold,
  lockUserForUpdate,
  recoverAbandonedSearches,
  FREE_SEARCH_HOLD_MINUTES,
  FREE_SEARCH_RENEW_INTERVAL_MS,
} = require('./freeSearchHold');
const quotaService = require('./quotaService');
const leadQuotaService = require('./leadQuotaService');

const RETENTION_DAYS = 30;

/** @type {Map<string, { controller: AbortController, userId: string }>} */
const activeRuns = new Map();

function mapPublicRow(r, i) {
  const raw = r.raw_payload && typeof r.raw_payload === 'object' ? r.raw_payload : {};
  return publicLead({
    id: r.id, name: r.name, address: r.address, phone: r.phone, email: r.email, website: r.website,
    rating: r.rating != null ? Number(r.rating) : null, reviewsCount: r.reviews_count,
    category: r.category, lat: r.lat, lng: r.lng,
    photoUrl: raw.photoUrl || null,
    googleMapsUrl: raw.googleMapsUrl || raw.url || null,
    googlePlaceId: raw.placeId || raw.googlePlaceId || null,
    sourceProvider: r.source_provider || null,
    externalId: r.external_id || null,
    raw,
  }, i);
}

function mapProviderUiStatus(status, errorCode) {
  if (errorCode === 'CANCELLED' || status === 'cancelled') return 'cancelled';
  if (status === 'ok') return 'completed';
  if (status === 'empty') return 'no_results';
  if (status === 'not_configured') return 'not_configured';
  if (status === 'running' || status === 'pending') return status;
  return 'failed';
}

function markPendingProvidersCancelled(providers) {
  if (!Array.isArray(providers)) return [];
  return providers.map((p) => {
    if (!p || typeof p !== 'object') return p;
    const st = p.status;
    if (st === 'pending' || st === 'running') {
      return { ...p, status: 'cancelled' };
    }
    return p;
  });
}

async function updateProviderProgress(pool, searchId, userId, progress) {
  const code = progress && progress.code;
  if (!code) return;
  const uiStatus = mapProviderUiStatus(progress.status, progress.errorCode);
  const count = typeof progress.count === 'number' ? progress.count : 0;
  const entry = { code, status: uiStatus, count };
  if (progress.errorCode) entry.errorCode = progress.errorCode;
  if (progress.durationMs != null) entry.durationMs = progress.durationMs;
  try {
    await pool.query(
      `UPDATE searches
       SET providers_used = (
         SELECT COALESCE(jsonb_agg(
           CASE
             WHEN elem->>'code' = $3 THEN $4::jsonb
             ELSE elem
           END
           ORDER BY ord
         ), '[]'::jsonb)
         FROM jsonb_array_elements(providers_used) WITH ORDINALITY AS t(elem, ord)
       )
       WHERE id = $1 AND user_id = $2 AND status = 'running'`,
      [searchId, userId, code, JSON.stringify(entry)]
    );
  } catch (err) {
    console.error('[provider-progress]', searchId, code, err && err.message ? err.message : err);
  }
}

function startHoldRenewal(userId, holdToken, opts = {}) {
  let stopped = false;
  let inFlight = false;
  const searchId = opts.searchId || null;
  const getPoolFn = opts.getPool || getPool;
  const renewFn = opts.renewFn || renewFreeSearchHold;
  const logFn = opts.log || ((msg, extra) => {
    console.error(`[hold-renewal] ${msg}`, extra ? JSON.stringify(extra) : '');
  });
  const intervalMs = opts.intervalMs != null ? opts.intervalMs : FREE_SEARCH_RENEW_INTERVAL_MS;

  const timer = setInterval(() => {
    if (stopped || !holdToken || inFlight) return;
    inFlight = true;
    (async () => {
      let client = null;
      try {
        let pool;
        try { pool = getPoolFn(); }
        catch (err) {
          logFn('connect_error', { userId, searchId, message: err && err.message ? err.message : String(err) });
          return;
        }
        try { client = await pool.connect(); }
        catch (err) {
          logFn('connect_error', { userId, searchId, message: err && err.message ? err.message : String(err) });
          return;
        }
        if (stopped) return;
        try {
          const r = await renewFn(client, userId, holdToken);
          if (!r || !r.renewed) {
            stopped = true;
            clearInterval(timer);
            logFn('not_renewable', { userId, searchId });
          }
        } catch (err) {
          logFn('renew_error', { userId, searchId, message: err && err.message ? err.message : String(err) });
        }
      } catch (err) {
        logFn('unexpected_error', { userId, searchId, message: err && err.message ? err.message : String(err) });
      } finally {
        if (client) { try { client.release(); } catch (_) {} }
        inFlight = false;
      }
    })();
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}

async function markSearchFailed(pool, searchId, userId, summary) {
  await pool.query(
    `UPDATE searches SET status='failed', completed_at=NOW(), error_summary=$2
     WHERE id=$1 AND user_id=$3 AND status IN ('running','failed')`,
    [searchId, summary, userId]
  );
}

async function startSearch(opts) {
  const pool = getPool();
  let searchId = null;
  let holdToken = null;
  let auth = null;

  {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Global lock order: users → searches (prevent concurrent over-reservation)
      await lockUserForUpdate(client, opts.userId);
      const limit = normalizeLimit(opts.limit);

      // 1) Create search row first so every reservation is keyed by a real searchId
      const ins = await client.query(
        `INSERT INTO searches (
           user_id, query, location, filters, status, providers_used, started_at, expires_at
         ) VALUES ($1,$2,$3,$4::jsonb,'running',$5::jsonb,NOW(), NOW() + ($6 || ' days')::interval)
         RETURNING id`,
        [
          opts.userId, opts.query, opts.location,
          JSON.stringify({ ...(opts.filters || {}), limit, quotaMode: 'pending' }),
          JSON.stringify([
            { code: 'apify', status: 'pending', count: 0 },
            { code: 'tomtom', status: 'pending', count: 0 },
            { code: 'brightdata', status: 'pending', count: 0 },
          ]),
          String(RETENTION_DAYS),
        ]
      );
      searchId = ins.rows[0].id;

      // 2) Authorize + reserve with the definitive searchId (unique idempotency keys)
      auth = await quotaService.authorizeAndReserve(client, {
        userId: opts.userId,
        searchId,
        requestedLimit: limit,
      });

      if (auth.mode === 'denied') {
        await client.query(
          `UPDATE searches SET status='failed', completed_at=NOW(), error_summary=$2
           WHERE id=$1 AND user_id=$3`,
          [searchId, auth.reason || 'quota_denied', opts.userId]
        );
        await client.query('COMMIT');
        const err = new Error(auth.message || 'Quota indisponível.');
        err.code = 'QUOTA';
        err.reason = auth.reason;
        throw err;
      }

      holdToken = auth.holdToken || null;
      // Paid: auth.limit may be < 100 (partial remaining quota) — never bump via normalizeLimit
      let finalLimit;
      if (auth.mode === 'trial') {
        finalLimit = Math.min(auth.limit != null ? Number(auth.limit) : limit, 200);
      } else if (auth.limit != null) {
        finalLimit = Math.max(1, Math.min(Number(auth.limit), 500));
      } else {
        finalLimit = limit;
      }
      const allowedCodes = (auth.providers || []).filter((p) => p.allowed).map((p) => p.code);
      const providersInit = ['apify', 'tomtom', 'brightdata'].map((code) => {
        const p = (auth.providers || []).find((x) => x.code === code);
        if (p && !p.allowed) return { code, status: 'skipped_quota', count: 0, reason: p.reason || null };
        return { code, status: 'pending', count: 0 };
      });

      await client.query(
        `UPDATE searches SET filters=$2::jsonb, providers_used=$3::jsonb
         WHERE id=$1 AND user_id=$4`,
        [
          searchId,
          JSON.stringify({
            ...(opts.filters || {}),
            limit: finalLimit,
            holdToken,
            quotaMode: auth.mode,
            allowedProviders: allowedCodes,
            reservations: (auth.providers || []).filter((p) => p.allowed && p.reserve).map((p) => ({
              code: p.code, reserve: p.reserve,
            })),
          }),
          JSON.stringify(providersInit),
          opts.userId,
        ]
      );

      if (auth.mode === 'trial' && holdToken) {
        const bound = await bindHoldToSearch(client, opts.userId, holdToken, searchId);
        if (!bound) {
          await client.query('ROLLBACK');
          try { await releaseFreeSearchHold(client, opts.userId, holdToken); } catch (_) {}
          const err = new Error('Não foi possível associar a reserva à pesquisa. Tenta novamente.');
          err.code = 'HOLD_BIND_FAILED';
          throw err;
        }
      }

      await client.query('COMMIT');
      // Extract globalTomTom for trial mode - this is needed for global quota commit
      const globalTomTomReserve = auth.globalTomTom || null;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      if (holdToken && err.code !== 'QUOTA' && err.code !== 'HOLD_BIND_FAILED') {
        try { await releaseFreeSearchHold(client, opts.userId, holdToken); } catch (_) {}
      }
      if (auth && auth.mode === 'paid' && searchId) {
        try {
          await quotaService.releaseAllReservations(opts.userId, searchId, auth.providers || []);
        } catch (e) {
          console.error('[start-provider-quota-release]', searchId, e && e.message);
        }
        const lr = await leadQuotaService.releaseLeadQuotaSafe({
          userId: opts.userId, searchId, reason: 'start_search_abort',
        });
        if (!lr.ok) {
          console.error('[lead-quota-still-held]', searchId, 'start_search_abort');
        }
      }
      client.release();
      throw err;
    }
    client.release();
  }

  const controller = new AbortController();
  const runEntry = {
    controller, userId: opts.userId, holdToken,
    quotaMode: auth.mode, providers: auth.providers || [],
    engineResult: null,
    leadQuotaReserved: auth.leadHold && auth.leadHold.reserved != null
      ? auth.leadHold.reserved
      : (auth.limit != null ? auth.limit : null),
    globalTomTomReserve: auth.globalTomTom || null,
  };
  activeRuns.set(String(searchId), runEntry);

  const allowedProviders = (auth.providers || []).filter((p) => p.allowed).map((p) => p.code);
  const effectiveLimit = auth.mode === 'trial'
    ? Math.min(normalizeLimit(opts.limit), 200)
    : (auth.limit != null
        ? Math.max(1, Math.min(Number(auth.limit) || normalizeLimit(opts.limit), 500))
        : normalizeLimit(opts.limit));

  setImmediate(() => {
    runSearchJob({
      searchId,
      userId: opts.userId,
      query: opts.query,
      location: opts.location,
      filters: opts.filters,
      limit: effectiveLimit,
      holdToken,
      controller,
      executeSearchFn: opts.executeSearchFn,
      quotaMode: auth.mode,
      quotaProviders: auth.providers || [],
      allowedProviders,
      leadQuotaReserved: auth.leadHold && auth.leadHold.reserved != null
        ? auth.leadHold.reserved
        : (auth.limit != null ? auth.limit : null),
      globalTomTomReserve: auth.globalTomTom || null,
      _activeRun: runEntry,
    }).catch((err) => {
      console.error('[search-job]', searchId, err && err.message ? err.message : err);
    });
  });

  return { searchId, status: 'running', quotaMode: auth.mode };
}


async function runSearchJob(ctx) {
  const pool = getPool();
  const stopRenewal = startHoldRenewal(ctx.userId, ctx.holdToken, { searchId: ctx.searchId });
  let engineResult;
  try {
    const runEngine = ctx.executeSearchFn || executeSearch;
    const geoBlockedProviders = [];
    if (Array.isArray(ctx.quotaProviders)) {
      for (const p of ctx.quotaProviders) {
        if (p && p.geoBlocked) geoBlockedProviders.push(p.code);
      }
    }
    // Bright Data needs TomTom geocoding unless explicit coords; block when tomtom not allowed
    if (Array.isArray(ctx.allowedProviders) && !ctx.allowedProviders.includes('tomtom')) {
      if (!geoBlockedProviders.includes('brightdata')) geoBlockedProviders.push('brightdata');
    }

    engineResult = await runEngine(
      {
        query: ctx.query,
        location: ctx.location,
        filters: ctx.filters,
        limit: ctx.limit,
        allowedProviders: ctx.allowedProviders,
        geoBlockedProviders,
      },
      {
        signal: ctx.controller.signal,
        onProviderProgress: (progress) => {
          updateProviderProgress(pool, ctx.searchId, ctx.userId, progress).catch(() => {});
        },
        onRemoteStarted: async (info) => {
          const code = info && info.providerCode;
          const reservation = (ctx.quotaProviders || []).find((p) => p.code === code && p.allowed && p.reserve);
          if (!reservation || !reservation.reserve) {
            // Trial path: still track remote id for operational recovery without paid reservation
            if (ctx.quotaMode === 'trial' && (code === 'apify' || code === 'brightdata' || code === 'dataforseo')) {
              try {
                await quotaService.markPendingRemote(
                  ctx.userId,
                  ctx.searchId,
                  code,
                  {
                    periodStart: new Date().toISOString(),
                    reservedResults: 0,
                    reservedCostMicroUsd: 0,
                    reservedApiCalls: 0,
                  },
                  {
                    externalRunId: info.externalRunId || info.runId || info.snapshotId,
                    runId: info.runId,
                    snapshotId: info.snapshotId,
                  }
                );
              } catch (e) {
                if (code === 'apify' || code === 'dataforseo') {
                  const err = new Error('Failed to persist ' + code + ' run id: ' + (e && e.message));
                  err.code = 'REMOTE_PERSIST_FAILED';
                  throw err;
                }
                throw e;
              }
            }
            return;
          }
          try {
            await quotaService.markPendingRemote(
              ctx.userId,
              ctx.searchId,
              code,
              reservation.reserve,
              {
                externalRunId: info.externalRunId || info.runId || info.snapshotId,
                runId: info.runId,
                snapshotId: info.snapshotId,
              }
            );
          } catch (e) {
            if (code === 'apify' || code === 'dataforseo') {
              const err = new Error('Failed to persist ' + code + ' run id: ' + (e && e.message));
              err.code = 'REMOTE_PERSIST_FAILED';
              throw err;
            }
            // Bright Data: no remote abort — keep reservation protected by pending row failure signal
            const err = new Error('Failed to persist Bright Data snapshot id: ' + (e && e.message));
            err.code = 'REMOTE_PERSIST_FAILED';
            throw err;
          }
        },
      }
    );
    // Persist engineResult for potential recovery by cancelSearch
    if (ctx._activeRun) ctx._activeRun.engineResult = engineResult;
  } catch (err) {
    stopRenewal();
    activeRuns.delete(String(ctx.searchId));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await lockUserForUpdate(client, ctx.userId);
      const st = await client.query(
        `SELECT status FROM searches WHERE id=$1 AND user_id=$2 FOR UPDATE`,
        [ctx.searchId, ctx.userId]
      );
      if (st.rows[0] && st.rows[0].status === 'cancelled') {
        await releaseFreeSearchHold(client, ctx.userId, ctx.holdToken);
        // Must release commercial Pro hold before return (was skipped by early return).
        if (ctx.quotaMode === 'paid') {
          await leadQuotaService.releaseLeadQuota(client, {
            userId: ctx.userId,
            searchId: ctx.searchId,
          });
        }
        // Reconcile global TomTom quota before returning, if we have engine results.
        // When engineResult is null/undefined, the request may still be in-flight;
        // defer reconciliation to the post-catch path below.
        if (ctx.quotaMode === 'trial' && ctx.globalTomTomReserve && ctx.globalTomTomReserve.periodStart && engineResult) {
          const metricsByProvider = {};
          if (engineResult._providers) {
            for (const p of engineResult._providers) {
              metricsByProvider[p.code] = p.metrics || { rawCount: p.count || 0, apiCalls: 0, geocodeCalls: 0 };
              if (p.requestSent != null) metricsByProvider[p.code].requestSent = p.requestSent;
            }
          }
          try {
            await quotaService.commitTrialGlobalTomTom(ctx.userId, ctx.searchId, ctx.globalTomTomReserve, metricsByProvider);
          } catch (tte) {
            console.error('[tomtom-trial-commit-error]', ctx.searchId, tte && tte.message);
          }
        }
        await client.query('COMMIT');
        return;
      }
      await client.query(
        `UPDATE searches SET status='failed', completed_at=NOW(), error_summary=$2 WHERE id=$1 AND user_id=$3 AND status='running'`,
        [ctx.searchId, err.message || 'engine error', ctx.userId]
      );
      if (ctx.holdToken) await releaseFreeSearchHold(client, ctx.userId, ctx.holdToken);
      if (ctx.quotaMode === 'paid') {
        await leadQuotaService.releaseLeadQuota(client, {
          userId: ctx.userId,
          searchId: ctx.searchId,
        });
      }
      await client.query('COMMIT');
    } catch (e2) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      // Best-effort outside TX if inner path failed mid-way
      if (ctx.quotaMode === 'paid') {
        const lr = await leadQuotaService.releaseLeadQuotaSafe({
          userId: ctx.userId, searchId: ctx.searchId, reason: 'engine_error_tx_failed',
        });
        if (!lr.ok) console.error('[lead-quota-still-held]', ctx.searchId, 'engine_error_tx_failed');
      }
    } finally {
      client.release();
    }
    if (ctx.quotaMode === 'paid') {
      try {
        await quotaService.releaseAllReservations(ctx.userId, ctx.searchId, ctx.quotaProviders || []);
      } catch (e) {
        console.error('[provider-quota-release]', ctx.searchId, e && e.message);
        await recordFinancialReconcileFailure({
          userId: ctx.userId, searchId: ctx.searchId,
          context: 'engine_error', error: e,
        });
      }
      const lr = await leadQuotaService.releaseLeadQuotaSafe({
        userId: ctx.userId,
        searchId: ctx.searchId,
        reason: 'engine_error',
      });
      if (!lr.ok) {
        console.error('[lead-quota-still-held]', ctx.searchId, 'engine_error');
      }
    } else if (ctx.quotaMode === 'trial' && ctx.globalTomTomReserve && ctx.globalTomTomReserve.periodStart) {
      // Trial mode: still commit global TomTom quota if request was sent (even on error)
      const metricsByProvider = {};
      if (engineResult && engineResult._providers) {
        for (const p of engineResult._providers) {
          metricsByProvider[p.code] = p.metrics || { rawCount: p.count || 0, apiCalls: 0, geocodeCalls: 0 };
          if (p.requestSent != null) metricsByProvider[p.code].requestSent = p.requestSent;
        }
      }
      try {
        await quotaService.commitTrialGlobalTomTom(
          ctx.userId,
          ctx.searchId,
          ctx.globalTomTomReserve,
          metricsByProvider
        );
      } catch (tte) {
        console.error('[tomtom-trial-commit-error]', ctx.searchId, tte && tte.message);
      }
    }
    return;
  } finally {
    stopRenewal();
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockUserForUpdate(client, ctx.userId);

    const st = await client.query(
      `SELECT status FROM searches WHERE id=$1 AND user_id=$2 FOR UPDATE`,
      [ctx.searchId, ctx.userId]
    );
    if (!st.rows[0] || st.rows[0].status === 'cancelled') {
      // Commit global TomTom quota for trial mode even on early cancel return
      if (ctx.quotaMode === 'trial' && ctx.globalTomTomReserve && ctx.globalTomTomReserve.periodStart && engineResult) {
        const metricsByProvider = {};
        if (engineResult._providers) {
          for (const p of engineResult._providers) {
            metricsByProvider[p.code] = p.metrics || { rawCount: p.count || 0, apiCalls: 0, geocodeCalls: 0 };
            if (p.requestSent != null) metricsByProvider[p.code].requestSent = p.requestSent;
          }
        }
        try {
          await quotaService.commitTrialGlobalTomTom(
            ctx.userId, ctx.searchId, ctx.globalTomTomReserve, metricsByProvider
          );
        } catch (tte) {
          console.error('[tomtom-trial-commit-error]', ctx.searchId, tte && tte.message);
        }
      }
      await releaseFreeSearchHold(client, ctx.userId, ctx.holdToken);
      if (ctx.quotaMode === 'paid') {
        await leadQuotaService.releaseLeadQuota(client, { userId: ctx.userId, searchId: ctx.searchId });
      }
      await client.query('COMMIT');
      activeRuns.delete(String(ctx.searchId));
      return;
    }

    if (engineResult.cancelled || engineResult.searchStatus === 'cancelled') {
      await client.query(
        `UPDATE searches SET
           status='cancelled',
           completed_at=NOW(),
           error_summary=$2,
           providers_used = (
             SELECT COALESCE(jsonb_agg(
               CASE
                 WHEN elem->>'status' IN ('pending', 'running')
                   THEN jsonb_set(elem, '{status}', '"cancelled"')
                 ELSE elem
               END
               ORDER BY ord
             ), '[]'::jsonb)
             FROM jsonb_array_elements(providers_used) WITH ORDINALITY AS t(elem, ord)
           )
         WHERE id=$1 AND user_id=$3 AND status='running'`,
        [ctx.searchId, 'cancelled_by_user', ctx.userId]
      );
      await releaseFreeSearchHold(client, ctx.userId, ctx.holdToken);
      if (ctx.quotaMode === 'paid') {
        await leadQuotaService.releaseLeadQuota(client, { userId: ctx.userId, searchId: ctx.searchId });
      }
      // Commit global TomTom quota for trial mode even on engine-cancelled paths
      if (ctx.quotaMode === 'trial' && ctx.globalTomTomReserve && ctx.globalTomTomReserve.periodStart) {
        const metricsByProvider = {};
        if (engineResult._providers) {
          for (const p of engineResult._providers) {
            metricsByProvider[p.code] = p.metrics || { rawCount: p.count || 0, apiCalls: 0, geocodeCalls: 0 };
            if (p.requestSent != null) metricsByProvider[p.code].requestSent = p.requestSent;
          }
        }
        try {
          await quotaService.commitTrialGlobalTomTom(
            ctx.userId, ctx.searchId, ctx.globalTomTomReserve, metricsByProvider
          );
        } catch (tte) {
          console.error('[tomtom-trial-commit-error]', ctx.searchId, tte && tte.message);
        }
      }
      await client.query('COMMIT');
      activeRuns.delete(String(ctx.searchId));
      return;
    }

    await client.query(
      `UPDATE searches SET
         status=$2, providers_used=$3::jsonb,
         total_raw=$4, total_normalized=$5, total_after_dedup=$6, total_after_filters=$7,
         error_summary=$8, completed_at=NOW()
       WHERE id=$1 AND user_id=$9 AND status='running'`,
      [
        ctx.searchId, engineResult.searchStatus, JSON.stringify(engineResult._providers || []),
        engineResult.totals.raw, engineResult.totals.normalized, engineResult.totals.afterDedup,
        engineResult.totals.afterFilters,
        engineResult.outcome === 'error' ? 'provider_failure' : null,
        ctx.userId,
      ]
    );

    const RESULT_INSERT_BATCH = 100;
    let leadsToPersist = Array.isArray(engineResult.results) ? engineResult.results.slice() : [];
    // Never persist more leads than commercially reserved for this search
    if (ctx.quotaMode === 'paid' && ctx.leadQuotaReserved != null) {
      const maxAllowed = Math.max(0, Number(ctx.leadQuotaReserved) || 0);
      if (leadsToPersist.length > maxAllowed) {
        leadsToPersist = leadsToPersist.slice(0, maxAllowed);
      }
    }
    let insertedCount = 0;
    for (let i = 0; i < leadsToPersist.length; i += RESULT_INSERT_BATCH) {
      const batch = leadsToPersist.slice(i, i + RESULT_INSERT_BATCH);
      if (!batch.length) continue;
      const values = [];
      const params = [];
      let p = 1;
      for (const lead of batch) {
        values.push(
          `($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++}::jsonb)`
        );
        params.push(
          ctx.searchId,
          ctx.userId,
          lead.name,
          lead.address,
          lead.phone,
          lead.email,
          lead.website,
          lead.rating,
          lead.reviewsCount,
          lead.category,
          lead.lat,
          lead.lng,
          lead.sourceProvider,
          lead.externalId,
          JSON.stringify({
            ...(lead.raw || {}),
            photoUrl: lead.photoUrl || null,
            googleMapsUrl: lead.googleMapsUrl || null,
            sources: lead.sources || [],
          })
        );
      }
      await client.query(
        `INSERT INTO search_results (
           search_id,user_id,name,address,phone,email,website,
           rating,reviews_count,category,lat,lng,source_provider,external_id,raw_payload
         ) VALUES ${values.join(',')}`,
        params
      );
      insertedCount += batch.length;
    }

    // Align stored totals with rows actually persisted
    if (insertedCount !== (engineResult.totals && engineResult.totals.afterFilters)) {
      await client.query(
        `UPDATE searches SET total_after_filters = $2
         WHERE id = $1 AND user_id = $3 AND status IN ('completed','partial','failed')`,
        [ctx.searchId, insertedCount, ctx.userId]
      );
    }

    const needConsume =
      insertedCount > 0 &&
      (engineResult.outcome === 'results' || engineResult.searchStatus === 'partial');

    if (ctx.quotaMode === 'trial' && ctx.holdToken) {
      if (needConsume) {
        const consumed = await consumeFreeSearchHold(client, ctx.userId, ctx.holdToken);
        if (!consumed) {
          await client.query('ROLLBACK');
          await markSearchFailed(pool, ctx.searchId, ctx.userId, 'hold_lost');
          activeRuns.delete(String(ctx.searchId));
          return;
        }
      } else {
        await releaseFreeSearchHold(client, ctx.userId, ctx.holdToken);
      }
    }

    if (ctx.quotaMode === 'paid') {
      if (needConsume) {
        await leadQuotaService.commitLeadQuota(client, {
          userId: ctx.userId,
          searchId: ctx.searchId,
          deliveredCount: insertedCount,
        });
      } else {
        await leadQuotaService.releaseLeadQuota(client, {
          userId: ctx.userId,
          searchId: ctx.searchId,
        });
      }
    }

    await client.query('COMMIT');

    const financialFailures = [];

    // Build metricsByProvider from engineResult._providers for TomTom global quota
    const metricsByProvider = {};
    if (engineResult._providers) {
      for (const p of engineResult._providers) {
        metricsByProvider[p.code] = p.metrics || { rawCount: p.count || 0, apiCalls: 0, geocodeCalls: 0 };
        if (p.externalRunId) metricsByProvider[p.code].externalRunId = p.externalRunId;
        if (p.pendingRemote != null) metricsByProvider[p.code].pendingRemote = p.pendingRemote;
        if (p.requestSent != null) metricsByProvider[p.code].requestSent = p.requestSent;
        if (p.errorCode) metricsByProvider[p.code].errorCode = p.errorCode;
      }
    }

    if (ctx.quotaMode === 'paid' && Array.isArray(ctx.quotaProviders)) {
      const byCode = {};
      const byProvider = {};
      for (const p of engineResult._providers || []) {
        const metrics = p.metrics || { rawCount: p.count || 0, apiCalls: 0, geocodeCalls: 0 };
        if (p.externalRunId && !metrics.externalRunId) metrics.externalRunId = p.externalRunId;
        if (p.pendingRemote != null && metrics.pendingRemote == null) metrics.pendingRemote = p.pendingRemote;
        if (p.requestSent != null && metrics.requestSent == null) metrics.requestSent = p.requestSent;
        if (p.errorCode && !metrics.errorCode) metrics.errorCode = p.errorCode;
        byCode[p.code] = metrics;
        byProvider[p.code] = p;
      }
      for (const p of ctx.quotaProviders) {
        if (!p.allowed || !p.reserve) continue;
        try {
          if (byCode[p.code]) {
            await quotaService.commitProviderMetrics(
              ctx.userId, ctx.searchId, p.code, p.reserve, byCode[p.code]
            );
          } else {
            // Attach any engine-side signals so releaseAllReservations can decide
            // between safe release vs intervention hold without inventing remote ids.
            const eng = byProvider[p.code];
            const enriched = eng
              ? {
                  ...p,
                  metrics: byCode[p.code] || eng.metrics || null,
                  externalRunId: eng.externalRunId || null,
                  pendingRemote: eng.pendingRemote,
                  requestSent: eng.requestSent,
                  errorCode: eng.errorCode,
                }
              : p;
            await quotaService.releaseAllReservations(ctx.userId, ctx.searchId, [enriched]);
          }
        } catch (qe) {
          financialFailures.push({
            providerCode: p.code,
            code: qe && qe.code ? qe.code : 'FINANCIAL_RECONCILE_FAILED',
            message: qe && qe.message ? qe.message : String(qe),
          });
          console.error('[quota-commit]', ctx.searchId, p.code, qe && qe.message);
        }
      }
    }

    // Commit TomTom Trial global quota - accounts for calls sent even if error/timeout
    if (ctx.quotaMode === 'trial' && ctx.globalTomTomReserve && ctx.globalTomTomReserve.periodStart) {
      try {
        await quotaService.commitTrialGlobalTomTom(
          ctx.userId,
          ctx.searchId,
          ctx.globalTomTomReserve,
          metricsByProvider
        );
      } catch (tte) {
        console.error('[tomtom-trial-commit-error]', ctx.searchId, tte && tte.message);
        // Don't add to financialFailures - this is informational, not a hard failure
      }
    }

    if (financialFailures.length) {
      const err = new Error('One or more provider reservations could not be reconciled');
      err.code = 'FINANCIAL_RECONCILE_FAILED';
      err.failures = financialFailures;
      await recordFinancialReconcileFailure({
        client, userId: ctx.userId, searchId: ctx.searchId,
        context: 'post_commit', error: err,
      });
    }
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    try {
      await releaseFreeSearchHold(client, ctx.userId, ctx.holdToken);
      await markSearchFailed(pool, ctx.searchId, ctx.userId, 'persist_failure');
    } catch (e2) {
      console.error('[persist-failure-cleanup]', ctx.searchId, e2 && e2.message);
    }
    if (ctx.quotaMode === 'paid') {
      const lr = await leadQuotaService.releaseLeadQuotaSafe({
        userId: ctx.userId,
        searchId: ctx.searchId,
        reason: 'persist_failure',
      });
      if (!lr.ok) {
        console.error('[lead-quota-still-held]', ctx.searchId, 'persist_failure');
      }
    }
  } finally {
    client.release();
    activeRuns.delete(String(ctx.searchId));
  }
}

async function cancelSearch(userId, searchId) {
  const pool = getPool();
  const run = activeRuns.get(String(searchId));
  if (run && run.userId === userId) {
    try { run.controller.abort(); } catch (_) {}
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockUserForUpdate(client, userId);
    const st = await client.query(
      `SELECT id, status, filters FROM searches WHERE id=$1 AND user_id=$2 FOR UPDATE`,
      [searchId, userId]
    );
    if (!st.rows[0]) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'not_found' };
    }
    const status = st.rows[0].status;
    if (status !== 'running') {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'not_running', status };
    }
    await client.query(
      `UPDATE searches SET
         status='cancelled',
         completed_at=NOW(),
         error_summary='cancelled_by_user',
         providers_used = (
           SELECT COALESCE(jsonb_agg(
             CASE
               WHEN elem->>'status' IN ('pending', 'running')
                 THEN jsonb_set(elem, '{status}', '"cancelled"')
               ELSE elem
             END
             ORDER BY ord
           ), '[]'::jsonb)
           FROM jsonb_array_elements(providers_used) WITH ORDINALITY AS t(elem, ord)
         )
       WHERE id=$1 AND user_id=$2 AND status='running'`,
      [searchId, userId]
    );
    const filters = st.rows[0].filters || {};
    const holdToken = filters.holdToken || (run && run.holdToken) || null;
    if (holdToken) {
      try { await releaseFreeSearchHold(client, userId, holdToken); } catch (_) {}
    }
    await client.query('COMMIT');
    activeRuns.delete(String(searchId));

    // Paid path: release or protect reservations after DB commit (no open TX during this)
    const quotaMode = filters.quotaMode || (run && run.quotaMode) || null;
    if (quotaMode === 'paid') {
      const reservations = Array.isArray(filters.reservations) ? filters.reservations : [];
      const providers = reservations.map((r) => ({
        code: r.code,
        allowed: true,
        reserve: r.reserve,
      }));
      // Prefer in-memory providers if present (more complete reserve objects)
      const fromRun = run && Array.isArray(run.providers) ? run.providers : providers;
      try {
        await quotaService.releaseAllReservations(userId, searchId, fromRun);
      } catch (e) {
        console.error('[cancel-quota-release]', searchId, e && e.message);
        await recordFinancialReconcileFailure({
          client, userId, searchId,
          context: 'cancel_search', error: e,
        });
      }
      const lr = await leadQuotaService.releaseLeadQuotaSafe({
        userId, searchId, reason: 'cancel_search',
      });
      if (!lr.ok) {
        console.error('[lead-quota-still-held]', searchId, 'cancel_search');
      }
    } else if (quotaMode === 'trial') {
      // Trial mode: commit global TomTom quota if request was sent
      const globalTomTomReserve = filters.globalTomTom || (run && run.globalTomTomReserve) || null;
      if (globalTomTomReserve && globalTomTomReserve.periodStart) {
        // Only reconcile when we have definitive engine results.
        // If engineResult is null/undefined, the Discover request may still be in-flight.
        // Do NOT commit zero and close the idempotency key prematurely.
        const hasEngineResult = !!(run && run.engineResult);
        if (hasEngineResult && run.engineResult._providers) {
          const metricsByProvider = {};
          for (const p of run.engineResult._providers) {
            metricsByProvider[p.code] = p.metrics || { rawCount: p.count || 0, apiCalls: 0, geocodeCalls: 0 };
            if (p.requestSent != null) metricsByProvider[p.code].requestSent = p.requestSent;
          }
          try {
            await quotaService.commitTrialGlobalTomTom(
              userId,
              searchId,
              globalTomTomReserve,
              metricsByProvider
            );
          } catch (tte) {
            console.error('[tomtom-trial-commit-error]', searchId, tte && tte.message);
          }
        }
      }
    }

    return { ok: true, status: 'cancelled' };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

async function getSearchStatus(userId, searchId) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT id, query, location, filters, status, providers_used,
            total_raw, total_normalized, total_after_dedup, total_after_filters,
            error_summary, created_at, started_at, completed_at
     FROM searches WHERE id=$1 AND user_id=$2`,
    [searchId, userId]
  );
  if (!rows[0]) return null;
  const s = rows[0];
  const providers = Array.isArray(s.providers_used) ? s.providers_used.map(safeProviderDiagnostic) : [];
  return {
    searchId: s.id,
    query: s.query,
    location: s.location,
    status: s.status,
    providers,
    totals: {
      raw: s.total_raw,
      normalized: s.total_normalized,
      afterDedup: s.total_after_dedup,
      afterFilters: s.total_after_filters,
      limit: s.filters && s.filters.limit != null ? s.filters.limit : null,
    },
    errorSummary: s.error_summary,
    createdAt: s.created_at,
    startedAt: s.started_at,
    completedAt: s.completed_at,
  };
}

const SAFE_PROVIDER_ERROR_CODES = new Set([
  'AUTH_ERROR', 'HTTP_ERROR', 'API_ERROR', 'TIMEOUT', 'PROVIDER_TIMEOUT',
  'NOT_CONFIGURED', 'INVALID_RESPONSE', 'CANCELLED', 'REMOTE_PERSIST_FAILED',
]);
const SAFE_PROVIDER_STATUSES = new Set([
  'pending', 'running', 'ok', 'empty', 'error', 'not_configured', 'cancelled',
  'completed', 'no_results', 'failed', 'skipped_quota', 'skipped_sufficient',
  'skipped_primary_failed', 'skipped',
]);

function safeCount(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function safeProviderDiagnostic(provider) {
  const code = ['dataforseo', 'tomtom'].includes(provider && provider.code) ? provider.code : 'unknown';
  const rawStatus = String(provider && provider.status || 'unknown');
  const status = SAFE_PROVIDER_STATUSES.has(rawStatus) ? rawStatus : 'unknown';
  const metrics = provider && provider.metrics && typeof provider.metrics === 'object' ? provider.metrics : {};
  const rawCount = safeCount(metrics.rawCount) ?? safeCount(provider && provider.count);
  const diagnostic = { code, status, received: rawCount, normalized: null, deduplicated: null };
  if (provider && provider.pendingRemote === true || metrics.pendingRemote === true) {
    diagnostic.state = 'task_pending';
  } else if (status === 'not_configured') {
    diagnostic.state = 'not_configured';
  } else if (status.startsWith('skipped_')) {
    diagnostic.state = 'skipped';
    diagnostic.reason = status;
  } else if (status === 'empty') {
    diagnostic.state = 'completed_empty';
  } else if (status === 'ok') {
    diagnostic.state = 'succeeded';
  } else if (status === 'error') {
    diagnostic.state = 'failed';
  } else {
    diagnostic.state = status;
  }
  const errorCode = String(provider && provider.errorCode || '').toUpperCase();
  if (SAFE_PROVIDER_ERROR_CODES.has(errorCode)) diagnostic.errorCode = errorCode;
  const errorStates = {
    AUTH_ERROR: 'authentication_rejected',
    HTTP_ERROR: 'http_error',
    API_ERROR: 'api_error',
    TIMEOUT: 'timeout',
    PROVIDER_TIMEOUT: 'timeout',
    REMOTE_PERSIST_FAILED: 'remote_task_persistence_error',
  };
  if (errorStates[errorCode]) diagnostic.state = errorStates[errorCode];
  if (Number.isInteger(Number(provider && provider.httpStatus)) && Number(provider.httpStatus) >= 100 && Number(provider.httpStatus) <= 599) {
    diagnostic.httpStatus = Number(provider.httpStatus);
  }
  if (provider && typeof provider.errorStage === 'string' && /^[a-z_]{1,32}$/i.test(provider.errorStage)) {
    diagnostic.errorStage = provider.errorStage;
  }
  const apiCalls = safeCount(metrics.apiCalls);
  const geocodeCalls = safeCount(metrics.geocodeCalls);
  if (apiCalls != null) diagnostic.apiCalls = apiCalls;
  if (geocodeCalls != null) diagnostic.geocodeCalls = geocodeCalls;
  return diagnostic;
}

function buildSearchDiagnostics(row) {
  const providers = Array.isArray(row.providers_used) ? row.providers_used : [];
  const stored = safeCount(row.total_after_filters);
  return {
    searchId: row.id,
    status: row.status,
    providers: providers.map(safeProviderDiagnostic),
    totals: {
      received: safeCount(row.total_raw),
      normalized: safeCount(row.total_normalized),
      deduplicated: safeCount(row.total_after_dedup),
      stored,
    },
    persistence: row.error_summary === 'persist_failure' ? 'error'
      : row.status === 'running' ? 'pending' : 'recorded',
  };
}

async function getSearchDiagnostics(userId, searchId) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT id, status, providers_used, total_raw, total_normalized,
            total_after_dedup, total_after_filters, error_summary
     FROM searches WHERE id=$1 AND user_id=$2`,
    [searchId, userId]
  );
  return rows[0] ? buildSearchDiagnostics(rows[0]) : null;
}

async function runAndPersist(opts) {
  const started = await startSearch(opts);
  for (let i = 0; i < 300; i++) {
    const st = await getSearchStatus(opts.userId, started.searchId);
    if (!st) break;
    if (st.status !== 'running') {
      const data = await getSearchResults(opts.userId, started.searchId);
      return {
        searchId: started.searchId,
        status: st.status,
        outcome: st.status === 'failed' ? 'error' : (data && data.results && data.results.length ? 'results' : 'no_results'),
        message: null,
        hint: null,
        totals: {
          results: data ? data.results.length : 0,
          raw: st.totals.raw,
          normalized: st.totals.normalized,
          afterDedup: st.totals.afterDedup,
          afterFilters: st.totals.afterFilters,
          returned: data ? data.results.length : 0,
        },
        results: data ? data.results : [],
      };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { searchId: started.searchId, status: 'running', results: [], totals: {} };
}

async function listSearches(userId, { limit = 20, offset = 0 } = {}) {
  const { rows } = await getPool().query(
    `SELECT id, query, location, filters, status, total_after_filters, created_at, completed_at
     FROM searches WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
    [userId, limit, offset]
  );
  return rows.map((r) => ({
    id: r.id, query: r.query, location: r.location,
    status: r.status, resultsCount: r.total_after_filters,
    createdAt: r.created_at, completedAt: r.completed_at,
  }));
}

async function getSearchResults(userId, searchId) {
  const pool = getPool();
  const search = await pool.query(
    `SELECT id, query, location, filters, status, total_after_filters, providers_used,
            total_raw, total_normalized, total_after_dedup, created_at
     FROM searches WHERE id=$1 AND user_id=$2`, [searchId, userId]
  );
  if (!search.rows[0]) return null;
  if (search.rows[0].status === 'cancelled') {
    const s = search.rows[0];
    return {
      search: {
        id: s.id, query: s.query, location: s.location,
        status: s.status, resultsCount: 0, createdAt: s.created_at,
      },
      results: [],
      providers: [],
      totals: { raw: 0, afterDedup: 0, afterFilters: 0 },
    };
  }
  const { rows } = await pool.query(
    `SELECT id,name,address,phone,email,website,rating,reviews_count,category,lat,lng,source_provider,external_id,raw_payload
     FROM search_results WHERE search_id=$1 AND user_id=$2 ORDER BY created_at ASC`,
    [searchId, userId]
  );
  const s = search.rows[0];
  return {
    search: {
      id: s.id, query: s.query, location: s.location,
      status: s.status, resultsCount: s.total_after_filters, createdAt: s.created_at,
    },
    results: rows.map(mapPublicRow),
    providers: Array.isArray(s.providers_used) ? s.providers_used.map(safeProviderDiagnostic) : [],
    totals: {
      raw: s.total_raw,
      normalized: s.total_normalized,
      afterDedup: s.total_after_dedup,
      afterFilters: s.total_after_filters,
    },
  };
}

async function dashboardStats(userId) {
  const pool = getPool();
  const [searches, results, leads, recentSearches] = await Promise.all([
    pool.query('SELECT COUNT(*)::int AS c FROM searches WHERE user_id=$1', [userId]),
    pool.query('SELECT COUNT(*)::int AS c FROM search_results WHERE user_id=$1', [userId]),
    pool.query('SELECT COUNT(*)::int AS c FROM saved_leads WHERE user_id=$1', [userId]),
    listSearches(userId, { limit: 5 }),
  ]);
  return {
    searchesCount: searches.rows[0].c,
    resultsCount: results.rows[0].c,
    savedLeadsCount: leads.rows[0].c,
    recentSearches,
  };
}

const {
  listSavedLeads,
  getSavedLead,
  updateSavedLead,
  CRM_STATUSES,
  CRM_NOTES_MAX,
  isValidCrmStatus,
} = require('./savedLeadsCrm');

async function saveLeadsFromResults(userId, resultIds) {
  const pool = getPool();
  const client = await pool.connect();
  const saved = [];
  const alreadySaved = [];
  try {
    await client.query('BEGIN');
    await lockUserForUpdate(client, userId);

    const ids = Array.from(new Set((resultIds || []).filter(Boolean))).slice(0, 500);
    for (const rid of ids) {
      const { rows } = await client.query(
        `SELECT id, search_id, name, address, phone, email, website, rating, reviews_count,
                category, lat, lng, source_provider, external_id, raw_payload
         FROM search_results WHERE id=$1 AND user_id=$2`,
        [rid, userId]
      );
      if (!rows[0]) continue;
      const r = rows[0];
      const identity = leadIdentityKey({
        name: r.name, address: r.address, phone: r.phone,
      });
      const identityKey = identity || (
        r.source_provider && r.external_id
          ? ('x:' + r.source_provider + ':' + String(r.external_id).slice(0, 80))
          : null
      );

      if (identityKey) {
        const existing = await client.query(
          `SELECT id, name, address, phone, email, website, created_at
           FROM saved_leads
           WHERE user_id=$1 AND identity_key=$2
           LIMIT 1`,
          [userId, identityKey]
        );
        if (existing.rows[0]) {
          alreadySaved.push({
            id: existing.rows[0].id,
            name: existing.rows[0].name,
            address: existing.rows[0].address,
            phone: existing.rows[0].phone,
            email: existing.rows[0].email,
            website: existing.rows[0].website,
            createdAt: existing.rows[0].created_at,
          });
          continue;
        }
      }

      try {
        const ins = await client.query(
          `INSERT INTO saved_leads (
             user_id, origin_search_id, origin_result_id,
             name, address, phone, email, website, rating, reviews_count, category, lat, lng,
             source_provider, external_id, identity_key, snapshot
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb)
           RETURNING id, name, address, phone, email, website, created_at`,
          [
            userId, r.search_id, r.id,
            r.name, r.address, r.phone, r.email, r.website, r.rating, r.reviews_count,
            r.category, r.lat, r.lng, r.source_provider, r.external_id, identityKey,
            JSON.stringify({ source: 'search_result', resultId: r.id }),
          ]
        );
        saved.push(ins.rows[0]);
      } catch (err) {
        if (err && (err.code === '23505' || /unique/i.test(String(err.message || '')))) {
          alreadySaved.push({
            id: null, name: r.name, address: r.address, phone: r.phone,
            email: r.email, website: r.website, createdAt: null,
          });
          continue;
        }
        throw err;
      }
    }
    await client.query('COMMIT');
    return {
      savedCount: saved.length,
      alreadySavedCount: alreadySaved.length,
      saved: saved.map((s) => ({
        id: s.id, name: s.name, address: s.address, phone: s.phone,
        email: s.email, website: s.website, createdAt: s.created_at,
      })),
      alreadySaved,
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}


/**
 * Delete saved leads by id (owner-scoped). Activities/appointments cascade via FK.
 * @returns {{ deletedCount: number, deletedIds: string[] }}
 */
async function deleteSavedLead(userId, leadId) {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockUserForUpdate(client, userId);
    const { rows } = await client.query(
      `DELETE FROM saved_leads
       WHERE user_id = $1 AND id = $2
       RETURNING id`,
      [userId, leadId]
    );
    await client.query('COMMIT');
    if (!rows[0]) return { deleted: false };
    return { deleted: true, id: rows[0].id };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

async function deleteSavedLeads(userId, leadIds) {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockUserForUpdate(client, userId);
    const ids = Array.from(new Set((leadIds || []).filter(Boolean))).slice(0, 500);
    if (!ids.length) {
      await client.query('ROLLBACK');
      return { deletedCount: 0, deletedIds: [] };
    }
    const { rows } = await client.query(
      `DELETE FROM saved_leads
       WHERE user_id = $1 AND id = ANY($2::uuid[])
       RETURNING id`,
      [userId, ids]
    );
    await client.query('COMMIT');
    const deletedIds = rows.map((r) => r.id);
    return { deletedCount: deletedIds.length, deletedIds };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Delete all saved leads for the user.
 */
async function deleteAllSavedLeads(userId) {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockUserForUpdate(client, userId);
    const { rows } = await client.query(
      `DELETE FROM saved_leads WHERE user_id = $1 RETURNING id`,
      [userId]
    );
    await client.query('COMMIT');
    return { deletedCount: rows.length, deletedIds: rows.map((r) => r.id) };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Delete searches owned by user. Refuses if any target is still running.
 * search_results cascade; saved_leads.origin_search_id is SET NULL.
 */
async function deleteSearches(userId, searchIds) {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockUserForUpdate(client, userId);
    const ids = Array.from(new Set((searchIds || []).filter(Boolean))).slice(0, 500);
    if (!ids.length) {
      await client.query('ROLLBACK');
      return { deletedCount: 0, deletedIds: [], skippedRunning: [] };
    }
    const st = await client.query(
      `SELECT id, status FROM searches WHERE user_id = $1 AND id = ANY($2::uuid[]) FOR UPDATE`,
      [userId, ids]
    );
    const running = st.rows.filter((r) => r.status === 'running').map((r) => r.id);
    const deletable = st.rows.filter((r) => r.status !== 'running').map((r) => r.id);
    if (!deletable.length) {
      await client.query('ROLLBACK');
      return { deletedCount: 0, deletedIds: [], skippedRunning: running };
    }
    // Clear activeRuns for any (should not be running if deletable)
    for (const sid of deletable) {
      try { activeRuns.delete(String(sid)); } catch (_) {}
    }
    const { rows } = await client.query(
      `DELETE FROM searches WHERE user_id = $1 AND id = ANY($2::uuid[]) AND status <> 'running' RETURNING id`,
      [userId, deletable]
    );
    await client.query('COMMIT');
    return {
      deletedCount: rows.length,
      deletedIds: rows.map((r) => r.id),
      skippedRunning: running,
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Delete all non-running searches for the user.
 */
async function deleteAllSearches(userId) {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockUserForUpdate(client, userId);
    const running = await client.query(
      `SELECT id FROM searches WHERE user_id = $1 AND status = 'running' FOR UPDATE`,
      [userId]
    );
    const skippedRunning = running.rows.map((r) => r.id);
    const { rows } = await client.query(
      `DELETE FROM searches WHERE user_id = $1 AND status <> 'running' RETURNING id`,
      [userId]
    );
    await client.query('COMMIT');
    return {
      deletedCount: rows.length,
      deletedIds: rows.map((r) => r.id),
      skippedRunning,
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  startSearch,
  cancelSearch,
  getSearchStatus,
  getSearchDiagnostics,
  buildSearchDiagnostics,
  safeProviderDiagnostic,
  runAndPersist,
  listSearches,
  getSearchResults,
  dashboardStats,
  listSavedLeads,
  getSavedLead,
  updateSavedLead,
  CRM_STATUSES,
  CRM_NOTES_MAX,
  isValidCrmStatus,
  saveLeadsFromResults,
  deleteSavedLead,
  deleteSavedLeads,
  deleteAllSavedLeads,
  deleteSearches,
  deleteAllSearches,
  recoverAbandonedSearches,
  FREE_SEARCH_HOLD_MINUTES,
  activeRuns,
  markPendingProvidersCancelled,
  mapProviderUiStatus,
  startHoldRenewal,
  updateProviderProgress,
};
