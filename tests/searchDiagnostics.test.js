const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const searchService = require('../src/services/searchService');
const poolModule = require('../src/db/pool');
const searchRouter = require('../src/routes/search');

function withPool(query, fn) {
  const original = poolModule.getPool;
  poolModule.getPool = () => ({ query });
  return Promise.resolve().then(fn).finally(() => { poolModule.getPool = original; });
}

describe('search diagnostics sanitization', () => {
  it('distinguishes unavailable, auth, HTTP/API, empty, pending and skipped providers', () => {
    const row = {
      id: 'search-1', status: 'partial', total_raw: 9, total_normalized: 8,
      total_after_dedup: 7, total_after_filters: 6, error_summary: null,
      providers_used: [
        { code: 'dataforseo', status: 'not_configured' },
        { code: 'dataforseo', status: 'error', errorCode: 'AUTH_ERROR', httpStatus: 401 },
        { code: 'dataforseo', status: 'error', errorCode: 'API_ERROR', httpStatus: 500 },
        { code: 'dataforseo', status: 'empty', count: 0 },
        { code: 'tomtom', status: 'skipped_sufficient', count: 0 },
        { code: 'tomtom', status: 'error', pendingRemote: true, metrics: { rawCount: 0 } },
      ],
    };
    const out = searchService.buildSearchDiagnostics(row);
    assert.deepEqual(out.providers.map((p) => p.state), [
      'not_configured', 'authentication_rejected', 'api_error', 'completed_empty', 'skipped', 'task_pending',
    ]);
    assert.equal(out.providers[1].errorCode, 'AUTH_ERROR');
    assert.equal(out.providers[2].errorCode, 'API_ERROR');
    assert.deepEqual(out.totals, { received: 9, normalized: 8, deduplicated: 7, stored: 6 });
  });

  it('does not return credentials, free-form messages, remote ids or lead data', () => {
    const out = searchService.buildSearchDiagnostics({
      id: 's', status: 'failed', total_after_filters: 0,
      error_summary: 'persist_failure',
      providers_used: [{
        code: 'dataforseo', status: 'error', errorCode: 'UNRECOGNIZED_SECRET',
        errorMessage: 'Basic abc123 password=secret https://host/?key=secret',
        externalRunId: 'remote-private-id', metrics: { rawCount: 2, apiCalls: 1 },
        lead: { email: 'person@example.com' },
      }],
    });
    const serialized = JSON.stringify(out);
    for (const secret of ['abc123', 'password', 'secret', 'remote-private-id', 'person@example.com']) {
      assert.equal(serialized.includes(secret), false);
    }
    assert.equal(out.providers[0].errorCode, undefined);
    assert.equal(out.persistence, 'error');
  });

  it('reports confirmed HTTP errors, timeouts, empty results and persistence failures', () => {
    const out = searchService.buildSearchDiagnostics({
      id: 's', status: 'failed', error_summary: 'persist_failure', total_after_filters: 0,
      providers_used: [
        { code: 'dataforseo', status: 'error', errorCode: 'HTTP_ERROR', httpStatus: 502 },
        { code: 'tomtom', status: 'error', errorCode: 'TIMEOUT', metrics: { rawCount: 0 } },
        { code: 'dataforseo', status: 'empty', metrics: { rawCount: 0 } },
      ],
    });
    assert.deepEqual(out.providers.map((p) => p.state), ['http_error', 'timeout', 'completed_empty']);
    assert.equal(out.providers[0].httpStatus, 502);
    assert.equal(out.persistence, 'error');
  });

  it('queries diagnostics with both search id and owner id', async () => {
    const original = poolModule.getPool;
    let captured;
    poolModule.getPool = () => ({ query: async (sql, params) => {
      captured = { sql, params };
      return { rows: [] };
    } });
    try {
      const result = await searchService.getSearchDiagnostics('owner-a', 'search-b');
      assert.equal(result, null);
      assert.match(captured.sql, /WHERE id=\$1 AND user_id=\$2/);
      assert.deepEqual(captured.params, ['search-b', 'owner-a']);
    } finally {
      poolModule.getPool = original;
    }
  });

  it('returns generic error summaries for failed and cancelled searches and null otherwise', async () => {
    const values = [
      { status: 'completed', error_summary: null },
      { status: 'failed', error_summary: null },
      { status: 'failed', error_summary: 'financial_reconcile_failed:{"message":"password=secret"}' },
      { status: 'cancelled', error_summary: 'cancelled_by_user' },
      { status: 'failed', error_summary: 'provider blew up: token=private' },
    ];
    await withPool(async () => ({ rows: [{
      id: 's', query: 'cafe', location: 'Maputo', filters: {}, providers_used: [],
      total_raw: 0, total_normalized: 0, total_after_dedup: 0, total_after_filters: 0,
      created_at: null, started_at: null, completed_at: null,
      ...values.shift(),
    }] }), async () => {
      const noError = await searchService.getSearchStatus('u', 's');
      const failedWithoutSummary = await searchService.getSearchStatus('u', 's');
      const failed = await searchService.getSearchStatus('u', 's');
      const cancelled = await searchService.getSearchStatus('u', 's');
      const providerFailure = await searchService.getSearchStatus('u', 's');
      assert.equal(noError.errorSummary, null);
      assert.equal(failedWithoutSummary.errorSummary, null);
      assert.equal(failed.errorSummary, 'Não foi possível concluir a pesquisa. Tenta novamente mais tarde.');
      assert.equal(cancelled.errorSummary, 'Pesquisa cancelada pelo utilizador.');
      assert.equal(providerFailure.errorSummary, 'Não foi possível concluir a pesquisa. Tenta novamente mais tarde.');
      assert.doesNotMatch(JSON.stringify([failed, cancelled, providerFailure]), /financial_reconcile_failed|password=secret|token=private/);
    });
  });

  it('preserves the existing status and results response fields while sanitizing providers', async () => {
    const searchRow = {
      id: 's', query: 'cafe', location: 'Maputo', filters: { limit: 100 }, status: 'completed',
      providers_used: [{
        code: 'tomtom', status: 'ok', count: 3, errorMessage: 'token=must-not-leak',
        metrics: { rawCount: 3, apiCalls: 1, secret: 'must-not-leak' },
        externalRunId: 'private-task-id',
      }],
      total_raw: 3, total_normalized: 3, total_after_dedup: 3, total_after_filters: 3,
      created_at: null, started_at: null, completed_at: null,
    };
    await withPool(async (sql) => ({
      rows: sql.includes('FROM search_results') ? [] : [searchRow],
    }), async () => {
      const status = await searchService.getSearchStatus('owner', 's');
      const results = await searchService.getSearchResults('owner', 's');
      assert.equal(status.searchId, 's');
      assert.equal(status.status, 'completed');
      assert.deepEqual(status.totals, { raw: 3, normalized: 3, afterDedup: 3, afterFilters: 3, limit: 100 });
      assert.equal(status.errorSummary, null);
      assert.equal(status.providers[0].received, 3);
      assert.equal(results.search.resultsCount, 3);
      assert.deepEqual(results.results, []);
      assert.equal(results.providers[0].apiCalls, 1);
      assert.deepEqual(results.totals, { raw: 3, normalized: 3, afterDedup: 3, afterFilters: 3 });
      assert.doesNotMatch(JSON.stringify([status, results]), /must-not-leak|private-task-id/);
    });
  });

  it('discards unknown provider statuses, error codes, stages and metric keys', () => {
    const out = searchService.buildSearchDiagnostics({
      id: 's', status: 'token=untrusted', error_summary: null,
      providers_used: [{
        code: 'tomtom', status: 'token=secret', errorCode: 'SECRET_API_KEY',
        errorStage: 'password',
        metrics: {
          apiCalls: 1, rawCount: 2, geocodeCalls: 0,
          accessToken: 'secret', url: 'https://user:pass@example.test/?key=secret', payload: { email: 'p@example.test' },
        },
        externalRunId: 'remote-secret-id',
      }],
    });
    const serialized = JSON.stringify(out);
    for (const secret of ['secret', 'password', 'remote-secret-id', 'p@example.test', 'example.test']) {
      assert.equal(serialized.includes(secret), false);
    }
    assert.equal(out.providers[0].status, 'unknown');
    assert.equal(out.status, 'unknown');
    assert.equal(out.providers[0].errorCode, undefined);
    assert.equal(out.providers[0].errorStage, undefined);
    assert.deepEqual(out.providers[0].apiCalls, 1);
    assert.equal(out.providers[0].url, undefined);
    assert.equal(out.providers[0].payload, undefined);
  });
});

