/** Real PostgreSQL tests for TomTom pending intervention and its three ledgers. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { shouldRunDbIntegration, assertSafeTestDatabase } = require('./helpers/testDbGuard');
const RUN = shouldRunDbIntegration();

describe('TomTom intervention PostgreSQL', { skip: !RUN }, () => {
  let pool;
  let planId;
  const users = [];
  const searches = [];
  let globalSnapshot = null;

  async function fixture({ deferredIntervention = false } = {}) {
    const { rows: usersRows } = await pool.query(
      `INSERT INTO users (email,email_normalized,password_hash,name)
       VALUES ($1,$1,'x','TomTom intervention test') RETURNING id`,
      [`tomtom-int-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`]
    );
    const userId = usersRows[0].id;
    users.push(userId);
    const startsAt = new Date(Date.now() - 2 * 86400000);
    const endsAt = new Date(Date.now() + 28 * 86400000);
    await pool.query(
      `INSERT INTO subscriptions (user_id,plan_id,status,starts_at,ends_at,period_days)
       VALUES ($1,$2,'active',$3,$4,30)`,
      [userId, planId, startsAt.toISOString(), endsAt.toISOString()]
    );
    const { rows: searchRows } = await pool.query(
      `INSERT INTO searches (user_id,query,location,status) VALUES ($1,'q','loc','running') RETURNING id`, [userId]
    );
    const searchId = searchRows[0].id;
    searches.push(searchId);
    const subscriptionService = require('../src/services/subscriptionService');
    const sub = await subscriptionService.getActiveSubscription(userId);
    const period = subscriptionService.resolvePeriodWindow(sub);
    const quota = require('../src/services/searchQuotaService');
    const usageService = require('../src/services/providerUsageService');
    const quotaService = require('../src/services/quotaService');
    const client = await pool.connect();
    let commercial;
    let global;
    let financial;
    try {
      await client.query('BEGIN');
      commercial = await quota.reserveSearchQuota(client, { userId, searchId, requestedLimit: 100 });
      assert.equal(commercial.ok, true);
      global = await usageService.reserveGlobalTomTomCalls(1, {
        searchId, userId, idempotencyKey: `int-global-reserve:${searchId}`, client,
      });
      assert.equal(global.ok, true);
    const globalBefore = await client.query(
      `SELECT calls_used,calls_reserved FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`, [global.periodStart]
    );
      financial = await usageService.reserve({
        userId, providerCode: 'tomtom', periodStart: period.periodStart, periodEnd: period.periodEnd,
        results: 100, apiCalls: 1, searchId,
        idempotencyKey: `reserve:${userId}:${searchId}:tomtom`,
        limits: { maxResults: null, maxCostMicroUsd: null, maxApiCalls: null }, client,
      });
      assert.equal(financial.ok, true);
      const reserve = { ...financial, periodStart: period.periodStart, periodEnd: period.periodEnd, global };
      await client.query('COMMIT');
      await quotaService.persistTomTomIntent({ userId, searchId, reservation: reserve, commercialHold: true });
      return { userId, searchId, period, reserve, global,
        globalUsedBefore: Number(globalBefore.rows[0].calls_used),
        globalReservedBefore: Number(globalBefore.rows[0].calls_reserved) };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); }
  }

  async function freeFixture() {
    const { rows: userRows } = await pool.query(
      `INSERT INTO users (email,email_normalized,password_hash,name)
       VALUES ($1,$1,'x','TomTom Free test') RETURNING id`,
      [`tomtom-free-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`]
    );
    const userId = userRows[0].id;
    users.push(userId);
    const { rows: searchRows } = await pool.query(
      `INSERT INTO searches (user_id,query,location,status) VALUES ($1,'free','loc','running') RETURNING id`,
      [userId]
    );
    const searchId = searchRows[0].id;
    searches.push(searchId);
    const commercialService = require('../src/services/searchQuotaService');
    const usageService = require('../src/services/providerUsageService');
    const quotaService = require('../src/services/quotaService');
    const client = await pool.connect();
    let commercial;
    let global;
    try {
      await client.query('BEGIN');
      commercial = await commercialService.reserveSearchQuota(client, { userId, searchId, requestedLimit: 100 });
      assert.equal(commercial.ok, true);
      assert.equal(commercial.quotaType, 'free');
      global = await usageService.reserveGlobalTomTomCalls(1, {
        searchId, userId, idempotencyKey: `int-free-global:${searchId}`, client,
      });
      assert.equal(global.ok, true);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); }
    await quotaService.persistTomTomIntent({
      userId, searchId, reservation: { trial: true, global }, commercialHold: true,
    });
    return { userId, searchId, commercial, global };
  }

  async function makeOrphan(f, mutate = null) {
    await pool.query(`DELETE FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]);
    if (mutate) await mutate(f);
    await pool.query(
      `UPDATE search_quota_holds SET status='held',hold_expires_at=NOW()-INTERVAL '1 minute',updated_at=NOW()-INTERVAL '3 minutes'
       WHERE search_id=$1`, [f.searchId]
    );
    await pool.query(
      `UPDATE searches SET
         providers_used=$3::jsonb,
         filters=$4::jsonb
       WHERE id=$1 AND user_id=$2`,
      [f.searchId, f.userId,
        JSON.stringify([{ code: 'tomtom', status: 'running', metrics: { apiCalls: 0 } }]),
        JSON.stringify({
          quotaMode: 'paid', allowedProviders: ['tomtom'],
          reservations: [{ code: 'tomtom', reserve: f.reserve }],
          globalTomTom: f.global,
        })]
    );
  }

  async function makeSearch(userId, query = 'mark-pending') {
    const { rows } = await pool.query(
      `INSERT INTO searches (user_id,query,location,status) VALUES ($1,$2,'loc','running') RETURNING id`,
      [userId, `${query}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`]
    );
    searches.push(rows[0].id);
    return rows[0].id;
  }

  function unverifiedReservation(f) {
    return {
      periodStart: f.period.periodStart,
      periodEnd: f.period.periodEnd,
      reservedResults: f.reserve.reservedResults,
      reservedCostMicroUsd: f.reserve.reservedCostMicroUsd,
      reservedApiCalls: f.reserve.reservedApiCalls,
      unitCostMicroUsd: f.reserve.unitCostMicroUsd,
      fixedExecutionCostMicroUsd: f.reserve.fixedExecutionCostMicroUsd,
      includeFixedCost: f.reserve.includeFixedCost,
      pricingVersion: f.reserve.pricingVersion,
      global: { unlimited: true, reservedCalls: 1 },
    };
  }

  function unverifiedMetrics(externalRunId = null) {
    return {
      ...(externalRunId ? { externalRunId } : { unknownRemote: true, allowMissingId: true }),
      financialIdentity: 'unverified',
      financialIdentityReason: 'original financial event is unavailable',
      globalIdentity: 'not_applicable',
      reason: 'tomtom_identity_unverified',
    };
  }

  before(async () => {
    assertSafeTestDatabase();
    pool = require('../src/db/pool').getPool();
    await require('./helpers/applyMigrationsOnce').applyMigrationsOnce(pool);
    const periodStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    const { rows: globalRows } = await pool.query(
      `SELECT calls_used,calls_reserved FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`, [periodStart]
    );
    globalSnapshot = { periodStart, row: globalRows[0] || null };
    const { rows } = await pool.query(`SELECT id FROM plans WHERE LOWER(name)='pro' LIMIT 1`);
    planId = rows[0] && rows[0].id;
    assert.ok(planId);
  });

  after(async () => {
    if (!pool || !searches.length) return;
    await pool.query(`DELETE FROM tomtom_intervention_events WHERE pending_remote_id IN (SELECT id FROM pending_remote_executions WHERE search_id=ANY($1::uuid[]))`, [searches]);
    await pool.query(`DELETE FROM pending_remote_executions WHERE search_id=ANY($1::uuid[])`, [searches]);
    await pool.query(`DELETE FROM provider_usage_events WHERE search_id=ANY($1::uuid[])`, [searches]);
    await pool.query(`DELETE FROM provider_global_usage_events WHERE search_id=ANY($1::uuid[])`, [searches]);
    await pool.query(`DELETE FROM search_quota_holds WHERE search_id=ANY($1::uuid[])`, [searches]);
    await pool.query(`DELETE FROM provider_usage WHERE user_id=ANY($1::uuid[])`, [users]);
    await pool.query(`DELETE FROM searches WHERE id=ANY($1::uuid[])`, [searches]);
    await pool.query(`DELETE FROM subscriptions WHERE user_id=ANY($1::uuid[])`, [users]);
    await pool.query(`DELETE FROM users WHERE id=ANY($1::uuid[])`, [users]);
    if (globalSnapshot.row) {
      await pool.query(`UPDATE provider_global_usage SET calls_used=$2,calls_reserved=$3 WHERE provider_code='tomtom' AND period_start=$1`,
        [globalSnapshot.periodStart, globalSnapshot.row.calls_used, globalSnapshot.row.calls_reserved]);
    } else {
      await pool.query(`DELETE FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`, [globalSnapshot.periodStart]);
    }
  });

  it('confirmation commits commercial, per-user provider, and global ledgers exactly once', async () => {
    const f = await fixture();
    const service = require('../src/services/tomtomInterventionService');
    const { rows: pending } = await pool.query(`SELECT id FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]);
    const resolution = {
      action: 'confirm_sent', evidenceType: 'provider_confirmation',
      evidence: 'Provider support confirmed this request completed with no returned records.',
      actualResults: 0, actualCostMicroUsd: '0',
    };
    const [a, b] = await Promise.all([
      service.resolveTomTomIntervention({ id: pending[0].id, actorUserId: f.userId, input: resolution }),
      service.resolveTomTomIntervention({ id: pending[0].id, actorUserId: f.userId, input: resolution }),
    ]);
    assert.equal(a.ok && b.ok, true);
    const { rows: holdRows } = await pool.query(`SELECT status FROM search_quota_holds WHERE search_id=$1`, [f.searchId]);
    assert.equal(holdRows[0].status, 'committed');
    const { rows: providerRows } = await pool.query(`SELECT results_reserved,api_calls_reserved,api_calls_used FROM provider_usage WHERE user_id=$1 AND provider_code='tomtom' AND period_start=$2`, [f.userId, f.period.periodStart]);
    assert.equal(Number(providerRows[0].results_reserved), 0);
    assert.equal(Number(providerRows[0].api_calls_reserved), 0);
    assert.equal(Number(providerRows[0].api_calls_used), 1);
    const { rows: globalRows } = await pool.query(`SELECT calls_reserved,calls_used FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`, [f.reserve.global.periodStart]);
    assert.equal(Number(globalRows[0].calls_reserved), f.globalReservedBefore - Number(f.reserve.global.reservedCalls || 0));
    assert.equal(Number(globalRows[0].calls_used), f.globalUsedBefore + 1);
    const { rows: audit } = await pool.query(`SELECT action,actor_user_id,evidence,new_status FROM tomtom_intervention_events WHERE pending_remote_id=$1`, [pending[0].id]);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].action, 'confirm_sent');
    assert.equal(String(audit[0].actor_user_id), String(f.userId));
    assert.equal(audit[0].new_status, 'resolved');
  });

  it('rejects release without evidence and releases all reservations transactionally with evidence', async () => {
    const f = await fixture();
    const service = require('../src/services/tomtomInterventionService');
    const { rows: pending } = await pool.query(`SELECT id FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]);
    await assert.rejects(
      service.resolveTomTomIntervention({ id: pending[0].id, actorUserId: f.userId, input: { action: 'confirm_not_sent' } }),
      { code: 'INTERVENTION_EVIDENCE_REQUIRED' }
    );
    await service.resolveTomTomIntervention({
      id: pending[0].id, actorUserId: f.userId,
      input: {
        action: 'confirm_not_sent', evidenceType: 'request_trace',
        evidence: 'Gateway trace proves the external HTTP request was never issued.',
      },
    });
    const { rows: holdRows } = await pool.query(`SELECT status FROM search_quota_holds WHERE search_id=$1`, [f.searchId]);
    assert.equal(holdRows[0].status, 'released');
    const { rows: providerRows } = await pool.query(`SELECT results_reserved,api_calls_reserved,api_calls_used FROM provider_usage WHERE user_id=$1 AND provider_code='tomtom' AND period_start=$2`, [f.userId, f.period.periodStart]);
    assert.equal(Number(providerRows[0].results_reserved), 0);
    assert.equal(Number(providerRows[0].api_calls_reserved), 0);
    assert.equal(Number(providerRows[0].api_calls_used), 0);
    const { rows: globalRows } = await pool.query(`SELECT calls_reserved,calls_used FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`, [f.reserve.global.periodStart]);
    assert.equal(Number(globalRows[0].calls_reserved), f.globalReservedBefore - Number(f.reserve.global.reservedCalls || 0));
    assert.equal(Number(globalRows[0].calls_used), f.globalUsedBefore);
  });

  it('persists TomTom intent before send and never claims it for polling', async () => {
    const f = await fixture();
    const { rows } = await pool.query(
      `SELECT id,status FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
    );
    assert.equal(rows[0].status, 'intervention');
    const initialMetadata = await pool.query(`SELECT metadata FROM pending_remote_executions WHERE id=$1`, [rows[0].id]);
    assert.equal(initialMetadata.rows[0].metadata.requestSent, false);
    await require('../src/services/quotaService').markTomTomRequestSent(f.userId, f.searchId);
    const metadata = await pool.query(`SELECT metadata FROM pending_remote_executions WHERE id=$1`, [rows[0].id]);
    assert.equal(metadata.rows[0].metadata.requestSent, true);
    const acquired = await require('../src/services/pendingRemoteReconciler').acquireBatch();
    assert.equal(acquired.some((r) => String(r.id) === String(rows[0].id)), false);
    const state = await pool.query(
      `SELECT status FROM pending_remote_executions WHERE id=$1`, [rows[0].id]
    );
    assert.equal(state.rows[0].status, 'intervention');
    const commercial = await pool.query(`SELECT status FROM search_quota_holds WHERE search_id=$1`, [f.searchId]);
    assert.equal(commercial.rows[0].status, 'pending_remote');
    const financial = await pool.query(
      `SELECT api_calls_reserved,api_calls_used FROM provider_usage WHERE user_id=$1 AND provider_code='tomtom' AND period_start=$2`,
      [f.userId, f.period.periodStart]
    );
    assert.equal(Number(financial.rows[0].api_calls_reserved), 1);
    assert.equal(Number(financial.rows[0].api_calls_used), 0);
    await require('../src/services/tomtomInterventionService').resolveTomTomIntervention({
      id: rows[0].id, actorUserId: f.userId,
      input: {
        action: 'confirm_not_sent', evidenceType: 'request_trace',
        evidence: 'Test harness records that this test request was not issued.',
      },
    });
  });

  it('recovers the exact financial period and amounts from the original reserve event', async () => {
    const f = await fixture();
    await makeOrphan(f);
    const recovered = await require('../src/services/searchQuotaService').recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    assert.ok(recovered.held >= 1);
    const { rows } = await pool.query(
      `SELECT period_start,reserved_results,reserved_cost_micro_usd,reserved_api_calls,metadata
       FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
    );
    assert.equal(new Date(rows[0].period_start).getTime(), new Date(f.period.periodStart).getTime());
    assert.equal(Number(rows[0].reserved_results), Number(f.reserve.reservedResults));
    assert.equal(String(rows[0].reserved_cost_micro_usd), String(f.reserve.reservedCostMicroUsd));
    assert.equal(Number(rows[0].reserved_api_calls), Number(f.reserve.reservedApiCalls));
    assert.equal(rows[0].metadata.financial_identity, 'verified');
    const events = await pool.query(
      `SELECT COUNT(*)::int AS count FROM provider_usage_events
       WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom' AND event_type='reserve'`,
      [f.userId, f.searchId]
    );
    assert.equal(Number(events.rows[0].count), 1);
    const usage = await pool.query(
      `SELECT results_reserved,cost_micro_usd_reserved,api_calls_reserved FROM provider_usage
       WHERE user_id=$1 AND provider_code='tomtom' AND period_start=$2`, [f.userId, f.period.periodStart]
    );
    assert.equal(Number(usage.rows[0].results_reserved), Number(f.reserve.reservedResults));
    assert.equal(String(usage.rows[0].cost_micro_usd_reserved), String(f.reserve.reservedCostMicroUsd));
    assert.equal(Number(usage.rows[0].api_calls_reserved), Number(f.reserve.reservedApiCalls));
  });

  it('keeps financial and global holds protected when the original finance event is missing', async () => {
    const f = await fixture();
    await makeOrphan(f, async () => {
      await pool.query(`DELETE FROM provider_usage_events WHERE idempotency_key=$1`, [f.reserve.idempotencyKey]);
    });
    const recovered = await require('../src/services/searchQuotaService').recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    assert.ok(recovered.held >= 1);
    const { rows } = await pool.query(
      `SELECT id,status,period_start,reserved_results,reserved_cost_micro_usd,reserved_api_calls,metadata
       FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
    );
    assert.equal(rows[0].status, 'intervention');
    assert.equal(rows[0].period_start, null);
    assert.equal(rows[0].reserved_results, null);
    assert.equal(rows[0].reserved_cost_micro_usd, null);
    assert.equal(rows[0].reserved_api_calls, null);
    assert.equal(rows[0].metadata.financial_identity, 'unverified');
    await assert.rejects(
      require('../src/services/tomtomInterventionService').resolveTomTomIntervention({
        id: rows[0].id, actorUserId: f.userId,
        input: { action: 'confirm_not_sent', evidenceType: 'request_trace', evidence: 'External trace proves request was not sent.' },
      }),
      { code: 'TOMTOM_FINANCIAL_IDENTITY_UNVERIFIED' }
    );
    await assert.rejects(
      require('../src/services/quotaService').resolveTomTomNotSent({
        userId: f.userId, searchId: f.searchId,
        reservation: { trial: true, global: f.global }, commercialHold: true,
      }),
      { code: 'TOMTOM_FINANCIAL_IDENTITY_UNVERIFIED' }
    );
    const financial = await pool.query(
      `SELECT results_reserved,cost_micro_usd_reserved,api_calls_reserved FROM provider_usage
       WHERE user_id=$1 AND provider_code='tomtom' AND period_start=$2`, [f.userId, f.period.periodStart]
    );
    assert.equal(Number(financial.rows[0].results_reserved), Number(f.reserve.reservedResults));
    assert.equal(String(financial.rows[0].cost_micro_usd_reserved), String(f.reserve.reservedCostMicroUsd));
    assert.equal(Number(financial.rows[0].api_calls_reserved), Number(f.reserve.reservedApiCalls));
    const global = await pool.query(
      `SELECT calls_reserved,calls_used FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`,
      [f.global.periodStart]
    );
    assert.equal(Number(global.rows[0].calls_reserved), f.globalReservedBefore);
    const commercial = await pool.query(`SELECT status FROM search_quota_holds WHERE search_id=$1`, [f.searchId]);
    assert.equal(commercial.rows[0].status, 'pending_remote');
    const marked = await pool.query(`SELECT status,last_error FROM pending_remote_executions WHERE id=$1`, [rows[0].id]);
    assert.equal(marked.rows[0].status, 'intervention');
    assert.match(marked.rows[0].last_error, /financial_identity/);
  });

  it('rejects a reserve event for a different provider instead of associating it', async () => {
    const f = await fixture();
    await makeOrphan(f, async () => {
      await pool.query(`UPDATE provider_usage_events SET provider_code='dataforseo' WHERE idempotency_key=$1`, [f.reserve.idempotencyKey]);
    });
    const recovered = await require('../src/services/searchQuotaService').recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    assert.ok(recovered.held >= 1);
    const { rows } = await pool.query(
      `SELECT id,period_start,reserved_results,metadata FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`,
      [f.searchId]
    );
    assert.equal(rows[0].period_start, null);
    assert.equal(rows[0].reserved_results, null);
    assert.equal(rows[0].metadata.financial_identity, 'unverified');
    await assert.rejects(
      require('../src/services/tomtomInterventionService').resolveTomTomIntervention({
        id: rows[0].id, actorUserId: f.userId,
        input: { action: 'confirm_not_sent', evidenceType: 'request_trace', evidence: 'Provider mismatch must block release.' },
      }),
      { code: 'TOMTOM_FINANCIAL_IDENTITY_UNVERIFIED' }
    );
    const financial = await pool.query(
      `SELECT api_calls_reserved FROM provider_usage WHERE user_id=$1 AND provider_code='tomtom' AND period_start=$2`,
      [f.userId, f.period.periodStart]
    );
    assert.equal(Number(financial.rows[0].api_calls_reserved), Number(f.reserve.reservedApiCalls));
  });

  it('keeps the intervention unresolved when the saved financial amount conflicts with its event', async () => {
    const f = await fixture();
    f.reserve.reservedCostMicroUsd = String(BigInt(f.reserve.reservedCostMicroUsd) + 1n);
    await makeOrphan(f);
    const recovered = await require('../src/services/searchQuotaService').recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    assert.ok(recovered.held >= 1);
    const { rows } = await pool.query(
      `SELECT id,status,period_start,reserved_results,reserved_cost_micro_usd,metadata
       FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
    );
    assert.equal(rows[0].status, 'intervention');
    assert.equal(rows[0].period_start, null);
    assert.equal(rows[0].reserved_results, null);
    assert.equal(rows[0].reserved_cost_micro_usd, null);
    assert.equal(rows[0].metadata.financial_identity, 'unverified');
    assert.match(rows[0].metadata.financial_identity_reason, /snapshot_mismatch/);
    await assert.rejects(
      require('../src/services/tomtomInterventionService').resolveTomTomIntervention({
        id: rows[0].id, actorUserId: f.userId,
        input: { action: 'confirm_not_sent', evidenceType: 'request_trace', evidence: 'Cost snapshot mismatch must block release.' },
      }),
      { code: 'TOMTOM_FINANCIAL_IDENTITY_UNVERIFIED' }
    );
    const financial = await pool.query(
      `SELECT results_reserved,cost_micro_usd_reserved,api_calls_reserved FROM provider_usage
       WHERE user_id=$1 AND provider_code='tomtom' AND period_start=$2`, [f.userId, f.period.periodStart]
    );
    assert.equal(Number(financial.rows[0].results_reserved), Number(f.reserve.reservedResults));
    assert.equal(String(financial.rows[0].cost_micro_usd_reserved), String(BigInt(f.reserve.reservedCostMicroUsd) - 1n));
    assert.equal(Number(financial.rows[0].api_calls_reserved), Number(f.reserve.reservedApiCalls));
  });

  it('rejects unverified financial identity when period_start is populated', async () => {
    const f = await fixture();
    const { rows } = await pool.query(
      `SELECT id FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
    );
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assert.rejects(client.query(
        `UPDATE pending_remote_executions
         SET metadata=metadata || '{"financial_identity":"unverified"}'::jsonb,
             status='intervention',period_start=$2,
             reserved_results=NULL,reserved_cost_micro_usd=NULL,reserved_api_calls=NULL
         WHERE id=$1`, [rows[0].id, f.period.periodStart]
      ), (err) => err.code === '23514' && err.constraint === 'pending_remote_period_identity_check');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('accepts unverified financial identity only with a null period and null amounts', async () => {
    const f = await fixture();
    const { rows } = await pool.query(
      `SELECT id FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
    );
    const updated = await pool.query(
      `UPDATE pending_remote_executions
       SET metadata=metadata || '{"financial_identity":"unverified"}'::jsonb,
           status='intervention',period_start=NULL,
           reserved_results=NULL,reserved_cost_micro_usd=NULL,reserved_api_calls=NULL
       WHERE id=$1
       RETURNING status,period_start,reserved_results,reserved_cost_micro_usd,reserved_api_calls`, [rows[0].id]
    );
    assert.equal(updated.rows[0].status, 'intervention');
    assert.equal(updated.rows[0].period_start, null);
    assert.equal(updated.rows[0].reserved_results, null);
    assert.equal(updated.rows[0].reserved_cost_micro_usd, null);
    assert.equal(updated.rows[0].reserved_api_calls, null);
  });

  it('rejects verified financial identity without a period', async () => {
    const f = await fixture();
    const { rows } = await pool.query(
      `SELECT id FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
    );
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assert.rejects(client.query(
        `UPDATE pending_remote_executions
         SET metadata=metadata || '{"financial_identity":"verified"}'::jsonb,
             period_start=NULL,reserved_results=100,reserved_cost_micro_usd=0,reserved_api_calls=1
         WHERE id=$1`, [rows[0].id]
      ), (err) => err.code === '23514' && err.constraint === 'pending_remote_period_identity_check');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('requires a financial period for other remote providers', async () => {
    const f = await fixture();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assert.rejects(client.query(
        `INSERT INTO pending_remote_executions (
           user_id,search_id,provider_code,status,external_run_id,period_start,
           reserved_results,reserved_cost_micro_usd,reserved_api_calls,metadata
         ) VALUES ($1,$2,'dataforseo','pending','task-test',NULL,700,0,1,'{}'::jsonb)`,
        [f.userId, f.searchId]
      ), (err) => err.code === '23514' && err.constraint === 'pending_remote_period_identity_check');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('persists null financial identity fields when markPendingRemote receives an unverified period', async () => {
    const f = await fixture();
    const { rows: searchRows } = await pool.query(
      `INSERT INTO searches (user_id,query,location,status) VALUES ($1,'unverified','loc','running') RETURNING id`,
      [f.userId]
    );
    const searchId = searchRows[0].id;
    searches.push(searchId);
    await require('../src/services/quotaService').markPendingRemote(f.userId, searchId, 'tomtom', {
      periodStart: '2026-12-03T00:00:00.000Z',
      reservedResults: 100,
      reservedCostMicroUsd: '2500',
      reservedApiCalls: 1,
      global: { unlimited: true, reservedCalls: 1 },
    }, {
      unknownRemote: true,
      allowMissingId: true,
      financialIdentity: 'unverified',
      financialIdentityReason: 'test identity is unverified',
      globalIdentity: 'not_applicable',
    });
    const { rows } = await pool.query(
      `SELECT status,period_start,reserved_results,reserved_cost_micro_usd,reserved_api_calls,metadata
       FROM pending_remote_executions WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom'`,
      [f.userId, searchId]
    );
    assert.equal(rows[0].status, 'intervention');
    assert.equal(rows[0].period_start, null);
    assert.equal(rows[0].reserved_results, null);
    assert.equal(rows[0].reserved_cost_micro_usd, null);
    assert.equal(rows[0].reserved_api_calls, null);
    assert.equal(rows[0].metadata.financial_identity, 'unverified');
  });

  it('persists first unverified call with an external run ID as an intervention', async () => {
    const f = await fixture();
    const searchId = await makeSearch(f.userId, 'unverified-first');
    const service = require('../src/services/quotaService');
    const result = await service.markPendingRemote(
      f.userId, searchId, 'tomtom', unverifiedReservation(f), unverifiedMetrics(`task-${searchId}`)
    );
    assert.equal(result.status, 'intervention');
    const { rows } = await pool.query(
      `SELECT status,external_run_id,period_start,reserved_results,reserved_cost_micro_usd,
              reserved_api_calls,metadata
       FROM pending_remote_executions WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom'`,
      [f.userId, searchId]
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'intervention');
    assert.equal(rows[0].external_run_id, `task-${searchId}`);
    assert.equal(rows[0].period_start, null);
    assert.equal(rows[0].reserved_results, null);
    assert.equal(rows[0].reserved_cost_micro_usd, null);
    assert.equal(rows[0].reserved_api_calls, null);
    assert.equal(rows[0].metadata.financial_identity, 'unverified');
  });

  it('retries the same unverified call idempotently without changing intervention details', async () => {
    const f = await fixture();
    const searchId = await makeSearch(f.userId, 'unverified-retry');
    const service = require('../src/services/quotaService');
    const reservation = unverifiedReservation(f);
    const metrics = unverifiedMetrics(`task-${searchId}`);
    const first = await service.markPendingRemote(f.userId, searchId, 'tomtom', reservation, metrics);
    const sentinelTime = new Date('2026-12-03T12:34:56.000Z');
    await pool.query(
      `UPDATE pending_remote_executions SET last_error='financial-review-required',next_attempt_at=$2
       WHERE user_id=$1 AND search_id=$3 AND provider_code='tomtom'`, [f.userId, sentinelTime, searchId]
    );

    const retry = await service.markPendingRemote(f.userId, searchId, 'tomtom', reservation, metrics);
    assert.equal(retry.id, first.id);
    assert.equal(retry.status, 'intervention');
    const { rows } = await pool.query(
      `SELECT status,external_run_id,period_start,reserved_results,reserved_cost_micro_usd,
              reserved_api_calls,last_error,next_attempt_at,metadata
       FROM pending_remote_executions WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom'`,
      [f.userId, searchId]
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'intervention');
    assert.equal(rows[0].external_run_id, `task-${searchId}`);
    assert.equal(rows[0].period_start, null);
    assert.equal(rows[0].reserved_results, null);
    assert.equal(rows[0].reserved_cost_micro_usd, null);
    assert.equal(rows[0].reserved_api_calls, null);
    assert.equal(rows[0].last_error, 'financial-review-required');
    assert.equal(new Date(rows[0].next_attempt_at).getTime(), sentinelTime.getTime());
    assert.equal(rows[0].metadata.financial_identity, 'unverified');
    assert.equal(rows[0].metadata.financial_identity_reason, 'original financial event is unavailable');
    const events = await pool.query(
      `SELECT COUNT(*)::int AS count FROM provider_usage_events WHERE search_id=$1 AND provider_code='tomtom'`,
      [searchId]
    );
    assert.equal(Number(events.rows[0].count), 0);
  });

  it('keeps unverified intervention when a retry first supplies the external run ID', async () => {
    const f = await fixture();
    const searchId = await makeSearch(f.userId, 'unverified-run-id');
    const service = require('../src/services/quotaService');
    const reservation = unverifiedReservation(f);
    const first = await service.markPendingRemote(
      f.userId, searchId, 'tomtom', reservation, unverifiedMetrics()
    );
    assert.equal(first.status, 'intervention');
    const sentinelTime = new Date('2026-12-03T13:45:00.000Z');
    await pool.query(
      `UPDATE pending_remote_executions SET last_error='unverified-awaiting-evidence',next_attempt_at=$2
       WHERE user_id=$1 AND search_id=$3 AND provider_code='tomtom'`, [f.userId, sentinelTime, searchId]
    );

    const retry = await service.markPendingRemote(
      f.userId, searchId, 'tomtom', reservation, unverifiedMetrics(`task-${searchId}`)
    );
    assert.equal(retry.id, first.id);
    assert.equal(retry.status, 'intervention');
    const { rows } = await pool.query(
      `SELECT status,external_run_id,period_start,reserved_results,reserved_cost_micro_usd,
              reserved_api_calls,last_error,next_attempt_at,metadata
       FROM pending_remote_executions WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom'`,
      [f.userId, searchId]
    );
    assert.equal(rows[0].status, 'intervention');
    assert.equal(rows[0].external_run_id, `task-${searchId}`);
    assert.equal(rows[0].period_start, null);
    assert.equal(rows[0].reserved_results, null);
    assert.equal(rows[0].reserved_cost_micro_usd, null);
    assert.equal(rows[0].reserved_api_calls, null);
    assert.equal(rows[0].last_error, 'unverified-awaiting-evidence');
    assert.equal(new Date(rows[0].next_attempt_at).getTime(), sentinelTime.getTime());
    assert.equal(rows[0].metadata.financial_identity, 'unverified');
  });

  it('does not replace a verified pending row with an unverified retry', async () => {
    const f = await fixture();
    const service = require('../src/services/quotaService');
    const searchId = f.searchId;
    const taskId = `verified-task-${searchId}`;
    await pool.query(
      `UPDATE pending_remote_executions SET status='pending'
       WHERE search_id=$1 AND provider_code='tomtom'`, [searchId]
    );
    const pending = await service.markPendingRemote(f.userId, searchId, 'tomtom', f.reserve, {
      externalRunId: taskId,
    });
    assert.equal(pending.status, 'pending');
    await assert.rejects(
      service.markPendingRemote(f.userId, searchId, 'tomtom', unverifiedReservation(f), unverifiedMetrics(taskId)),
      { code: 'PENDING_REMOTE_RESERVATION_CONFLICT' }
    );
    const { rows } = await pool.query(
      `SELECT status,external_run_id,period_start,reserved_results,reserved_cost_micro_usd,
              reserved_api_calls,metadata
       FROM pending_remote_executions WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom'`,
      [f.userId, searchId]
    );
    assert.equal(rows[0].status, 'pending');
    assert.equal(rows[0].external_run_id, taskId);
    assert.equal(rows[0].metadata.financial_identity, 'recorded');
    assert.equal(new Date(rows[0].period_start).getTime(), new Date(f.period.periodStart).getTime());
    assert.equal(Number(rows[0].reserved_results), Number(f.reserve.reservedResults));
    assert.equal(String(rows[0].reserved_cost_micro_usd), String(f.reserve.reservedCostMicroUsd));
    assert.equal(Number(rows[0].reserved_api_calls), Number(f.reserve.reservedApiCalls));
    const events = await pool.query(
      `SELECT event_type,COUNT(*)::int AS count FROM provider_usage_events
       WHERE search_id=$1 AND provider_code='tomtom' GROUP BY event_type`, [searchId]
    );
    assert.deepEqual(events.rows, [{ event_type: 'reserve', count: 1 }]);
  });

  it('keeps a verified TomTom intervention when its external run ID arrives', async () => {
    const f = await fixture();
    const service = require('../src/services/quotaService');
    const taskId = `verified-task-${f.searchId}`;
    const result = await service.markPendingRemote(f.userId, f.searchId, 'tomtom', f.reserve, {
      unknownRemote: true, allowMissingId: true, reason: 'temporary_remote_id_delay',
    });
    assert.equal(result.status, 'intervention');
    const promoted = await service.markPendingRemote(f.userId, f.searchId, 'tomtom', f.reserve, {
      externalRunId: taskId,
    });
    assert.equal(promoted.status, 'intervention');
    const { rows } = await pool.query(
      `SELECT status,external_run_id,period_start,reserved_results,reserved_cost_micro_usd,
              reserved_api_calls,metadata
       FROM pending_remote_executions WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom'`,
      [f.userId, f.searchId]
    );
    assert.equal(rows[0].status, 'intervention');
    assert.equal(rows[0].external_run_id, taskId);
    assert.equal(rows[0].metadata.financial_identity, 'recorded');
    assert.equal(new Date(rows[0].period_start).getTime(), new Date(f.period.periodStart).getTime());
    assert.equal(Number(rows[0].reserved_results), Number(f.reserve.reservedResults));
    assert.equal(String(rows[0].reserved_cost_micro_usd), String(f.reserve.reservedCostMicroUsd));
    assert.equal(Number(rows[0].reserved_api_calls), Number(f.reserve.reservedApiCalls));
  });

  it('resolves a Free not-applicable intent with zero finance fields and releases global quota idempotently', async () => {
    const f = await freeFixture();
    const service = require('../src/services/quotaService');
    const result = await service.resolveTomTomNotSent({
      userId: f.userId, searchId: f.searchId,
      reservation: { trial: true, global: f.global }, commercialHold: true,
    });
    assert.equal(result.released, true);
    const { rows: remote } = await pool.query(
      `SELECT status,period_start,reserved_results,reserved_cost_micro_usd,reserved_api_calls,metadata
       FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
    );
    assert.equal(remote[0].status, 'expired');
    assert.equal(remote[0].period_start, null);
    assert.equal(Number(remote[0].reserved_results), 0);
    assert.equal(String(remote[0].reserved_cost_micro_usd), '0');
    assert.equal(Number(remote[0].reserved_api_calls), 0);
    assert.equal(remote[0].metadata.financial_identity, 'not_applicable');
    const { rows: commercial } = await pool.query(
      `SELECT status FROM search_quota_holds WHERE search_id=$1`, [f.searchId]
    );
    assert.equal(commercial[0].status, 'released');
    const { rows: events } = await pool.query(
      `SELECT event_type,idempotency_key FROM provider_global_usage_events WHERE search_id=$1`, [f.searchId]
    );
    assert.equal(events.filter((event) => event.event_type === 'release').length, 1);
    assert.equal(events.some((event) => event.idempotency_key === `gcommit-trial:${f.userId}:${f.searchId}:tomtom`), false);
    assert.equal(events.some((event) => event.idempotency_key === `grelease-trial:${f.userId}:${f.searchId}:tomtom`), true);
    const replay = await service.resolveTomTomNotSent({
      userId: f.userId, searchId: f.searchId,
      reservation: { trial: true, global: f.global }, commercialHold: true,
    });
    assert.equal(replay.released, false);
    const { rows: eventCount } = await pool.query(
      `SELECT COUNT(*)::int AS count FROM provider_global_usage_events
       WHERE search_id=$1 AND idempotency_key=$2`,
      [f.searchId, `grelease-trial:${f.userId}:${f.searchId}:tomtom`]
    );
    assert.equal(eventCount[0].count, 1);
    const usageService = require('../src/services/providerUsageService');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const releaseReplay = await usageService.releaseGlobalTomTomCalls(
        f.global.periodStart, f.global.reservedCalls,
        { idempotencyKey: `grelease-trial:${f.userId}:${f.searchId}:tomtom`, searchId: f.searchId, userId: f.userId, client }
      );
      assert.equal(releaseReplay.replayed, true);
      const laterCommit = await usageService.commitGlobalTomTomCalls(
        f.global.periodStart, f.global.reservedCalls, 1,
        { idempotencyKey: `gcommit-trial:${f.userId}:${f.searchId}:tomtom`, searchId: f.searchId, userId: f.userId, client }
      );
      assert.equal(laterCommit.replayed, undefined);
      const { rows: commitEvents } = await client.query(
        `SELECT event_type FROM provider_global_usage_events
         WHERE search_id=$1 AND idempotency_key=$2`,
        [f.searchId, `gcommit-trial:${f.userId}:${f.searchId}:tomtom`]
      );
      assert.equal(commitEvents[0].event_type, 'commit');
      await client.query('ROLLBACK');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); }
  });

  it('does not automatically resolve TomTom interventions with unverified financial or global identity', async () => {
    const f = await fixture();
    const pending = await pool.query(
      `SELECT id FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
    );
    await pool.query(
      `UPDATE pending_remote_executions SET status='intervention',period_start=NULL,
         reserved_results=NULL,reserved_cost_micro_usd=NULL,reserved_api_calls=NULL,
         metadata=metadata || '{"financial_identity":"unverified","global_identity":"verified"}'::jsonb
       WHERE id=$1`, [pending.rows[0].id]
    );
    const service = require('../src/services/quotaService');
    const result = await service.resolvePendingRemoteAfterCommit(f.userId, f.searchId, 'tomtom', { results: 3, apiCalls: 1 });
    assert.equal(result.resolved, 0);
    const { rows } = await pool.query(`SELECT status,metadata FROM pending_remote_executions WHERE id=$1`, [pending.rows[0].id]);
    assert.equal(rows[0].status, 'intervention');
    assert.equal(rows[0].metadata.financial_identity, 'unverified');

    const g = await fixture();
    const { rows: globalPending } = await pool.query(
      `SELECT id FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [g.searchId]
    );
    await pool.query(
      `UPDATE pending_remote_executions SET status='intervention',
         metadata=metadata || '{"financial_identity":"recorded","global_identity":"unverified"}'::jsonb
       WHERE id=$1`, [globalPending[0].id]
    );
    const globalResult = await service.resolvePendingRemoteAfterCommit(g.userId, g.searchId, 'tomtom');
    assert.equal(globalResult.resolved, 0);
    const { rows: globalRows } = await pool.query(`SELECT status,metadata FROM pending_remote_executions WHERE id=$1`, [globalPending[0].id]);
    assert.equal(globalRows[0].status, 'intervention');
    assert.equal(globalRows[0].metadata.global_identity, 'unverified');
  });

  it('resolves verified and not-applicable TomTom intents through normal completion', async () => {
    const verified = await fixture();
    const service = require('../src/services/quotaService');
    const verifiedResult = await service.resolvePendingRemoteAfterCommit(
      verified.userId, verified.searchId, 'tomtom', { results: 8, apiCalls: 1 }
    );
    assert.equal(verifiedResult.resolved, 1);
    const { rows: verifiedRows } = await pool.query(
      `SELECT status,metadata FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [verified.searchId]
    );
    assert.equal(verifiedRows[0].status, 'resolved');
    assert.equal(verifiedRows[0].metadata.financial_identity, 'recorded');

    const free = await freeFixture();
    const notApplicableResult = await service.resolvePendingRemoteAfterCommit(free.userId, free.searchId, 'tomtom');
    assert.equal(notApplicableResult.resolved, 1);
    const { rows: freeRows } = await pool.query(
      `SELECT status,period_start,reserved_results,reserved_cost_micro_usd,reserved_api_calls,metadata
       FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [free.searchId]
    );
    assert.equal(freeRows[0].status, 'resolved');
    assert.equal(freeRows[0].period_start, null);
    assert.deepEqual([Number(freeRows[0].reserved_results), String(freeRows[0].reserved_cost_micro_usd), Number(freeRows[0].reserved_api_calls)], [0, '0', 0]);
    assert.equal(freeRows[0].metadata.financial_identity, 'not_applicable');
  });

  it('lists and resolves a verified intervention with external_run_id and marks the sent state', async () => {
    const f = await fixture();
    const quotaService = require('../src/services/quotaService');
    const row = await quotaService.markPendingRemote(f.userId, f.searchId, 'tomtom', f.reserve, {
      unknownRemote: true, allowMissingId: true, reason: 'discover_outcome_unknown',
    });
    const taskId = `discover-${f.searchId}`;
    const retried = await quotaService.markPendingRemote(f.userId, f.searchId, 'tomtom', f.reserve, {
      externalRunId: taskId,
    });
    assert.equal(retried.id, row.id);
    assert.equal(retried.status, 'intervention');
    const interventionService = require('../src/services/tomtomInterventionService');
    const listed = await interventionService.listPendingTomTomInterventions({ limit: 200 });
    assert.equal(listed.some((entry) => String(entry.id) === String(row.id)), true);
    const marked = await quotaService.markTomTomRequestSent(f.userId, f.searchId);
    assert.equal(String(marked.id), String(row.id));
    const { rows: markedRows } = await pool.query(
      `SELECT status,external_run_id,metadata FROM pending_remote_executions WHERE id=$1`, [row.id]
    );
    assert.equal(markedRows[0].status, 'intervention');
    assert.equal(markedRows[0].external_run_id, taskId);
    assert.equal(markedRows[0].metadata.requestSent, true);
    const resolution = await interventionService.resolveTomTomIntervention({
      id: row.id, actorUserId: f.userId,
      input: { action: 'confirm_not_sent', evidenceType: 'request_trace', evidence: 'Test trace confirms the request was not issued.' },
    });
    assert.equal(resolution.status, 'expired');
  });

  it('parks an aged TomTom row with an external ID for admin resolution instead of polling it', async () => {
    const f = await fixture();
    const taskId = `discover-${f.searchId}`;
    await pool.query(
      `UPDATE pending_remote_executions SET status='pending',external_run_id=$2,
         created_at=NOW()-INTERVAL '5 minutes',updated_at=NOW()-INTERVAL '5 minutes'
       WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId, taskId]
    );
    const reconciler = require('../src/services/pendingRemoteReconciler');
    const acquired = await reconciler.acquireBatch();
    assert.equal(acquired.some((row) => row.search_id === f.searchId), false);
    const { rows } = await pool.query(
      `SELECT status,external_run_id FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`,
      [f.searchId]
    );
    assert.equal(rows[0].status, 'intervention');
    assert.equal(rows[0].external_run_id, taskId);
    const listed = await require('../src/services/tomtomInterventionService').listPendingTomTomInterventions({ limit: 200 });
    assert.equal(listed.some((row) => String(row.search_id) === String(f.searchId)), true);
  });

  it('verified retries preserve original financial amounts and ledger events', async () => {
    const f = await fixture();
    const service = require('../src/services/quotaService');
    const taskId = `verified-task-${f.searchId}`;
    const metrics = { externalRunId: taskId };
    const first = await service.markPendingRemote(f.userId, f.searchId, 'tomtom', f.reserve, metrics);
    const retry = await service.markPendingRemote(f.userId, f.searchId, 'tomtom', f.reserve, metrics);
    assert.equal(first.id, retry.id);
    const { rows } = await pool.query(
      `SELECT status,period_start,reserved_results,reserved_cost_micro_usd,reserved_api_calls
       FROM pending_remote_executions WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom'`,
      [f.userId, f.searchId]
    );
    assert.equal(rows[0].status, 'intervention');
    assert.equal(new Date(rows[0].period_start).getTime(), new Date(f.period.periodStart).getTime());
    assert.equal(Number(rows[0].reserved_results), Number(f.reserve.reservedResults));
    assert.equal(String(rows[0].reserved_cost_micro_usd), String(f.reserve.reservedCostMicroUsd));
    assert.equal(Number(rows[0].reserved_api_calls), Number(f.reserve.reservedApiCalls));
    const events = await pool.query(
      `SELECT event_type,COUNT(*)::int AS count FROM provider_usage_events
       WHERE search_id=$1 AND provider_code='tomtom' GROUP BY event_type`, [f.searchId]
    );
    assert.deepEqual(events.rows, [{ event_type: 'reserve', count: 1 }]);
    const { rows: usage } = await pool.query(
      `SELECT results_reserved,cost_micro_usd_reserved,api_calls_reserved FROM provider_usage
       WHERE user_id=$1 AND provider_code='tomtom' AND period_start=$2`, [f.userId, f.period.periodStart]
    );
    assert.equal(Number(usage[0].results_reserved), Number(f.reserve.reservedResults));
    assert.equal(String(usage[0].cost_micro_usd_reserved), String(f.reserve.reservedCostMicroUsd));
    assert.equal(Number(usage[0].api_calls_reserved), Number(f.reserve.reservedApiCalls));
  });

  it('concurrent orphan recoveries create one intervention and no duplicate reserve', async () => {
    const f = await fixture();
    await makeOrphan(f);
    const service = require('../src/services/searchQuotaService');
    await Promise.all([
      service.recoverOrphanedSearchQuotaHolds({ limit: 10000 }),
      service.recoverOrphanedSearchQuotaHolds({ limit: 10000 }),
    ]);
    const remote = await pool.query(
      `SELECT COUNT(*)::int AS count FROM pending_remote_executions
       WHERE search_id=$1 AND provider_code='tomtom' AND status IN ('pending','reconciling','intervention')`, [f.searchId]
    );
    assert.equal(Number(remote.rows[0].count), 1);
    const events = await pool.query(
      `SELECT COUNT(*)::int AS count FROM provider_usage_events
       WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom' AND event_type='reserve'`,
      [f.userId, f.searchId]
    );
    assert.equal(Number(events.rows[0].count), 1);
    const usage = await pool.query(
      `SELECT results_reserved,api_calls_reserved FROM provider_usage WHERE user_id=$1 AND provider_code='tomtom' AND period_start=$2`,
      [f.userId, f.period.periodStart]
    );
    assert.equal(Number(usage.rows[0].results_reserved), Number(f.reserve.reservedResults));
    assert.equal(Number(usage.rows[0].api_calls_reserved), Number(f.reserve.reservedApiCalls));
  });

  it('keeps the reservation protected if the process stops before the sent marker', async () => {
    const f = await fixture();
    const { rows } = await pool.query(
      `SELECT id,status,metadata FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
    );
    assert.equal(rows[0].status, 'intervention');
    assert.equal(rows[0].metadata.requestSent, false);
    const acquired = await require('../src/services/pendingRemoteReconciler').acquireBatch();
    assert.equal(acquired.some((r) => String(r.id) === String(rows[0].id)), false);
    const financial = await pool.query(
      `SELECT api_calls_reserved FROM provider_usage WHERE user_id=$1 AND provider_code='tomtom' AND period_start=$2`,
      [f.userId, f.period.periodStart]
    );
    assert.equal(Number(financial.rows[0].api_calls_reserved), 1);
    const global = await pool.query(
      `SELECT calls_reserved FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`,
      [f.reserve.global.periodStart]
    );
    assert.equal(Number(global.rows[0].calls_reserved), f.globalReservedBefore);
    await require('../src/services/tomtomInterventionService').resolveTomTomIntervention({
      id: rows[0].id, actorUserId: f.userId,
      input: {
        action: 'confirm_not_sent', evidenceType: 'request_trace',
        evidence: 'Test process stopped before invoking the HTTP provider.',
      },
    });
  });

  it('keeps the intent and reservations if persisting the sent marker fails', async () => {
    const f = await fixture();
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 1000000)}`;
    const fn = `test_fail_tomtom_sent_${suffix}`;
    const trigger = `test_fail_tomtom_sent_trigger_${suffix}`;
    await pool.query(`CREATE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.metadata->>'requestSent' = 'true' THEN RAISE EXCEPTION 'injected marker persistence failure'; END IF;
        RETURN NEW;
      END $$`);
    try {
      await pool.query(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON pending_remote_executions FOR EACH ROW EXECUTE FUNCTION public.${fn}()`);
      await assert.rejects(
        require('../src/services/quotaService').markTomTomRequestSent(f.userId, f.searchId),
        /injected marker persistence failure/
      );
      const { rows } = await pool.query(
        `SELECT status,metadata FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
      );
      assert.equal(rows[0].status, 'intervention');
      assert.equal(rows[0].metadata.requestSent, false);
      const financial = await pool.query(
        `SELECT api_calls_reserved FROM provider_usage WHERE user_id=$1 AND provider_code='tomtom' AND period_start=$2`,
        [f.userId, f.period.periodStart]
      );
      assert.equal(Number(financial.rows[0].api_calls_reserved), 1);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON pending_remote_executions`);
      await pool.query(`DROP FUNCTION IF EXISTS public.${fn}()`);
    }
  });

  it('rejects contradictory concurrent resolutions without duplicate ledger events', async () => {
    const f = await fixture();
    const { rows } = await pool.query(
      `SELECT id FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
    );
    const service = require('../src/services/tomtomInterventionService');
    const sent = service.resolveTomTomIntervention({
      id: rows[0].id, actorUserId: f.userId,
      input: { action: 'confirm_sent', evidenceType: 'provider_confirmation', evidence: 'Provider confirmed receipt.', actualResults: 0, actualCostMicroUsd: '0' },
    });
    const notSent = service.resolveTomTomIntervention({
      id: rows[0].id, actorUserId: f.userId,
      input: { action: 'confirm_not_sent', evidenceType: 'request_trace', evidence: 'Gateway proves no request.' },
    });
    const outcomes = await Promise.allSettled([sent, notSent]);
    assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
    const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
    assert.equal(rejected.reason.code, 'INTERVENTION_ALREADY_RESOLVED');
    const { rows: audits } = await pool.query(`SELECT action FROM tomtom_intervention_events WHERE pending_remote_id=$1`, [rows[0].id]);
    assert.equal(audits.length, 1);
    const { rows: financial } = await pool.query(
      `SELECT COUNT(*)::int AS events FROM provider_usage_events WHERE search_id=$1 AND provider_code='tomtom' AND event_type IN ('commit','release')`,
      [f.searchId]
    );
    assert.equal(Number(financial[0].events), 1);
  });

  it('confirmed pre-send cancellation releases all three ledgers in one resolution', async () => {
    const f = await fixture();
    const service = require('../src/services/quotaService');
    const result = await service.resolveTomTomNotSent({
      userId: f.userId, searchId: f.searchId, reservation: f.reserve, commercialHold: true,
    });
    assert.equal(result.released, true);
    const remote = await pool.query(`SELECT status FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]);
    assert.equal(remote.rows[0].status, 'expired');
    const commercial = await pool.query(`SELECT status FROM search_quota_holds WHERE search_id=$1`, [f.searchId]);
    assert.equal(commercial.rows[0].status, 'released');
    const financial = await pool.query(
      `SELECT results_reserved,api_calls_reserved,api_calls_used FROM provider_usage WHERE user_id=$1 AND provider_code='tomtom' AND period_start=$2`,
      [f.userId, f.period.periodStart]
    );
    assert.equal(Number(financial.rows[0].results_reserved), 0);
    assert.equal(Number(financial.rows[0].api_calls_reserved), 0);
    assert.equal(Number(financial.rows[0].api_calls_used), 0);
    const global = await pool.query(
      `SELECT calls_reserved,calls_used FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`,
      [f.reserve.global.periodStart]
    );
    assert.equal(Number(global.rows[0].calls_reserved), f.globalReservedBefore - Number(f.reserve.global.reservedCalls || 0));
    assert.equal(Number(global.rows[0].calls_used), f.globalUsedBefore);
    const replay = await service.resolveTomTomNotSent({
      userId: f.userId, searchId: f.searchId, reservation: f.reserve, commercialHold: true,
    });
    assert.equal(replay.released, false);
  });
});
