/** PostgreSQL integration for commercial search quota. Requires an opted-in *_test database. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { shouldRunDbIntegration, assertSafeTestDatabase } = require('./helpers/testDbGuard');

const RUN = shouldRunDbIntegration();

describe('search quota PG integration', { skip: !RUN }, () => {
  let pool;
  let quota;
  let quotaService;
  let proPlanId;
  const users = [];
  const searches = [];

  async function makeUser({ legacy = false, pro = false, proExpired = false } = {}) {
    const email = `sq-pg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
    const { rows } = legacy
      ? await pool.query(
        `INSERT INTO users (email,email_normalized,password_hash,name,free_search_granted_at)
         VALUES ($1,$2,'x','Quota test',NULL) RETURNING id`, [email, email]
      )
      : await pool.query(
        `INSERT INTO users (email,email_normalized,password_hash,name)
         VALUES ($1,$2,'x','Quota test') RETURNING id`, [email, email]
      );
    const userId = rows[0].id;
    users.push(userId);
    if (pro) {
      const start = new Date(Date.now() - 10 * 86400000);
      const end = new Date(Date.now() + (proExpired ? -10 : 20) * 86400000);
      await pool.query(
        `INSERT INTO subscriptions (user_id,plan_id,status,starts_at,ends_at,period_days)
         VALUES ($1,$2,'active',$3,$4,30)`, [userId, proPlanId, start.toISOString(), end.toISOString()]
      );
    }
    return userId;
  }

  async function makeSearch(userId) {
    const { rows } = await pool.query(
      `INSERT INTO searches (user_id,query,location,status) VALUES ($1,'q','loc','running') RETURNING id`, [userId]
    );
    searches.push(rows[0].id);
    return rows[0].id;
  }

  async function reserve(userId, searchId, requestedLimit) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await quota.reserveSearchQuota(client, { userId, searchId, requestedLimit });
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); }
  }

  async function createDeletedProHold(requestedLimit = 100) {
    const userId = await makeUser({ pro: true });
    const searchId = await makeSearch(userId);
    const reservation = await reserve(userId, searchId, requestedLimit);
    assert.equal(reservation.ok, true);
    assert.equal(reservation.quotaType, 'pro');
    await pool.query(
      `UPDATE searches SET status='failed',providers_used='[]'::jsonb,filters='{}'::jsonb WHERE id=$1`,
      [searchId]
    );
    await pool.query(
      `UPDATE search_quota_holds SET status='pending_remote',hold_expires_at=NULL,
         updated_at=NOW()-INTERVAL '10 minutes' WHERE search_id=$1`, [searchId]
    );
    const { rows } = await pool.query(
      `SELECT id,period_start,period_end,units FROM search_quota_holds WHERE search_id=$1`, [searchId]
    );
    await pool.query(`DELETE FROM searches WHERE id=$1 AND user_id=$2`, [searchId, userId]);
    return { userId, searchId, hold: rows[0] };
  }

  async function makeOpenQuotaIntervention({ userId, searchId, holdId }) {
    const { rows } = await pool.query(
      `INSERT INTO search_quota_recovery_interventions
         (hold_id,user_id,search_id,status,reason)
       VALUES ($1,$2,$3,'open','test_remote_outcome_uncertain') RETURNING id`,
      [holdId, userId, searchId]
    );
    return rows[0].id;
  }

  before(async () => {
    assertSafeTestDatabase();
    const { applyMigrationsOnce } = require('./helpers/applyMigrationsOnce');
    pool = require('../src/db/pool').getPool();
    await applyMigrationsOnce(pool);
    quota = require('../src/services/searchQuotaService');
    quotaService = require('../src/services/quotaService');
    const plan = await pool.query(`SELECT id FROM plans WHERE LOWER(name)='pro' LIMIT 1`);
    proPlanId = plan.rows[0] && plan.rows[0].id;
    assert.ok(proPlanId, 'migration 024 should preserve/configure the Pro plan');
  });

  after(async () => {
    if (!pool || !users.length) return;
    await pool.query(`DELETE FROM search_quota_recovery_interventions WHERE search_id=ANY($1::uuid[])`, [searches]);
    await pool.query(`DELETE FROM tomtom_intervention_events WHERE actor_user_id=ANY($1::uuid[]) OR pending_remote_id IN (SELECT id FROM pending_remote_executions WHERE search_id=ANY($2::uuid[]))`, [users, searches]);
    await pool.query(`DELETE FROM pending_remote_executions WHERE search_id=ANY($1::uuid[])`, [searches]);
    await pool.query(`DELETE FROM provider_usage_events WHERE user_id=ANY($1::uuid[])`, [users]);
    await pool.query(`DELETE FROM provider_usage WHERE user_id=ANY($1::uuid[])`, [users]);
    await pool.query(`DELETE FROM search_quota_holds WHERE user_id=ANY($1::uuid[])`, [users]);
    await pool.query(`DELETE FROM searches WHERE user_id=ANY($1::uuid[])`, [users]);
    await pool.query(`DELETE FROM subscriptions WHERE user_id=ANY($1::uuid[])`, [users]);
    await pool.query(`DELETE FROM users WHERE id=ANY($1::uuid[])`, [users]);
  });

  it('grants exactly five one-time Free units to new accounts and none to legacy accounts', async () => {
    const fresh = await makeUser();
    const legacy = await makeUser({ legacy: true });
    const ids = await Promise.all(Array.from({ length: 6 }, () => makeSearch(fresh)));
    const outcomes = await Promise.all(ids.map((id, i) => reserve(fresh, id, 100)));
    assert.equal(outcomes.filter((x) => x.ok).length, 5);
    assert.equal(outcomes.filter((x) => !x.ok).length, 1);
    const legacySearch = await makeSearch(legacy);
    assert.equal((await reserve(legacy, legacySearch, 100)).ok, false);
    const used = await quota.getQuotaUsage(fresh, 'free');
    assert.equal(used.reserved, 5);
    const view = await quotaService.getClientQuotaView(fresh);
    assert.equal(view.usage.searchesUsed, 0);
    assert.equal(view.usage.searchesReserved, 5);
    assert.equal(view.usage.searchesAvailable, 0);
  });

  it('does not expose internal provider identifiers through public search status or results', async () => {
    const userId = await makeUser();
    const searchId = await makeSearch(userId);
    await pool.query(
      `UPDATE searches SET providers_used=$2::jsonb, error_summary=$3 WHERE id=$1`,
      [searchId, JSON.stringify([
        { code: 'dataforseo', status: 'completed', count: 10 },
        { code: 'tomtom', status: 'no_results', count: 0 },
      ]), 'financial_reconcile_failed:private database error']
    );

    const searchService = require('../src/services/searchService');
    const status = await searchService.getSearchStatus(userId, searchId);
    const results = await searchService.getSearchResults(userId, searchId);
    assert.equal(Object.hasOwn(status, 'providers'), false);
    assert.equal(Object.hasOwn(results, 'providers'), false);
    assert.doesNotMatch(status.errorSummary, /financial_reconcile_failed|database error/i);
  });

  it('serializes concurrent reservations and replays one search idempotently', async () => {
    const userId = await makeUser();
    const ids = await Promise.all(Array.from({ length: 7 }, () => makeSearch(userId)));
    const outcomes = await Promise.all(ids.map((id) => reserve(userId, id, 500)));
    assert.equal(outcomes.filter((x) => x.ok).length, 2);
    const existing = ids[outcomes.findIndex((x) => x.ok)];
    const replay = await reserve(userId, existing, 500);
    assert.equal(replay.ok, true);
    assert.equal(replay.replayed, true);
    assert.equal((await quota.getQuotaUsage(userId, 'free')).reserved, 4);
  });

  it('consumes confirmed sends, releases proven pre-send failures, and retains uncertain sends', async () => {
    const userId = await makeUser();
    const sent = await makeSearch(userId);
    const released = await makeSearch(userId);
    const uncertain = await makeSearch(userId);
    for (const id of [sent, released, uncertain]) await reserve(userId, id, 100);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await quota.settleSearchQuota(c, { userId, searchId: sent, providers: [{ requestSent: true }] });
      await quota.settleSearchQuota(c, {
        userId, searchId: released,
        providers: [{ code: 'dataforseo', status: 'failed', requestSent: false,
          metrics: { apiCalls: 0, requestSent: false, pendingRemote: false } }],
      });
      await quota.settleSearchQuota(c, { userId, searchId: uncertain, providers: [{ status: 'running' }] });
      await c.query('COMMIT');
    } catch (err) { await c.query('ROLLBACK'); throw err; }
    finally { c.release(); }
    const { rows } = await pool.query(`SELECT search_id,status FROM search_quota_holds WHERE search_id=ANY($1::uuid[])`, [[sent, released, uncertain]]);
    const byId = new Map(rows.map((r) => [r.search_id, r.status]));
    assert.equal(byId.get(sent), 'committed');
    assert.equal(byId.get(released), 'released');
    assert.equal(byId.get(uncertain), 'pending_remote');
  });

  it('recovery releases only a proven pre-send failure and protects uncertain or confirmed DataForSEO POSTs', async () => {
    const userId = await makeUser();
    const uncertain = await makeSearch(userId);
    const notSent = await makeSearch(userId);
    const sent = await makeSearch(userId);
    for (const searchId of [uncertain, notSent, sent]) assert.equal((await reserve(userId, searchId, 100)).ok, true);

    await pool.query(
      `UPDATE searches SET providers_used=$2::jsonb WHERE id=$1`,
      [uncertain, JSON.stringify([{ code: 'dataforseo', status: 'empty' }])]
    );
    await pool.query(
      `UPDATE search_quota_holds SET status='pending_remote', hold_expires_at=NULL,
         updated_at=NOW() - INTERVAL '10 minutes' WHERE search_id=$1`, [uncertain]
    );
    await pool.query(
      `UPDATE searches SET providers_used=$2::jsonb WHERE id=$1`,
      [notSent, JSON.stringify([{
        code: 'dataforseo', status: 'failed', requestSent: false, pendingRemote: false,
        metrics: { apiCalls: 0, requestSent: false, pendingRemote: false },
      }])]
    );
    await pool.query(
      `UPDATE search_quota_holds SET hold_expires_at=NOW() - INTERVAL '10 minutes' WHERE search_id=$1`, [notSent]
    );
    await pool.query(
      `UPDATE searches SET providers_used=$2::jsonb WHERE id=$1`,
      [sent, JSON.stringify([{
        code: 'dataforseo', status: 'no_results', requestSent: true,
        metrics: { apiCalls: 1, requestSent: true, pendingRemote: false },
      }])]
    );
    await pool.query(
      `UPDATE search_quota_holds SET hold_expires_at=NOW() - INTERVAL '10 minutes' WHERE search_id=$1`, [sent]
    );

    const recovered = await quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    assert.ok(recovered.released >= 1);
    assert.ok(recovered.committed >= 1);
    assert.ok(recovered.held >= 1);
    const { rows } = await pool.query(
      `SELECT search_id,status FROM search_quota_holds WHERE search_id=ANY($1::uuid[])`,
      [[uncertain, notSent, sent]]
    );
    const byId = new Map(rows.map((row) => [row.search_id, row.status]));
    assert.equal(byId.get(uncertain), 'pending_remote');
    assert.equal(byId.get(notSent), 'released');
    assert.equal(byId.get(sent), 'committed');
  });

  it('creates one operational intervention for an uncertain orphaned Free hold without provider finance', async () => {
    const userId = await makeUser();
    const searchId = await makeSearch(userId);
    assert.equal((await reserve(userId, searchId, 100)).quotaType, 'free');
    await pool.query(
      `UPDATE searches SET status='cancelled',providers_used='[]'::jsonb,filters='{}'::jsonb WHERE id=$1`,
      [searchId]
    );
    await pool.query(
      `UPDATE search_quota_holds SET status='pending_remote',hold_expires_at=NULL,
         updated_at=NOW()-INTERVAL '10 minutes' WHERE search_id=$1`, [searchId]
    );
    const [first, retry] = await Promise.all([
      quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 }),
      quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 }),
    ]);
    assert.ok(first.held + retry.held >= 1);
    const { rows: holds } = await pool.query(
      `SELECT id,status,units FROM search_quota_holds WHERE user_id=$1 AND search_id=$2`, [userId, searchId]
    );
    assert.equal(holds[0].status, 'pending_remote');
    const { rows: interventions } = await pool.query(
      `SELECT id,status,reason FROM search_quota_recovery_interventions WHERE search_id=$1`, [searchId]
    );
    assert.equal(interventions.length, 1);
    assert.equal(interventions[0].status, 'open');
    const { rows: remote } = await pool.query(
      `SELECT id FROM pending_remote_executions WHERE search_id=$1 AND status IN ('pending','reconciling','intervention')`, [searchId]
    );
    assert.equal(remote.length, 0);
    const { rows: providerEvents } = await pool.query(
      `SELECT id FROM provider_usage_events WHERE search_id=$1`, [searchId]
    );
    assert.equal(providerEvents.length, 0);
    const { rows: providerUsageRows } = await pool.query(
      `SELECT id FROM provider_usage WHERE user_id=$1`, [userId]
    );
    assert.equal(providerUsageRows.length, 0);
    const adminService = require('../src/services/searchQuotaInterventionService');
    const listed = await adminService.listPendingSearchQuotaInterventions({ limit: 100 });
    assert.equal(listed.some((item) => String(item.id) === String(interventions[0].id)), true);
  });

  it('requires audited evidence to release an uncertain Free hold and makes admin resolution idempotent', async () => {
    const userId = await makeUser();
    const searchId = await makeSearch(userId);
    await reserve(userId, searchId, 100);
    await pool.query(`UPDATE searches SET status='cancelled',providers_used='[]'::jsonb WHERE id=$1`, [searchId]);
    await pool.query(
      `UPDATE search_quota_holds SET status='pending_remote',hold_expires_at=NULL,
         updated_at=NOW()-INTERVAL '10 minutes' WHERE search_id=$1`, [searchId]
    );
    await quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    const { rows } = await pool.query(
      `SELECT id FROM search_quota_recovery_interventions WHERE search_id=$1`, [searchId]
    );
    const adminService = require('../src/services/searchQuotaInterventionService');
    await assert.rejects(
      adminService.resolveSearchQuotaIntervention({
        id: rows[0].id, actorUserId: userId,
        input: { action: 'confirm_not_sent', evidenceType: 'request_trace', evidence: 'too short' },
      }),
      { code: 'SEARCH_QUOTA_INTERVENTION_EVIDENCE_REQUIRED' }
    );
    const input = {
      action: 'confirm_not_sent', evidenceType: 'request_trace',
      evidence: 'Gateway trace proves no provider request was sent for this search.',
    };
    const first = await adminService.resolveSearchQuotaIntervention({ id: rows[0].id, actorUserId: userId, input });
    const retry = await adminService.resolveSearchQuotaIntervention({ id: rows[0].id, actorUserId: userId, input });
    assert.equal(first.replayed, false);
    assert.equal(retry.replayed, true);
    const { rows: holdRows } = await pool.query(`SELECT status FROM search_quota_holds WHERE search_id=$1`, [searchId]);
    assert.equal(holdRows[0].status, 'released');
    const { rows: auditRows } = await pool.query(
      `SELECT status,resolution_action,evidence_type,evidence,actor_user_id,resolved_at
       FROM search_quota_recovery_interventions WHERE id=$1`, [rows[0].id]
    );
    assert.equal(auditRows[0].status, 'resolved');
    assert.equal(auditRows[0].resolution_action, 'confirm_not_sent');
    assert.equal(auditRows[0].evidence_type, 'request_trace');
    assert.equal(auditRows[0].evidence, input.evidence);
    assert.equal(String(auditRows[0].actor_user_id), String(userId));
    assert.ok(auditRows[0].resolved_at);
  });

  it('consumes an uncertain Free unit only after an audited sent decision', async () => {
    const userId = await makeUser();
    const searchId = await makeSearch(userId);
    await reserve(userId, searchId, 400);
    await pool.query(`UPDATE searches SET status='failed',providers_used='[]'::jsonb WHERE id=$1`, [searchId]);
    await pool.query(
      `UPDATE search_quota_holds SET status='pending_remote',hold_expires_at=NULL,
         updated_at=NOW()-INTERVAL '10 minutes' WHERE search_id=$1`, [searchId]
    );
    await quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    const { rows } = await pool.query(
      `SELECT id FROM search_quota_recovery_interventions WHERE search_id=$1`, [searchId]
    );
    const adminService = require('../src/services/searchQuotaInterventionService');
    const result = await adminService.resolveSearchQuotaIntervention({
      id: rows[0].id, actorUserId: userId,
      input: {
        action: 'confirm_sent', evidenceType: 'provider_confirmation',
        evidence: 'Provider audit confirms the paid search request was accepted.',
      },
    });
    assert.equal(result.status, 'committed');
    const { rows: holdRows } = await pool.query(`SELECT status,units FROM search_quota_holds WHERE search_id=$1`, [searchId]);
    assert.equal(holdRows[0].status, 'committed');
    assert.equal(Number(holdRows[0].units), 2);
    const usage = await quota.getQuotaUsage(userId, 'free');
    assert.equal(usage.used, 2);
    assert.equal(usage.reserved, 0);
  });

  it('recovers and releases a pending Free hold when its search row was deleted', async () => {
    const userId = await makeUser();
    const searchId = await makeSearch(userId);
    await reserve(userId, searchId, 100);
    await pool.query(`UPDATE searches SET status='failed',providers_used='[]'::jsonb WHERE id=$1`, [searchId]);
    await pool.query(
      `UPDATE search_quota_holds SET status='pending_remote',hold_expires_at=NULL,
         updated_at=NOW()-INTERVAL '10 minutes' WHERE search_id=$1`, [searchId]
    );
    await pool.query(`DELETE FROM searches WHERE id=$1 AND user_id=$2`, [searchId, userId]);

    const [first, retry] = await Promise.all([
      quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 }),
      quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 }),
    ]);
    assert.ok(first.held + retry.held >= 1);
    const { rows: holds } = await pool.query(
      `SELECT id,status FROM search_quota_holds WHERE search_id=$1 AND user_id=$2`, [searchId, userId]
    );
    assert.equal(holds.length, 1);
    assert.equal(holds[0].status, 'pending_remote');
    const { rows: interventions } = await pool.query(
      `SELECT id,status,search_id,user_id FROM search_quota_recovery_interventions WHERE hold_id=$1`, [holds[0].id]
    );
    assert.equal(interventions.length, 1);
    assert.equal(interventions[0].status, 'open');
    assert.equal(String(interventions[0].search_id), String(searchId));
    assert.equal(String(interventions[0].user_id), String(userId));

    const adminService = require('../src/services/searchQuotaInterventionService');
    const listed = await adminService.listPendingSearchQuotaInterventions({ limit: 100 });
    assert.equal(listed.some((item) => String(item.id) === String(interventions[0].id)
      && item.search_status === null), true);
    const input = {
      action: 'confirm_not_sent', evidenceType: 'request_trace',
      evidence: 'Retention audit confirms no outbound provider request was sent.',
    };
    const resolved = await adminService.resolveSearchQuotaIntervention({ id: interventions[0].id, actorUserId: userId, input });
    const replay = await adminService.resolveSearchQuotaIntervention({ id: interventions[0].id, actorUserId: userId, input });
    assert.equal(resolved.status, 'released');
    assert.equal(replay.replayed, true);
    const { rows: finalHold } = await pool.query(
      `SELECT status FROM search_quota_holds WHERE id=$1`, [holds[0].id]
    );
    assert.equal(finalHold[0].status, 'released');
    const { rows: audit } = await pool.query(
      `SELECT status,resolution_action,evidence,actor_user_id FROM search_quota_recovery_interventions WHERE id=$1`,
      [interventions[0].id]
    );
    assert.equal(audit.length, 1);
    assert.equal(audit[0].status, 'resolved');
    assert.equal(audit[0].resolution_action, 'confirm_not_sent');
    assert.equal(audit[0].evidence, input.evidence);
    assert.equal(String(audit[0].actor_user_id), String(userId));
    const usage = await quota.getQuotaUsage(userId, 'free');
    assert.equal(usage.used, 0);
    assert.equal(usage.reserved, 0);
  });

  it('consumes and idempotently resolves a deleted-search Free hold after sent evidence', async () => {
    const userId = await makeUser();
    const searchId = await makeSearch(userId);
    await reserve(userId, searchId, 400);
    await pool.query(`UPDATE searches SET status='failed',providers_used='[]'::jsonb WHERE id=$1`, [searchId]);
    await pool.query(
      `UPDATE search_quota_holds SET status='pending_remote',hold_expires_at=NULL,
         updated_at=NOW()-INTERVAL '10 minutes' WHERE search_id=$1`, [searchId]
    );
    await pool.query(`DELETE FROM searches WHERE id=$1 AND user_id=$2`, [searchId, userId]);
    await quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    const { rows } = await pool.query(
      `SELECT i.id,h.id AS hold_id FROM search_quota_recovery_interventions i
       JOIN search_quota_holds h ON h.id=i.hold_id WHERE i.search_id=$1`, [searchId]
    );
    assert.equal(rows.length, 1);
    const adminService = require('../src/services/searchQuotaInterventionService');
    const input = {
      action: 'confirm_sent', evidenceType: 'provider_confirmation',
      evidence: 'Provider account audit confirms this request was accepted.',
    };
    const first = await adminService.resolveSearchQuotaIntervention({ id: rows[0].id, actorUserId: userId, input });
    const retry = await adminService.resolveSearchQuotaIntervention({ id: rows[0].id, actorUserId: userId, input });
    assert.equal(first.status, 'committed');
    assert.equal(retry.replayed, true);
    await assert.rejects(
      adminService.resolveSearchQuotaIntervention({
        id: rows[0].id, actorUserId: userId,
        input: { ...input, action: 'confirm_not_sent', evidenceType: 'request_trace' },
      }),
      { code: 'SEARCH_QUOTA_INTERVENTION_ALREADY_RESOLVED' }
    );
    const { rows: holdRows } = await pool.query(`SELECT status,units FROM search_quota_holds WHERE id=$1`, [rows[0].hold_id]);
    assert.equal(holdRows[0].status, 'committed');
    assert.equal(Number(holdRows[0].units), 2);
    const usage = await quota.getQuotaUsage(userId, 'free');
    assert.equal(usage.used, 2);
    assert.equal(usage.reserved, 0);
    const { rows: audit } = await pool.query(
      `SELECT status,resolution_action,evidence FROM search_quota_recovery_interventions WHERE id=$1`, [rows[0].id]
    );
    assert.deepEqual(audit, [{ status: 'resolved', resolution_action: 'confirm_sent', evidence: input.evidence }]);
  });

  it('continues to block resolution while the associated search is running', async () => {
    const userId = await makeUser();
    const searchId = await makeSearch(userId);
    await reserve(userId, searchId, 100);
    await pool.query(
      `UPDATE search_quota_holds SET status='pending_remote',hold_expires_at=NULL,
         updated_at=NOW()-INTERVAL '10 minutes' WHERE search_id=$1`, [searchId]
    );
    await quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    const { rows } = await pool.query(`SELECT id FROM search_quota_recovery_interventions WHERE search_id=$1`, [searchId]);
    assert.equal(rows.length, 1);
    const adminService = require('../src/services/searchQuotaInterventionService');
    await assert.rejects(
      adminService.resolveSearchQuotaIntervention({
        id: rows[0].id, actorUserId: userId,
        input: {
          action: 'confirm_not_sent', evidenceType: 'request_trace',
          evidence: 'Gateway trace confirms no request was transmitted.',
        },
      }),
      { code: 'SEARCH_QUOTA_INTERVENTION_SEARCH_ACTIVE' }
    );
    const { rows: holdRows } = await pool.query(`SELECT status FROM search_quota_holds WHERE search_id=$1`, [searchId]);
    assert.equal(holdRows[0].status, 'pending_remote');
  });

  it('creates and lists one open intervention for an uncertain deleted-search Pro hold', async () => {
    const f = await createDeletedProHold(400);
    const [first, retry] = await Promise.all([
      quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 }),
      quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 }),
    ]);
    assert.ok(first.held + retry.held >= 1);
    const { rows: holds } = await pool.query(
      `SELECT id,status,quota_type,period_start,period_end,units FROM search_quota_holds WHERE id=$1`, [f.hold.id]
    );
    assert.equal(holds[0].status, 'pending_remote');
    assert.equal(holds[0].quota_type, 'pro');
    assert.equal(new Date(holds[0].period_start).getTime(), new Date(f.hold.period_start).getTime());
    assert.equal(new Date(holds[0].period_end).getTime(), new Date(f.hold.period_end).getTime());
    assert.equal(Number(holds[0].units), 2);
    const { rows: interventions } = await pool.query(
      `SELECT id,status,user_id,search_id,hold_id FROM search_quota_recovery_interventions WHERE hold_id=$1`, [f.hold.id]
    );
    assert.equal(interventions.length, 1);
    assert.equal(interventions[0].status, 'open');
    assert.equal(String(interventions[0].user_id), String(f.userId));
    assert.equal(String(interventions[0].search_id), String(f.searchId));
    const listed = await require('../src/services/searchQuotaInterventionService')
      .listPendingSearchQuotaInterventions({ limit: 100 });
    const visible = listed.find((item) => String(item.id) === String(interventions[0].id));
    assert.ok(visible);
    assert.equal(visible.quota_type, 'pro');
    assert.equal(new Date(visible.period_start).getTime(), new Date(f.hold.period_start).getTime());
    assert.equal(visible.search_status, null);
    const { rows: remote } = await pool.query(
      `SELECT id FROM pending_remote_executions WHERE user_id=$1 AND search_id=$2
       AND status IN ('pending','reconciling','intervention')`, [f.userId, f.searchId]
    );
    assert.equal(remote.length, 0);
  });

  it('releases only the exact Pro cycle hold after audited not-sent confirmation and replays idempotently', async () => {
    const f = await createDeletedProHold(400);
    await quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    const { rows } = await pool.query(
      `SELECT id FROM search_quota_recovery_interventions WHERE hold_id=$1`, [f.hold.id]
    );
    const service = require('../src/services/searchQuotaInterventionService');
    const input = {
      action: 'confirm_not_sent', evidenceType: 'request_trace',
      evidence: 'Provider trace confirms the request was never transmitted.',
    };
    const first = await service.resolveSearchQuotaIntervention({ id: rows[0].id, actorUserId: f.userId, input });
    const retry = await service.resolveSearchQuotaIntervention({ id: rows[0].id, actorUserId: f.userId, input });
    assert.equal(first.status, 'released');
    assert.equal(first.units, 2);
    assert.equal(retry.replayed, true);
    const { rows: holdRows } = await pool.query(
      `SELECT status,quota_type,period_start,period_end,units FROM search_quota_holds WHERE id=$1`, [f.hold.id]
    );
    assert.equal(holdRows[0].status, 'released');
    assert.equal(holdRows[0].quota_type, 'pro');
    assert.equal(new Date(holdRows[0].period_start).getTime(), new Date(f.hold.period_start).getTime());
    assert.equal(new Date(holdRows[0].period_end).getTime(), new Date(f.hold.period_end).getTime());
    assert.equal(Number(holdRows[0].units), 2);
    const usage = await quota.getQuotaUsage(f.userId, 'pro', f.hold.period_start);
    assert.deepEqual(usage, { used: 0, reserved: 0 });
    const { rows: audit } = await pool.query(
      `SELECT status,resolution_action,evidence,actor_user_id FROM search_quota_recovery_interventions WHERE id=$1`, [rows[0].id]
    );
    assert.deepEqual(audit, [{
      status: 'resolved', resolution_action: 'confirm_not_sent', evidence: input.evidence, actor_user_id: f.userId,
    }]);
  });

  it('consumes an exact Pro hold once under concurrent sent resolutions', async () => {
    const f = await createDeletedProHold(500);
    await quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    const { rows } = await pool.query(
      `SELECT id FROM search_quota_recovery_interventions WHERE hold_id=$1`, [f.hold.id]
    );
    const service = require('../src/services/searchQuotaInterventionService');
    const input = {
      action: 'confirm_sent', evidenceType: 'provider_confirmation',
      evidence: 'Provider audit confirms the paid request was accepted.',
    };
    const attempts = await Promise.all([
      service.resolveSearchQuotaIntervention({ id: rows[0].id, actorUserId: f.userId, input }),
      service.resolveSearchQuotaIntervention({ id: rows[0].id, actorUserId: f.userId, input }),
    ]);
    assert.deepEqual(attempts.map((item) => item.replayed).sort(), [false, true]);
    const { rows: holdRows } = await pool.query(
      `SELECT status,quota_type,period_start,units FROM search_quota_holds WHERE id=$1`, [f.hold.id]
    );
    assert.equal(holdRows[0].status, 'committed');
    assert.equal(holdRows[0].quota_type, 'pro');
    assert.equal(new Date(holdRows[0].period_start).getTime(), new Date(f.hold.period_start).getTime());
    assert.equal(Number(holdRows[0].units), 2);
    assert.deepEqual(await quota.getQuotaUsage(f.userId, 'pro', f.hold.period_start), { used: 2, reserved: 0 });
    const { rows: audit } = await pool.query(
      `SELECT status,resolution_action,actor_user_id FROM search_quota_recovery_interventions WHERE id=$1`, [rows[0].id]
    );
    assert.deepEqual(audit, [{ status: 'resolved', resolution_action: 'confirm_sent', actor_user_id: f.userId }]);
  });

  it('blocks Pro intervention resolution while a remote execution is active', async () => {
    const userId = await makeUser({ pro: true });
    const searchId = await makeSearch(userId);
    const reservation = await reserve(userId, searchId, 100);
    const hold = reservation.hold;
    await pool.query(`UPDATE searches SET status='failed' WHERE id=$1`, [searchId]);
    await pool.query(
      `UPDATE search_quota_holds SET status='pending_remote',hold_expires_at=NULL,
         updated_at=NOW()-INTERVAL '10 minutes' WHERE id=$1`, [hold.id]
    );
    const interventionId = await makeOpenQuotaIntervention({ userId, searchId, holdId: hold.id });
    await pool.query(
      `INSERT INTO pending_remote_executions
         (user_id,search_id,provider_code,status,period_start,reserved_results,reserved_cost_micro_usd,reserved_api_calls)
       VALUES ($1,$2,'dataforseo','pending',NOW(),1,1,1)`, [userId, searchId]
    );
    const service = require('../src/services/searchQuotaInterventionService');
    await assert.rejects(
      service.resolveSearchQuotaIntervention({
        id: interventionId, actorUserId: userId,
        input: { action: 'confirm_not_sent', evidenceType: 'request_trace', evidence: 'Evidence confirms no send.' },
      }),
      { code: 'SEARCH_QUOTA_INTERVENTION_REMOTE_ACTIVE' }
    );
    const { rows: holdRows } = await pool.query(`SELECT status FROM search_quota_holds WHERE id=$1`, [hold.id]);
    const { rows: interventionRows } = await pool.query(`SELECT status FROM search_quota_recovery_interventions WHERE id=$1`, [interventionId]);
    assert.equal(holdRows[0].status, 'pending_remote');
    assert.equal(interventionRows[0].status, 'open');
  });

  it('blocks resolution when deleting the search orphaned an active remote execution', async () => {
    const userId = await makeUser({ pro: true });
    const searchId = await makeSearch(userId);
    const reservation = await reserve(userId, searchId, 100);
    await pool.query(`UPDATE searches SET status='failed' WHERE id=$1`, [searchId]);
    await pool.query(
      `UPDATE search_quota_holds SET status='pending_remote',hold_expires_at=NULL,
         updated_at=NOW()-INTERVAL '10 minutes' WHERE id=$1`, [reservation.hold.id]
    );
    const { rows: remoteRows } = await pool.query(
      `INSERT INTO pending_remote_executions
         (user_id,search_id,provider_code,status,period_start,reserved_results,reserved_cost_micro_usd,reserved_api_calls)
       VALUES ($1,$2,'dataforseo','pending',NOW(),1,1,1) RETURNING id`, [userId, searchId]
    );
    await pool.query(`DELETE FROM searches WHERE id=$1 AND user_id=$2`, [searchId, userId]);
    const { rows: orphanRemote } = await pool.query(
      `SELECT search_id,status FROM pending_remote_executions WHERE id=$1`, [remoteRows[0].id]
    );
    assert.equal(orphanRemote[0].search_id, null);
    await quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    const { rows: interventionRows } = await pool.query(
      `SELECT id FROM search_quota_recovery_interventions WHERE hold_id=$1`, [reservation.hold.id]
    );
    assert.equal(interventionRows.length, 1);
    const interventionId = interventionRows[0].id;
    const service = require('../src/services/searchQuotaInterventionService');
    await assert.rejects(
      service.resolveSearchQuotaIntervention({
        id: interventionId, actorUserId: userId,
        input: {
          action: 'confirm_not_sent', evidenceType: 'request_trace',
          evidence: 'Provider trace confirms no request was transmitted.',
        },
      }),
      { code: 'SEARCH_QUOTA_INTERVENTION_REMOTE_ACTIVE' }
    );
    const { rows: holdRows } = await pool.query(`SELECT status FROM search_quota_holds WHERE id=$1`, [reservation.hold.id]);
    const { rows: finalIntervention } = await pool.query(`SELECT status FROM search_quota_recovery_interventions WHERE id=$1`, [interventionId]);
    assert.equal(holdRows[0].status, 'pending_remote');
    assert.equal(finalIntervention[0].status, 'open');
  });

  it('blocks Pro intervention resolution while its search is still running', async () => {
    const userId = await makeUser({ pro: true });
    const searchId = await makeSearch(userId);
    const reservation = await reserve(userId, searchId, 100);
    await pool.query(
      `UPDATE search_quota_holds SET status='pending_remote',hold_expires_at=NULL WHERE id=$1`,
      [reservation.hold.id]
    );
    const interventionId = await makeOpenQuotaIntervention({ userId, searchId, holdId: reservation.hold.id });
    const service = require('../src/services/searchQuotaInterventionService');
    await assert.rejects(
      service.resolveSearchQuotaIntervention({
        id: interventionId, actorUserId: userId,
        input: {
          action: 'confirm_not_sent', evidenceType: 'request_trace',
          evidence: 'Gateway trace confirms no request was transmitted.',
        },
      }),
      { code: 'SEARCH_QUOTA_INTERVENTION_SEARCH_ACTIVE' }
    );
    const { rows: holdRows } = await pool.query(`SELECT status FROM search_quota_holds WHERE id=$1`, [reservation.hold.id]);
    const { rows: interventionRows } = await pool.query(`SELECT status FROM search_quota_recovery_interventions WHERE id=$1`, [interventionId]);
    assert.equal(holdRows[0].status, 'pending_remote');
    assert.equal(interventionRows[0].status, 'open');
  });

  it('rejects resolving a Pro intervention whose hold belongs to another user', async () => {
    const f = await createDeletedProHold();
    await quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    const otherUserId = await makeUser();
    const { rows } = await pool.query(
      `SELECT id FROM search_quota_recovery_interventions WHERE hold_id=$1`, [f.hold.id]
    );
    await pool.query(
      `UPDATE search_quota_recovery_interventions SET user_id=$2 WHERE id=$1`, [rows[0].id, otherUserId]
    );
    const service = require('../src/services/searchQuotaInterventionService');
    await assert.rejects(
      service.resolveSearchQuotaIntervention({
        id: rows[0].id, actorUserId: otherUserId,
        input: { action: 'confirm_not_sent', evidenceType: 'request_trace', evidence: 'Evidence confirms no send.' },
      }),
      { code: 'SEARCH_QUOTA_INTERVENTION_INVALID_HOLD' }
    );
    const { rows: holdRows } = await pool.query(`SELECT status FROM search_quota_holds WHERE id=$1`, [f.hold.id]);
    const { rows: interventionRows } = await pool.query(`SELECT status FROM search_quota_recovery_interventions WHERE id=$1`, [rows[0].id]);
    assert.equal(holdRows[0].status, 'pending_remote');
    assert.equal(interventionRows[0].status, 'open');
  });

  it('rolls back a Pro hold transition if intervention audit persistence fails', async () => {
    const f = await createDeletedProHold();
    await quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    const { rows } = await pool.query(
      `SELECT id FROM search_quota_recovery_interventions WHERE hold_id=$1`, [f.hold.id]
    );
    const triggerName = 'test_fail_search_quota_intervention_resolution';
    const functionName = 'test_fail_search_quota_intervention_resolution_fn';
    await pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON search_quota_recovery_interventions`);
    await pool.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
    await pool.query(
      `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.status = 'resolved' THEN RAISE EXCEPTION 'test audit persistence failure'; END IF;
         RETURN NEW;
       END $$`
    );
    await pool.query(
      `CREATE TRIGGER ${triggerName} BEFORE UPDATE ON search_quota_recovery_interventions
       FOR EACH ROW EXECUTE FUNCTION ${functionName}()`
    );
    try {
      const service = require('../src/services/searchQuotaInterventionService');
      await assert.rejects(
        service.resolveSearchQuotaIntervention({
          id: rows[0].id, actorUserId: f.userId,
          input: {
            action: 'confirm_not_sent', evidenceType: 'request_trace',
            evidence: 'Provider trace confirms the request was never sent.',
          },
        }),
        /test audit persistence failure/
      );
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON search_quota_recovery_interventions`);
      await pool.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
    }
    const { rows: holdRows } = await pool.query(
      `SELECT status FROM search_quota_holds WHERE id=$1`, [f.hold.id]
    );
    const { rows: interventionRows } = await pool.query(
      `SELECT status FROM search_quota_recovery_interventions WHERE id=$1`, [rows[0].id]
    );
    assert.equal(holdRows[0].status, 'pending_remote');
    assert.equal(interventionRows[0].status, 'open');
    assert.deepEqual(await quota.getQuotaUsage(f.userId, 'pro', f.hold.period_start), { used: 0, reserved: 1 });
  });

  it('routes an uncertain DataForSEO send without an ID to intervention without inventing an ID', async () => {
    const userId = await makeUser();
    const searchId = await makeSearch(userId);
    assert.equal((await reserve(userId, searchId, 100)).ok, true);
    const periodStart = new Date(Date.UTC(2026, 11, 1));
    const periodEnd = new Date(Date.UTC(2027, 0, 1));
    const providerUsage = require('../src/services/providerUsageService');
    const providerReserve = await providerUsage.reserve({
      userId, providerCode: 'dataforseo', periodStart, periodEnd,
      results: 700, apiCalls: 1, searchId,
      idempotencyKey: `reserve:${userId}:${searchId}:dataforseo`,
    });
    assert.equal(providerReserve.ok, true);
    const savedReservation = {
      periodStart, periodEnd,
      reservedResults: providerReserve.reservedResults,
      reservedCostMicroUsd: providerReserve.reservedCostMicroUsd,
      reservedApiCalls: providerReserve.reservedApiCalls,
      unitCostMicroUsd: providerReserve.unitCostMicroUsd,
      fixedExecutionCostMicroUsd: providerReserve.fixedExecutionCostMicroUsd,
      includeFixedCost: providerReserve.includeFixedCost,
      pricingVersion: providerReserve.pricingVersion,
    };
    await pool.query(
      `UPDATE searches SET providers_used=$2::jsonb, filters=$3::jsonb WHERE id=$1`,
      [searchId, JSON.stringify([{ code: 'dataforseo', status: 'error', pendingRemote: true,
        requestSent: true, errorCode: 'REMOTE_PERSIST_FAILED',
        metrics: { apiCalls: 1, pendingRemote: true, requestSent: true } }]),
        JSON.stringify({ reservations: [{ code: 'dataforseo', reserve: savedReservation }] })]
    );
    await pool.query(
      `UPDATE search_quota_holds SET status='pending_remote', hold_expires_at=NULL,
         updated_at=NOW() - INTERVAL '10 minutes' WHERE search_id=$1`, [searchId]
    );

    const recovered = await quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 });
    assert.ok(recovered.held >= 1);
    const { rows } = await pool.query(
      `SELECT status,external_run_id,metadata FROM pending_remote_executions
       WHERE search_id=$1 AND provider_code='dataforseo'`, [searchId]
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'intervention');
    assert.equal(rows[0].external_run_id, null);
    assert.equal(rows[0].metadata.unknownRemote, true);
    const { rows: holds } = await pool.query(`SELECT status FROM search_quota_holds WHERE search_id=$1`, [searchId]);
    assert.equal(holds[0].status, 'pending_remote');
  });

  it('recovery converts an orphaned TomTom hold into intervention and preserves global quota', async () => {
    const userId = await makeUser();
    const searchId = await makeSearch(userId);
    const usageService = require('../src/services/providerUsageService');
    let global;
    let snapshot;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const commercial = await quota.reserveSearchQuota(client, { userId, searchId, requestedLimit: 100 });
      assert.equal(commercial.ok, true);
      global = await usageService.reserveGlobalTomTomCalls(1, {
        userId, searchId, idempotencyKey: `orphan-global:${searchId}`, client,
      });
      assert.equal(global.ok, true);
      const { rows: usage } = await client.query(
        `SELECT calls_used,calls_reserved FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`,
        [global.periodStart]
      );
      snapshot = {
        callsUsed: Number(usage[0].calls_used),
        callsReserved: Number(usage[0].calls_reserved) - Number(global.reservedCalls),
      };
      await client.query(
        `UPDATE searches SET providers_used=$3::jsonb, filters=$4::jsonb WHERE id=$1 AND user_id=$2`,
        [searchId, userId, JSON.stringify([{ code: 'tomtom', status: 'running', metrics: { apiCalls: 0 } }]),
          JSON.stringify({ quotaMode: 'trial', globalTomTom: global, reservations: [] })]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); }

    try {
      await pool.query(`UPDATE search_quota_holds SET hold_expires_at=NOW()-INTERVAL '1 minute' WHERE search_id=$1`, [searchId]);
      const { rows: beforeRecovery } = await pool.query(
        `SELECT h.status,h.hold_expires_at,s.providers_used,s.filters FROM search_quota_holds h JOIN searches s ON s.id=h.search_id WHERE h.search_id=$1`,
        [searchId]
      );
      assert.equal(beforeRecovery[0].status, 'held');
      assert.equal(quota.classifyProviderState(beforeRecovery[0].providers_used), 'pending_remote');
      const recovered = await quota.recoverOrphanedSearchQuotaHolds({ limit: 10000 });
      const afterRecovery = await pool.query(
        `SELECT h.status,EXISTS(SELECT 1 FROM pending_remote_executions r WHERE r.search_id=h.search_id AND r.status='intervention') AS intervention FROM search_quota_holds h WHERE h.search_id=$1`,
        [searchId]
      );
      assert.equal(recovered.held >= 1 && afterRecovery.rows[0].intervention, true,
        `recovery result=${JSON.stringify(recovered)} state=${JSON.stringify(afterRecovery.rows[0])}`);
      const { rows: remote } = await pool.query(
        `SELECT id,status,metadata FROM pending_remote_executions WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom'`,
        [userId, searchId]
      );
      assert.equal(remote[0].status, 'intervention');
      assert.equal(remote[0].metadata.unknownRemote, true);
      const { rows: commercial } = await pool.query(`SELECT status FROM search_quota_holds WHERE search_id=$1`, [searchId]);
      assert.equal(commercial[0].status, 'pending_remote');
      const { rows: globalAfterRecovery } = await pool.query(
        `SELECT calls_used,calls_reserved FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`,
        [global.periodStart]
      );
      assert.equal(Number(globalAfterRecovery[0].calls_used), snapshot.callsUsed);
      assert.equal(Number(globalAfterRecovery[0].calls_reserved), snapshot.callsReserved + 1);
      await require('../src/services/tomtomInterventionService').resolveTomTomIntervention({
        id: remote[0].id, actorUserId: userId,
        input: { action: 'confirm_not_sent', evidenceType: 'request_trace', evidence: 'Recovery test proves no Discover request was issued.' },
      });
      const { rows: globalAfterResolution } = await pool.query(
        `SELECT calls_used,calls_reserved FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`,
        [global.periodStart]
      );
      assert.equal(Number(globalAfterResolution[0].calls_used), snapshot.callsUsed);
      assert.equal(Number(globalAfterResolution[0].calls_reserved), snapshot.callsReserved);
    } finally {
      await pool.query(`DELETE FROM provider_global_usage_events WHERE search_id=$1`, [searchId]);
      if (global && snapshot) await pool.query(
        `UPDATE provider_global_usage SET calls_used=$2,calls_reserved=$3 WHERE provider_code='tomtom' AND period_start=$1`,
        [global.periodStart, snapshot.callsUsed, snapshot.callsReserved]
      );
    }
  });

  it('reserves Pro units in the active anchored cycle and keeps prior-cycle usage separate', async () => {
    const userId = await makeUser({ legacy: true, pro: true });
    const now = new Date();
    const start = new Date(now.getTime() - 40 * 86400000);
    const priorStart = start.toISOString();
    const searchId = await makeSearch(userId);
    await pool.query(
      `INSERT INTO search_quota_holds (user_id,search_id,quota_type,period_start,period_end,requested_limit,units,status,idempotency_key,committed_at)
       VALUES ($1,$2,'pro',$3,$4,500,2,'committed',$5,NOW())`,
      [userId, searchId, priorStart, new Date(start.getTime() + 30 * 86400000).toISOString(), `prior-${searchId}`]
    );
    const currentSearch = await makeSearch(userId);
    const result = await reserve(userId, currentSearch, 500);
    assert.equal(result.ok, true);
    assert.equal(result.planLimit, 30);
    assert.notEqual(result.hold.period_start, priorStart);
    const usage = await quota.getQuotaUsage(userId, 'pro', result.hold.period_start);
    assert.equal(usage.reserved, 2);
    assert.equal(usage.used, 0);
    const view = await quotaService.getClientQuotaView(userId);
    assert.equal(view.usage.searchesLimit, 30);
    assert.equal(view.usage.searchesReserved, 2);
    assert.equal(view.usage.searchesAvailable, 28);
  });

  it('uses Pro first and preserves the five Free units in the database and API view', async () => {
    const userId = await makeUser({ pro: true });
    const searchId = await makeSearch(userId);
    const result = await reserve(userId, searchId, 100);
    assert.equal(result.ok, true);
    assert.equal(result.quotaType, 'pro');
    assert.equal((await quota.getQuotaUsage(userId, 'free')).used, 0);
    assert.equal((await quota.getQuotaUsage(userId, 'free')).reserved, 0);
    const view = await quotaService.getClientQuotaView(userId);
    assert.equal(view.usage.quotaType, 'pro');
    assert.equal(view.usage.searchesAvailable, 29);
    assert.equal(view.trial.searchesRemaining, 5);
    assert.equal(view.trial.available, false);
  });

  it('does not fall back to Free when active Pro has one unit and a two-unit request is made', async () => {
    const userId = await makeUser({ pro: true });
    const seedSearches = await Promise.all(Array.from({ length: 29 }, () => makeSearch(userId)));
    const sub = await require('../src/services/subscriptionService').getActiveSubscription(userId);
    const period = require('../src/services/subscriptionService').resolvePeriodWindow(sub);
    for (const id of seedSearches) {
      await pool.query(
        `INSERT INTO search_quota_holds (user_id,search_id,quota_type,period_start,period_end,requested_limit,units,status,idempotency_key,committed_at)
         VALUES ($1,$2,'pro',$3,$4,100,1,'committed',$5,NOW())`,
        [userId, id, period.periodStart, period.periodEnd, `seed-pro-${id}`]
      );
    }
    const searchId = await makeSearch(userId);
    const result = await reserve(userId, searchId, 400);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'QUOTA_EXHAUSTED');
    assert.equal((await quota.getQuotaUsage(userId, 'free')).used, 0);
    assert.equal((await quota.getQuotaUsage(userId, 'free')).reserved, 0);
  });

  it('spends the last Pro unit on a one-unit request without touching Free', async () => {
    const userId = await makeUser({ pro: true });
    const seedSearches = await Promise.all(Array.from({ length: 29 }, () => makeSearch(userId)));
    const sub = await require('../src/services/subscriptionService').getActiveSubscription(userId);
    const period = require('../src/services/subscriptionService').resolvePeriodWindow(sub);
    for (const id of seedSearches) {
      await pool.query(
        `INSERT INTO search_quota_holds (user_id,search_id,quota_type,period_start,period_end,requested_limit,units,status,idempotency_key,committed_at)
         VALUES ($1,$2,'pro',$3,$4,100,1,'committed',$5,NOW())`,
        [userId, id, period.periodStart, period.periodEnd, `seed-last-pro-${id}`]
      );
    }
    const searchId = await makeSearch(userId);
    const result = await reserve(userId, searchId, 100);
    assert.equal(result.ok, true);
    assert.equal(result.quotaType, 'pro');
    const pro = await quota.getQuotaUsage(userId, 'pro', period.periodStart);
    const free = await quota.getQuotaUsage(userId, 'free');
    assert.equal(pro.used, 29);
    assert.equal(pro.reserved, 1);
    assert.equal(free.used, 0);
    assert.equal(free.reserved, 0);
  });

  it('rejects when active Pro is fully depleted even though Free units remain', async () => {
    const userId = await makeUser({ pro: true });
    const seedSearches = await Promise.all(Array.from({ length: 15 }, () => makeSearch(userId)));
    const sub = await require('../src/services/subscriptionService').getActiveSubscription(userId);
    const period = require('../src/services/subscriptionService').resolvePeriodWindow(sub);
    for (const id of seedSearches) {
      await pool.query(
        `INSERT INTO search_quota_holds (user_id,search_id,quota_type,period_start,period_end,requested_limit,units,status,idempotency_key,committed_at)
         VALUES ($1,$2,'pro',$3,$4,500,2,'committed',$5,NOW())`,
        [userId, id, period.periodStart, period.periodEnd, `seed-empty-pro-${id}`]
      );
    }
    const searchId = await makeSearch(userId);
    const result = await reserve(userId, searchId, 100);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'QUOTA_EXHAUSTED');
    const free = await quota.getQuotaUsage(userId, 'free');
    assert.equal(free.used, 0);
    assert.equal(free.reserved, 0);
  });

  it('uses Free after Pro expires and keeps renewal-cycle usage isolated', async () => {
    const userId = await makeUser({ pro: true, proExpired: true });
    await pool.query(`UPDATE subscriptions SET status='expired' WHERE user_id=$1`, [userId]);
    const searchId = await makeSearch(userId);
    const result = await reserve(userId, searchId, 300);
    assert.equal(result.ok, true);
    assert.equal(result.quotaType, 'free');
    assert.equal((await quota.getQuotaUsage(userId, 'free')).reserved, 1);
  });
});
