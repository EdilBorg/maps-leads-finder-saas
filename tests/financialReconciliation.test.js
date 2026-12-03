/** Real PostgreSQL checks for TomTom trial reconciliation. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { shouldRunDbIntegration, assertSafeTestDatabase } = require('./helpers/testDbGuard');

const RUN = shouldRunDbIntegration();

describe('financial reconciliation PostgreSQL', { skip: !RUN }, () => {
  let pool;
  let commitTrialGlobalTomTom;

  before(() => {
    assertSafeTestDatabase();
    pool = require('../src/db/pool').getPool();
    ({ commitTrialGlobalTomTom } = require('../src/services/quotaService'));
  });

  after(async () => {
    if (pool) await pool.end().catch(() => {});
  });

  async function fixture() {
    const email = `financial_${Date.now()}_${Math.random().toString(16).slice(2)}@test.local`;
    const user = await pool.query(
      `INSERT INTO users (email, email_normalized, password_hash, name, email_verified_at, free_search_used)
       VALUES ($1,$2,'x','Financial Test',NOW(),FALSE) RETURNING id`,
      [email, email.toLowerCase()]
    );
    const userId = user.rows[0].id;
    const search = await pool.query(
      `INSERT INTO searches (user_id, query, location, filters, status, providers_used, started_at, expires_at)
       VALUES ($1,'financial test','Maputo','{}'::jsonb,'running','[]'::jsonb,NOW(),NOW()+interval '30 days') RETURNING id`,
      [userId]
    );
    const searchId = search.rows[0].id;
    const periodStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    const priorUsage = await pool.query(
      `SELECT calls_used,calls_reserved FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`,
      [periodStart]
    );
    await pool.query(
      `INSERT INTO provider_global_usage (provider_code,period_start,period_end,calls_reserved,calls_used)
       VALUES ('tomtom',$1,$1+interval '1 month',1,0)
       ON CONFLICT (provider_code,period_start) DO UPDATE SET calls_reserved=provider_global_usage.calls_reserved+1`,
      [periodStart]
    );
    return { userId, searchId, periodStart, priorUsage: priorUsage.rows[0] || null };
  }

  async function cleanup(f) {
    await pool.query('DELETE FROM provider_global_usage_events WHERE user_id=$1', [f.userId]).catch(() => {});
    await pool.query('DELETE FROM searches WHERE id=$1', [f.searchId]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id=$1', [f.userId]).catch(() => {});
    if (f.priorUsage) {
      await pool.query(
        `UPDATE provider_global_usage SET calls_used=$2,calls_reserved=$3 WHERE provider_code='tomtom' AND period_start=$1`,
        [f.periodStart, f.priorUsage.calls_used, f.priorUsage.calls_reserved]
      ).catch(() => {});
    } else {
      await pool.query(
        `DELETE FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`,
        [f.periodStart]
      ).catch(() => {});
    }
  }

  it('persists a sent Discover call and is idempotent for the same search', async () => {
    const f = await fixture();
    try {
      const reserve = { periodStart: f.periodStart.toISOString(), reservedCalls: 1 };
      const metrics = { tomtom: { apiCalls: 1, requestSent: true } };
      await commitTrialGlobalTomTom(f.userId, f.searchId, reserve, metrics);
      await commitTrialGlobalTomTom(f.userId, f.searchId, reserve, metrics);
      const { rows } = await pool.query(
        `SELECT u.calls_used, COUNT(e.id)::int AS events
         FROM provider_global_usage u LEFT JOIN provider_global_usage_events e
           ON e.provider_code=u.provider_code AND e.period_start=u.period_start AND e.user_id=$2
         WHERE u.provider_code='tomtom' AND u.period_start=$1 GROUP BY u.calls_used`,
        [f.periodStart, f.userId]
      );
      assert.equal(Number(rows[0].calls_used), Number(f.priorUsage?.calls_used || 0) + 1);
      assert.equal(rows[0].events, 1);
    } finally { await cleanup(f); }
  });

  it('does not consume Discover quota when no Discover request was sent', async () => {
    const f = await fixture();
    try {
      await commitTrialGlobalTomTom(
        f.userId, f.searchId,
        { periodStart: f.periodStart.toISOString(), reservedCalls: 1 },
        { tomtom: { apiCalls: 0, geocodeCalls: 1, requestSent: false } }
      );
      const { rows } = await pool.query(
        `SELECT calls_used,calls_reserved FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`,
        [f.periodStart]
      );
      assert.equal(Number(rows[0].calls_used), Number(f.priorUsage?.calls_used || 0));
      assert.equal(Number(rows[0].calls_reserved), Number(f.priorUsage?.calls_reserved || 0));
    } finally { await cleanup(f); }
  });
});