describe('search diagnostics route access control', () => {
  const route = searchRouter.stack.find((layer) => layer.route && layer.route.path === '/:id/diagnostics').route;
  const handlers = route.stack.map((layer) => layer.handle);

  async function dispatch(session) {
    let response = { statusCode: 200, body: null };
    const req = { session, params: { id: '123e4567-e89b-42d3-a456-426614174000' } };
    const res = {
      status(code) { response.statusCode = code; return this; },
      json(body) { response.body = body; return this; },
    };
    async function run(index) {
      if (index >= handlers.length) return;
      let nextCalled = false;
      const result = handlers[index](req, res, () => { nextCalled = true; });
      if (result && typeof result.then === 'function') await result;
      if (nextCalled) await run(index + 1);
    }
    await run(0);
    return response;
  }

  it('rejects unauthenticated and unverified users before querying', async () => {
    let queries = 0;
    await withPool(async () => { queries += 1; return { rows: [] }; }, async () => {
      assert.equal((await dispatch(null)).statusCode, 401);
      assert.equal((await dispatch({ userId: 'user-a', emailVerified: false })).statusCode, 403);
      assert.equal(queries, 0);
    });
  });

  it('returns 404 for another account and scopes the query by search and owner', async () => {
    let queryParams;
    await withPool(async (_sql, params) => {
      queryParams = params;
      return { rows: [] };
    }, async () => {
      const response = await dispatch({ userId: 'user-a', emailVerified: true });
      assert.equal(response.statusCode, 404);
      assert.deepEqual(queryParams, ['123e4567-e89b-42d3-a456-426614174000', 'user-a']);
    });
  });
});
