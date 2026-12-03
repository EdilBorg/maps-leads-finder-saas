/**
 * End-to-end TomTom request accounting through the production search pipeline.
 * PostgreSQL cases require ALLOW_DB_TESTS=1 and a database whose name ends in _test.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { shouldRunDbIntegration, assertSafeTestDatabase } = require('./helpers/testDbGuard');
const { executeSearch } = require('../src/services/searchEngine');

const RUN = shouldRunDbIntegration();

function mockTomTomFetch({ discoverFails = false, geocodeFails = false, beforeDiscover = null } = {}) {
  let discoverRequests = 0;
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/search/2/geocode/')) {
      if (geocodeFails) return { ok: true, json: async () => ({ results: [] }) };
      return { ok: true, json: async () => ({ results: [{ position: { lat: -25.97, lon: 32.58 } }] }) };
    }
    if (u.includes('/places/discover')) {
      discoverRequests += 1;
      if (beforeDiscover) await beforeDiscover();
      if (discoverFails) return { ok: false, status: 500, text: async () => 'server error' };
      return {
        ok: true,
        json: async () => ({ results: [{ id: `tt-${discoverRequests}`, title: 'TomTom Cafe', address: { freeformAddress: 'Maputo' }, position: { coordinates: [32.58, -25.97] } }] }),
      };
    }
    throw new Error(`Unexpected TomTom URL: ${u}`);
  };
  return () => discoverRequests;
}

function emptyDataForSeo() {
  return { code: 'dataforseo', async search() {
    return { status: 'empty', results: [], metrics: { rawCount: 0, apiCalls: 1, geocodeCalls: 0 } };
  } };
}

describe('TomTom requestSent through the production search engine', () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.TOMTOM_API_KEY;
  after(() => {
    global.fetch = originalFetch;
    if (originalKey == null) delete process.env.TOMTOM_API_KEY;
    else process.env.TOMTOM_API_KEY = originalKey;
  });

  it('real provider -> normalizeProviderResult -> runProviderSafe -> executeSearch preserves sent request metrics', async () => {
    process.env.TOMTOM_API_KEY = 'tomtom-integration-test-key';
    const discoverRequests = mockTomTomFetch();
    const tomtom = require('../src/services/providers/tomtomProvider');
    const result = await executeSearch({
      query: 'cafe', location: 'Maputo', limit: 10, allowedProviders: ['dataforseo', 'tomtom'],
      providers: { dataforseo: emptyDataForSeo(), tomtom },
    });

    const provider = result._providers.find((p) => p.code === 'tomtom');
    assert.equal(discoverRequests(), 1);
    assert.equal(provider.requestSent, true);
    assert.equal(provider.metrics.apiCalls, 1);
  });

  it('does not start TomTom when the primary finishes after cancellation', async () => {
    process.env.TOMTOM_API_KEY = 'tomtom-integration-test-key';
    const controller = new AbortController();
    const discoverRequests = mockTomTomFetch();
    const tomtom = require('../src/services/providers/tomtomProvider');
    const result = await executeSearch({
      query: 'cafe', location: 'Unknown Place', limit: 10, allowedProviders: ['dataforseo', 'tomtom'],
      providers: {
        dataforseo: { code: 'dataforseo', async search() {
          controller.abort();
          return { status: 'empty', results: [], metrics: { rawCount: 0, apiCalls: 1, geocodeCalls: 0 } };
        } },
        tomtom,
      },
    }, { signal: controller.signal });

    const provider = result._providers.find((p) => p.code === 'tomtom');
    assert.equal(discoverRequests(), 0);
    assert.equal(provider, undefined);
  });
});

describe('TomTom search service reconciliation in PostgreSQL', { skip: !RUN }, () => {
  let pool;
  let searchService;
  const originalFetch = global.fetch;
  const originalKey = process.env.TOMTOM_API_KEY;

  before(() => {
    assertSafeTestDatabase();
    pool = require('../src/db/pool').getPool();
    searchService = require('../src/services/searchService');
    process.env.TOMTOM_API_KEY = 'tomtom-integration-test-key';
  });

  after(async () => {
    global.fetch = originalFetch;
    if (originalKey == null) delete process.env.TOMTOM_API_KEY;
    else process.env.TOMTOM_API_KEY = originalKey;
    if (pool) await pool.end().catch(() => {});
  });

  async function createUser() {
    const email = `tomtom_flow_${Date.now()}_${Math.random().toString(16).slice(2)}@test.local`;
    const { rows } = await pool.query(
      `INSERT INTO users (email, email_normalized, password_hash, name, email_verified_at, free_search_used)
       VALUES ($1, $2, 'x', 'TomTom Integration', NOW(), FALSE) RETURNING id`,
      [email, email.toLowerCase()]
    );
    return rows[0].id;
  }

  async function snapshotGlobalUsage() {
    const periodStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    const { rows } = await pool.query(
      `SELECT calls_used,calls_reserved FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`,
      [periodStart]
    );
    return { periodStart, row: rows[0] || null };
  }

  async function cleanup(userId, snapshot) {
    await pool.query('DELETE FROM provider_global_usage_events WHERE user_id=$1', [userId]).catch(() => {});
    await pool.query('DELETE FROM searches WHERE user_id=$1', [userId]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id=$1', [userId]).catch(() => {});
    if (snapshot.row) {
      await pool.query(
        `UPDATE provider_global_usage SET calls_used=$2,calls_reserved=$3
         WHERE provider_code='tomtom' AND period_start=$1`,
        [snapshot.periodStart, snapshot.row.calls_used, snapshot.row.calls_reserved]
      );
    } else {
      await pool.query(
        `DELETE FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`,
        [snapshot.periodStart]
      );
    }
  }

  async function runFlow(userId, fetchOptions, searchLabel) {
    let searchId = null;
    const discoverRequests = mockTomTomFetch({
      ...fetchOptions,
      beforeDiscover: fetchOptions.beforeDiscover
        ? () => fetchOptions.beforeDiscover(searchId)
        : null,
    });
    const { executeSearch: realExecuteSearch } = require('../src/services/searchEngine');
    let engineResult;
    const output = await searchService.runAndPersist({
      userId, query: 'cafe', location: searchLabel, limit: 100,
      executeSearchFn: (input, opts) => realExecuteSearch({
        ...input,
        allowedProviders: ['dataforseo', 'tomtom'],
        providers: { dataforseo: emptyDataForSeo(), tomtom: require('../src/services/providers/tomtomProvider') },
      }, opts).then((result) => { engineResult = result; return result; }),
    });
    searchId = output.searchId;
    return { output, engineResult, discoverRequests: discoverRequests() };
  }

  async function usageFor(searchId) {
    const { rows } = await pool.query(
      `SELECT e.calls_delta, e.idempotency_key, e.period_start, u.calls_used
       FROM provider_global_usage_events e
       JOIN provider_global_usage u USING (provider_code, period_start)
       WHERE e.search_id=$1 AND e.provider_code='tomtom' AND e.event_type IN ('commit', 'release')`,
      [searchId]
    );
    return rows;
  }

  it('sent Discover request reaches real reconciliation with apiCalls=1 and persists one call', async () => {
    const snapshot = await snapshotGlobalUsage();
    const userId = await createUser();
    try {
      const { output, engineResult, discoverRequests } = await runFlow(userId, {}, `Maputo sent ${userId}`);
      assert.equal(discoverRequests, 1);
      const provider = engineResult._providers.find((p) => p.code === 'tomtom');
      assert.equal(provider.requestSent, true);
      assert.equal(provider.metrics.apiCalls, 1);

      const usage = await usageFor(output.searchId);
      assert.equal(usage.length, 1);
      assert.equal(Number(usage[0].calls_delta), 1);
      assert.equal(Number(usage[0].calls_used), Number(snapshot.row?.calls_used || 0) + 1);

      const metrics = { tomtom: provider.metrics };
      const reserve = { periodStart: new Date(usage[0].period_start).toISOString(), reservedCalls: 0 };
      await require('../src/services/quotaService').commitTrialGlobalTomTom(userId, output.searchId, reserve, metrics);
      const afterReplay = await usageFor(output.searchId);
      assert.equal(afterReplay.length, 1);
      assert.equal(Number(afterReplay[0].calls_used), Number(snapshot.row?.calls_used || 0) + 1, 'replaying the same operation must not double count');
    } finally { await cleanup(userId, snapshot); }
  });

  it('persists remote intent and protects all reservations before invoking Discover HTTP', async () => {
    const snapshot = await snapshotGlobalUsage();
    const userId = await createUser();
    let observedResolve;
    let observedError = null;
    const observed = new Promise((resolve) => { observedResolve = resolve; });
    try {
      const { output, discoverRequests } = await runFlow(userId, {
        beforeDiscover: async (searchId) => {
          try {
            if (!searchId) {
              const { rows } = await pool.query(
                `SELECT id FROM searches WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`, [userId]
              );
              searchId = rows[0] && rows[0].id;
            }
            assert.ok(searchId, 'searchId must be assigned before the provider HTTP call');
            const { rows: remote } = await pool.query(
              `SELECT status,metadata FROM pending_remote_executions WHERE user_id=$1 AND search_id=$2 AND provider_code='tomtom'`,
              [userId, searchId]
            );
            assert.equal(remote.length, 1);
            assert.equal(remote[0].status, 'intervention');
            assert.equal(remote[0].metadata.requestSent, false);
            const { rows: commercial } = await pool.query(
              `SELECT status FROM search_quota_holds WHERE user_id=$1 AND search_id=$2`, [userId, searchId]
            );
            assert.equal(commercial[0].status, 'pending_remote');
            const { rows: global } = await pool.query(
              `SELECT calls_reserved FROM provider_global_usage WHERE provider_code='tomtom' AND period_start=$1`, [snapshot.periodStart]
            );
            assert.equal(Number(global[0].calls_reserved), Number(snapshot.row?.calls_reserved || 0) + 1);
            observedResolve();
          } catch (err) { observedError = err; observedResolve(); throw err; }
        },
      }, `Maputo intent ${userId}`);
      await observed;
      if (observedError) throw observedError;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const { rows } = await pool.query(`SELECT status FROM searches WHERE id=$1`, [output.searchId]);
        if (rows[0] && rows[0].status !== 'running') break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(discoverRequests, 1);
      assert.ok(output.searchId);
    } finally { await cleanup(userId, snapshot); }
  });

  it('unsent Discover request reaches real reconciliation with apiCalls=0 and leaves quota unchanged', async () => {
    const snapshot = await snapshotGlobalUsage();
    const userId = await createUser();
    const savedKey = process.env.TOMTOM_API_KEY;
    try {
      delete process.env.TOMTOM_API_KEY;
      const { output, engineResult, discoverRequests } = await runFlow(userId, {}, `Unknown Place ${userId}`);
      assert.equal(discoverRequests, 0);
      const provider = engineResult._providers.find((p) => p.code === 'tomtom');
      assert.notEqual(provider.requestSent, true);
      assert.equal(provider.metrics.apiCalls, 0);
      const usage = await usageFor(output.searchId);
      assert.equal(usage.length, 1);
      assert.equal(Number(usage[0].calls_delta), 0);
      assert.equal(Number(usage[0].calls_used), Number(snapshot.row?.calls_used || 0));
    } finally {
      if (savedKey == null) delete process.env.TOMTOM_API_KEY;
      else process.env.TOMTOM_API_KEY = savedKey;
      await cleanup(userId, snapshot);
    }
  });
});
