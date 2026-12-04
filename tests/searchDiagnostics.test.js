const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const searchService = require('../src/services/searchService');
const poolModule = require('../src/db/pool');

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
});
