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
      `SELECT calls_used FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`, [global.periodStart]
    );
      financial = await usageService.reserve({
        userId, providerCode: 'tomtom', periodStart: period.periodStart, periodEnd: period.periodEnd,
        results: 100, apiCalls: 1, searchId,
        idempotencyKey: `int-provider-reserve:${searchId}`,
        limits: { maxResults: null, maxCostMicroUsd: null, maxApiCalls: null }, client,
      });
      assert.equal(financial.ok, true);
      await quota.markSearchQuotaPendingRemote(client, { userId, searchId });
      const reserve = { ...financial, periodStart: period.periodStart, periodEnd: period.periodEnd, global };
      await quotaService.markPendingRemote(userId, searchId, 'tomtom', reserve, {
        unknownRemote: true, allowMissingId: true, requestSent: true, pendingRemote: true,
        deferredIntervention,
        reason: 'test_timeout_after_send',
      }, { client });
      await client.query('COMMIT');
      return { userId, searchId, period, reserve, globalUsedBefore: Number(globalBefore.rows[0].calls_used) };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); }
  }

  before(async () => {
    assertSafeTestDatabase();
    pool = require('../src/db/pool').getPool();
    await require('./helpers/applyMigrationsOnce').applyMigrationsOnce(pool);
    const { rows } = await pool.query(`SELECT id FROM plans WHERE LOWER(name)='pro' LIMIT 1`);
    planId = rows[0] && rows[0].id;
    assert.ok(planId);
  });

  after(async () => {
    if (!pool || !searches.length) return;
    await pool.query(`DELETE FROM tomtom_intervention_events WHERE pending_remote_id IN (SELECT id FROM pending_remote_executions WHERE search_id=ANY($1::uuid[]))`, [searches]);
    await pool.query(`DELETE FROM pending_remote_executions WHERE search_id=ANY($1::uuid[])`, [searches]);
    await pool.query(`DELETE FROM provider_usage_events WHERE search_id=ANY($1::uuid[])`, [searches]);
    await pool.query(`DELETE FROM search_quota_holds WHERE search_id=ANY($1::uuid[])`, [searches]);
    await pool.query(`DELETE FROM provider_usage WHERE user_id=ANY($1::uuid[])`, [users]);
    await pool.query(`DELETE FROM searches WHERE id=ANY($1::uuid[])`, [searches]);
    await pool.query(`DELETE FROM subscriptions WHERE user_id=ANY($1::uuid[])`, [users]);
    await pool.query(`DELETE FROM users WHERE id=ANY($1::uuid[])`, [users]);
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
    assert.equal(Number(globalRows[0].calls_reserved), 0);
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
    assert.equal(Number(globalRows[0].calls_reserved), 0);
    assert.equal(Number(globalRows[0].calls_used), f.globalUsedBefore);
  });

  it('parks an orphaned TomTom request for intervention without reconciling or releasing it', async () => {
    const f = await fixture({ deferredIntervention: true });
    const { rows } = await pool.query(
      `SELECT id,status FROM pending_remote_executions WHERE search_id=$1 AND provider_code='tomtom'`, [f.searchId]
    );
    assert.equal(rows[0].status, 'pending');
    await pool.query(
      `UPDATE pending_remote_executions SET created_at=NOW()-INTERVAL '3 minutes' WHERE id=$1`, [rows[0].id]
    );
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
});
