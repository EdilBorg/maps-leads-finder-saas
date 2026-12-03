const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { shouldRunDbIntegration, assertSafeTestDatabase } = require('./helpers/testDbGuard');

describe('DataForSEO recovery transaction PostgreSQL', { skip: !shouldRunDbIntegration() }, () => {
  let pool;
  let reconciler;

  before(() => {
    assertSafeTestDatabase();
    pool = require('../src/db/pool').getPool();
    reconciler = require('../src/services/pendingRemoteReconciler');
  });

  after(async () => { if (pool) await pool.end().catch(() => {}); });

  async function fixture({ filters = {}, reserved = 5, existing = [] } = {}) {
    const email = `dfs_recovery_${Date.now()}_${Math.random().toString(16).slice(2)}@test.local`;
    const user = await pool.query(
      `INSERT INTO users (email, email_normalized, password_hash, name, email_verified_at, free_search_used)
       VALUES ($1,$2,'x','Recovery Test',NOW(),FALSE) RETURNING id`, [email, email.toLowerCase()]
    );
    const userId = user.rows[0].id;
    const search = await pool.query(
      `INSERT INTO searches (user_id, query, location, filters, status)
       VALUES ($1,'cafe','Maputo',$2::jsonb,'failed') RETURNING id`,
      [userId, JSON.stringify({ ...filters, quotaMode: 'paid', limit: 20 })]
    );
    const searchId = search.rows[0].id;
    const periodStart = new Date(Date.now() - 1000).toISOString();
    const periodEnd = new Date(Date.now() + 86400000).toISOString();
    await pool.query(
      `INSERT INTO lead_quota_holds (user_id, search_id, period_start, period_end,
         reserved_count, committed_count, status, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,0,'held',$6)`,
      [userId, searchId, periodStart, periodEnd, reserved, `test:${searchId}`]
    );
    for (const lead of existing) {
      await pool.query(
        `INSERT INTO search_results (search_id,user_id,name,address,phone,email,website,
           rating,reviews_count,category,lat,lng,source_provider,external_id,raw_payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'dataforseo',$13,$14::jsonb)`,
        [searchId, userId, lead.name, lead.address || null, lead.phone || null, lead.email || null,
          lead.website || null, lead.rating || null, lead.reviewsCount || null, lead.category || null,
          lead.lat || null, lead.lng || null, lead.externalId || null, JSON.stringify(lead.raw || {})]
      );
    }
    const run = await pool.query(
      `INSERT INTO pending_remote_executions (user_id,search_id,provider_code,status,
         external_run_id,period_start,reserved_results,reserved_cost_micro_usd,reserved_api_calls,
         lease_owner,lease_expires_at)
       VALUES ($1,$2,'dataforseo','reconciling','test-task',$3,0,0,0,$4,
         clock_timestamp()+INTERVAL '1 minute') RETURNING *`,
      [userId, searchId, periodStart, reconciler.workerId]
    );
    return { userId, searchId, run: run.rows[0] };
  }

  async function cleanup(userId) { await pool.query('DELETE FROM users WHERE id=$1', [userId]).catch(() => {}); }

  async function installFailureTrigger(table, suffix, whenSql, operation = 'UPDATE') {
    const fn = `test_recovery_fail_${suffix}`;
    const trigger = `test_recovery_fail_trigger_${suffix}`;
    await pool.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'intentional reconciliation test failure'; END $$`);
    await pool.query(`CREATE TRIGGER ${trigger} BEFORE ${operation} ON ${table}
      FOR EACH ROW WHEN (${whenSql}) EXECUTE FUNCTION ${fn}()`);
    return async () => {
      await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON ${table}`);
      await pool.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    };
  }

  it('mapeia SQL, funde antes dos filtros, insere só os novos leads e mantém quota/ledger idempotentes', async () => {
    const f = await fixture({
      filters: { hasPhone: true, hasEmail: true, hasWebsite: false, noWebsite: true, minRating: 4, minReviews: 1 },
      existing: [{ name: 'Cafe Central', address: 'Av. Julius Nyerere 10', externalId: 'persisted-id' }],
    });
    try {
      await pool.query(
        `INSERT INTO provider_usage (user_id,provider_code,period_start,period_end)
         VALUES ($1,'dataforseo',$2,$2::timestamptz+INTERVAL '1 day')`,
        [f.userId, f.run.period_start]
      );
      const leads = [
        { name: 'Changed Recovered Name', address: 'Changed Recovered Address', phone: '+258 841234567', email: 'central@example.test', rating: 4.5, reviewsCount: 20, sourceProvider: 'dataforseo', externalId: 'persisted-id', raw: { placeId: 'p1' } },
        { name: 'New Cafe', address: 'Rua 1', phone: '+258 849876543', email: 'new@example.test', rating: 4.2, reviewsCount: 10, sourceProvider: 'dataforseo' },
        { name: 'Filtered Cafe', address: 'Rua 2', sourceProvider: 'dataforseo' },
      ];
      assert.deepEqual(await reconciler.resolveSuccess(f.run, {
        leads, results: 3, apiCalls: 1, costMicroUsd: '0',
      }), { ok: true });

      const rows = await pool.query(
        `SELECT name,phone,external_id,raw_payload FROM search_results WHERE search_id=$1 ORDER BY name`,
        [f.searchId]
      );
      assert.equal(rows.rows.length, 2);
      assert.equal(rows.rows.find((r) => r.name === 'Cafe Central').phone, '+258 841234567');
      assert.equal(rows.rows.find((r) => r.name === 'Cafe Central').external_id, 'persisted-id');
      assert.equal(Number(rows.rows.find((r) => r.name === 'Cafe Central').rating), 4.5);
      const hold = await pool.query('SELECT status,committed_count FROM lead_quota_holds WHERE search_id=$1', [f.searchId]);
      assert.equal(hold.rows[0].status, 'committed');
      assert.equal(hold.rows[0].committed_count, 2);
      const search = await pool.query('SELECT status,total_after_filters FROM searches WHERE id=$1', [f.searchId]);
      assert.equal(search.rows[0].status, 'completed');
      assert.equal(search.rows[0].total_after_filters, 2);
      const ledger = await pool.query('SELECT results_used FROM provider_usage WHERE user_id=$1 AND provider_code=$2', [f.userId, 'dataforseo']);
      assert.equal(ledger.rows[0].results_used, 3);
    } finally { await cleanup(f.userId); }
  });

  it('deduplica sem externalId e respeita o limite da reserva comercial', async () => {
    const f = await fixture({ reserved: 1 });
    try {
      await pool.query(
        `INSERT INTO provider_usage (user_id,provider_code,period_start,period_end)
         VALUES ($1,'dataforseo',$2,$2::timestamptz+INTERVAL '1 day')`,
        [f.userId, f.run.period_start]
      );
      await reconciler.resolveSuccess(f.run, {
        leads: [
          { name: 'Renamed Place', address: 'Rua 1', phone: '+258841111111', sourceProvider: 'dataforseo' },
          { name: 'Same Place', address: 'Another address', phone: '+258841111111', sourceProvider: 'tomtom' },
          { name: 'Over Limit Place', address: 'Rua 3', sourceProvider: 'dataforseo' },
        ], results: 3, apiCalls: 1, costMicroUsd: '0',
      });
      const rows = await pool.query('SELECT name FROM search_results WHERE search_id=$1 ORDER BY name', [f.searchId]);
      assert.equal(rows.rows.length, 1);
      const hold = await pool.query('SELECT committed_count FROM lead_quota_holds WHERE search_id=$1', [f.searchId]);
      assert.equal(hold.rows[0].committed_count, 1);
      const search = await pool.query('SELECT total_after_filters FROM searches WHERE id=$1', [f.searchId]);
      assert.equal(search.rows[0].total_after_filters, 1);
    } finally { await cleanup(f.userId); }
  });

  it('deduplica por website e por nome/endereço quando não há externalId', async () => {
    const f = await fixture({ reserved: 5 });
    try {
      await pool.query(
        `INSERT INTO provider_usage (user_id,provider_code,period_start,period_end)
         VALUES ($1,'dataforseo',$2,$2::timestamptz+INTERVAL '1 day')`,
        [f.userId, f.run.period_start]
      );
      await reconciler.resolveSuccess(f.run, {
        leads: [
          { name: 'Website Primary', website: 'https://unique.example.test', sourceProvider: 'dataforseo' },
          { name: 'Different Name', website: 'https://unique.example.test', sourceProvider: 'dataforseo' },
          { name: 'Address Primary', address: 'Rua do Mercado 42', sourceProvider: 'dataforseo' },
          { name: 'Address Primary', address: 'Rua do Mercado 42', sourceProvider: 'dataforseo' },
        ], results: 4, apiCalls: 1, costMicroUsd: '0',
      });
      const rows = await pool.query('SELECT name FROM search_results WHERE search_id=$1 ORDER BY name', [f.searchId]);
      assert.deepEqual(rows.rows.map((r) => r.name), ['Address Primary', 'Website Primary']);
    } finally { await cleanup(f.userId); }
  });

  it('preserva linhas históricas duplicadas e conta as linhas efetivamente persistidas', async () => {
    const f = await fixture({
      reserved: 5,
      existing: [
        { name: 'Legacy Duplicate', address: 'Rua 1', phone: '+258841234567' },
        { name: 'Legacy Duplicate', address: 'Rua 1', phone: '+258841234567' },
      ],
    });
    try {
      await pool.query(
        `INSERT INTO provider_usage (user_id,provider_code,period_start,period_end)
         VALUES ($1,'dataforseo',$2,$2::timestamptz+INTERVAL '1 day')`,
        [f.userId, f.run.period_start]
      );
      await reconciler.resolveSuccess(f.run, {
        leads: [{ name: 'Recovered New', address: 'Rua 2', sourceProvider: 'dataforseo' }],
        results: 1, apiCalls: 1, costMicroUsd: '0',
      });
      const rows = await pool.query('SELECT COUNT(*)::int AS n FROM search_results WHERE search_id=$1', [f.searchId]);
      assert.equal(rows.rows[0].n, 3);
      const search = await pool.query('SELECT total_after_filters FROM searches WHERE id=$1', [f.searchId]);
      assert.equal(search.rows[0].total_after_filters, 3);
      const hold = await pool.query('SELECT committed_count FROM lead_quota_holds WHERE search_id=$1', [f.searchId]);
      assert.equal(hold.rows[0].committed_count, 3);
    } finally { await cleanup(f.userId); }
  });

  it('replay após confirmação não acrescenta leads nem duplica utilização financeira', async () => {
    const f = await fixture();
    try {
      await pool.query(
        `INSERT INTO provider_usage (user_id,provider_code,period_start,period_end)
         VALUES ($1,'dataforseo',$2,$2::timestamptz+INTERVAL '1 day')`,
        [f.userId, f.run.period_start]
      );
      const actual = { leads: [{ name: 'Replay Cafe', address: 'Rua 1', sourceProvider: 'dataforseo' }], results: 1, apiCalls: 1, costMicroUsd: '0' };
      await reconciler.resolveSuccess(f.run, actual);
      const replay = await pool.query(
        `UPDATE pending_remote_executions SET status='reconciling', lease_owner=$2,
           lease_expires_at=clock_timestamp()+INTERVAL '1 minute' WHERE id=$1 RETURNING *`,
        [f.run.id, reconciler.workerId]
      );
      await reconciler.resolveSuccess(replay.rows[0], {
        ...actual,
        leads: [...actual.leads, { name: 'Arrived After Commit', address: 'Rua 2', sourceProvider: 'dataforseo' }],
      });
      const rows = await pool.query('SELECT COUNT(*)::int AS n FROM search_results WHERE search_id=$1', [f.searchId]);
      assert.equal(rows.rows[0].n, 1);
      const hold = await pool.query('SELECT committed_count FROM lead_quota_holds WHERE search_id=$1', [f.searchId]);
      assert.equal(hold.rows[0].committed_count, 1);
      const ledger = await pool.query('SELECT results_used FROM provider_usage WHERE user_id=$1 AND provider_code=$2', [f.userId, 'dataforseo']);
      assert.equal(ledger.rows[0].results_used, 1);
    } finally { await cleanup(f.userId); }
  });

  it('dois workers concorrentes só confirmam uma recuperação', async () => {
    const f = await fixture();
    try {
      await pool.query(
        `INSERT INTO provider_usage (user_id,provider_code,period_start,period_end)
         VALUES ($1,'dataforseo',$2,$2::timestamptz+INTERVAL '1 day')`,
        [f.userId, f.run.period_start]
      );
      const actual = { leads: [{ name: 'Concurrent Cafe', address: 'Rua 1', sourceProvider: 'dataforseo' }], results: 1, apiCalls: 1, costMicroUsd: '0' };
      const outcomes = await Promise.all([
        reconciler.resolveSuccess(f.run, actual),
        reconciler.resolveSuccess(f.run, actual),
      ]);
      assert.equal(outcomes.filter((x) => x.ok).length, 1);
      assert.equal(outcomes.filter((x) => x.reason === 'lease_lost').length, 1);
      const rows = await pool.query('SELECT COUNT(*)::int AS n FROM search_results WHERE search_id=$1', [f.searchId]);
      assert.equal(rows.rows[0].n, 1);
      const events = await pool.query("SELECT COUNT(*)::int AS n FROM provider_usage_events WHERE search_id=$1 AND provider_code='dataforseo'", [f.searchId]);
      assert.equal(events.rows[0].n, 1);
    } finally { await cleanup(f.userId); }
  });

  it('não persiste leads pagos quando a reserva comercial não existe', async () => {
    const f = await fixture({ existing: [] });
    try {
      await pool.query('DELETE FROM lead_quota_holds WHERE search_id=$1', [f.searchId]);
      await pool.query(
        `INSERT INTO provider_usage (user_id,provider_code,period_start,period_end)
         VALUES ($1,'dataforseo',$2,$2::timestamptz+INTERVAL '1 day')`,
        [f.userId, f.run.period_start]
      );
      await assert.rejects(reconciler.resolveSuccess(f.run, {
        leads: [{ name: 'No Hold', sourceProvider: 'dataforseo' }], results: 1, apiCalls: 1, costMicroUsd: '0',
      }), { code: 'LEAD_QUOTA_MISSING_HOLD' });
      const rows = await pool.query('SELECT COUNT(*)::int AS n FROM search_results WHERE search_id=$1', [f.searchId]);
      assert.equal(rows.rows[0].n, 0);
      const execution = await pool.query('SELECT status FROM pending_remote_executions WHERE id=$1', [f.run.id]);
      assert.equal(execution.rows[0].status, 'reconciling');
    } finally { await cleanup(f.userId); }
  });

  it('não resolve DataForSEO quando a resposta recuperada não contém uma lista de leads', async () => {
    const f = await fixture();
    try {
      await assert.rejects(reconciler.resolveSuccess(f.run, {
        results: 1, apiCalls: 1, costMicroUsd: '0',
      }), /no lead array/);
      const execution = await pool.query('SELECT status FROM pending_remote_executions WHERE id=$1', [f.run.id]);
      assert.equal(execution.rows[0].status, 'reconciling');
      const search = await pool.query('SELECT status FROM searches WHERE id=$1', [f.searchId]);
      assert.equal(search.rows[0].status, 'failed');
    } finally { await cleanup(f.userId); }
  });

  it('faz rollback de resultados e estado remoto quando a confirmação da quota falha', async () => {
    const f = await fixture();
    let removeTrigger;
    try {
      await pool.query(
        `INSERT INTO provider_usage (user_id,provider_code,period_start,period_end)
         VALUES ($1,'dataforseo',$2,$2::timestamptz+INTERVAL '1 day')`,
        [f.userId, f.run.period_start]
      );
      removeTrigger = await installFailureTrigger(
        'lead_quota_holds', f.searchId.replace(/-/g, ''), "NEW.status = 'committed'"
      );
      await assert.rejects(reconciler.resolveSuccess(f.run, {
        leads: [{ name: 'Must Roll Back', sourceProvider: 'dataforseo' }], results: 1, apiCalls: 1, costMicroUsd: '0',
      }), /intentional reconciliation test failure/);
      const rows = await pool.query('SELECT COUNT(*)::int AS n FROM search_results WHERE search_id=$1', [f.searchId]);
      assert.equal(rows.rows[0].n, 0);
      const hold = await pool.query('SELECT status,committed_count FROM lead_quota_holds WHERE search_id=$1', [f.searchId]);
      assert.equal(hold.rows[0].status, 'held');
      assert.equal(hold.rows[0].committed_count, 0);
      const execution = await pool.query('SELECT status FROM pending_remote_executions WHERE id=$1', [f.run.id]);
      assert.equal(execution.rows[0].status, 'reconciling');
    } finally {
      if (removeTrigger) await removeTrigger();
      await cleanup(f.userId);
    }
  });

  it('faz rollback comercial e remoto quando a persistência dos resultados falha', async () => {
    const f = await fixture();
    let removeTrigger;
    try {
      await pool.query(
        `INSERT INTO provider_usage (user_id,provider_code,period_start,period_end)
         VALUES ($1,'dataforseo',$2,$2::timestamptz+INTERVAL '1 day')`,
        [f.userId, f.run.period_start]
      );
      removeTrigger = await installFailureTrigger(
        'search_results', f.searchId.replace(/-/g, ''), `NEW.search_id = '${f.searchId}'::uuid`, 'INSERT'
      );
      await assert.rejects(reconciler.resolveSuccess(f.run, {
        leads: [{ name: 'Persistence Failure', sourceProvider: 'dataforseo' }], results: 1, apiCalls: 1, costMicroUsd: '0',
      }), /intentional reconciliation test failure/);
      const rows = await pool.query('SELECT COUNT(*)::int AS n FROM search_results WHERE search_id=$1', [f.searchId]);
      assert.equal(rows.rows[0].n, 0);
      const hold = await pool.query('SELECT status,committed_count FROM lead_quota_holds WHERE search_id=$1', [f.searchId]);
      assert.equal(hold.rows[0].status, 'held');
      assert.equal(hold.rows[0].committed_count, 0);
      const execution = await pool.query('SELECT status FROM pending_remote_executions WHERE id=$1', [f.run.id]);
      assert.equal(execution.rows[0].status, 'reconciling');
    } finally {
      if (removeTrigger) await removeTrigger();
      await cleanup(f.userId);
    }
  });

  it('faz rollback de resultados e quota quando o ledger financeiro falha', async () => {
    const f = await fixture();
    let removeTrigger;
    try {
      await pool.query(
        `INSERT INTO provider_usage (user_id,provider_code,period_start,period_end)
         VALUES ($1,'dataforseo',$2,$2::timestamptz+INTERVAL '1 day')`,
        [f.userId, f.run.period_start]
      );
      removeTrigger = await installFailureTrigger(
        'provider_usage', f.searchId.replace(/-/g, ''), `NEW.user_id = '${f.userId}'::uuid`
      );
      await assert.rejects(reconciler.resolveSuccess(f.run, {
        leads: [{ name: 'Financial Rollback', sourceProvider: 'dataforseo' }], results: 1, apiCalls: 1, costMicroUsd: '0',
      }), /intentional reconciliation test failure/);
      const rows = await pool.query('SELECT COUNT(*)::int AS n FROM search_results WHERE search_id=$1', [f.searchId]);
      assert.equal(rows.rows[0].n, 0);
      const hold = await pool.query('SELECT status,committed_count FROM lead_quota_holds WHERE search_id=$1', [f.searchId]);
      assert.equal(hold.rows[0].status, 'held');
      assert.equal(hold.rows[0].committed_count, 0);
      const usage = await pool.query('SELECT results_used FROM provider_usage WHERE user_id=$1 AND provider_code=$2', [f.userId, 'dataforseo']);
      assert.equal(usage.rows[0].results_used, 0);
      const execution = await pool.query('SELECT status FROM pending_remote_executions WHERE id=$1', [f.run.id]);
      assert.equal(execution.rows[0].status, 'reconciling');
    } finally {
      if (removeTrigger) await removeTrigger();
      await cleanup(f.userId);
    }
  });
});
