const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  PROVIDER_CODES,
  PROVIDER_MAX,
  normalizeLimit,
  ALLOWED_LIMITS,
  providerLimit,
  deduplicate,
  executeSearch,
  normalizeLead,
  normalizeProviderResult,
} = require('../src/services/searchEngine');

describe('new search engine', () => {
  it('uses dataforseo, tomtom', () => {
    assert.deepEqual(PROVIDER_CODES, ['dataforseo', 'tomtom']);
  });

  it('provider max limits for active path', () => {
    assert.equal(PROVIDER_MAX.dataforseo, 700);
    assert.equal(PROVIDER_MAX.tomtom, 100);
    assert.equal(providerLimit('dataforseo', 500), 700);
    assert.equal(providerLimit('tomtom', 300), 100);
    assert.equal(providerLimit('tomtom', 50), 100); // invalid limit normalized to 100
  });

  it('allows only 100-500 limits', () => {
    assert.deepEqual(ALLOWED_LIMITS, [100, 200, 300, 400, 500]);
    assert.equal(normalizeLimit(50), 100);
    assert.equal(normalizeLimit(100), 100);
    assert.equal(normalizeLimit(500), 500);
    assert.equal(normalizeLimit(999), 100);
  });

  it('merges complementary fields across providers', () => {
    const a = normalizeLead({
      name: 'Barbearia X', phone: '+351912000111', address: 'Lisboa',
      sourceProvider: 'dataforseo', externalId: 'a1',
    });
    const b = normalizeLead({
      name: 'Barbearia X', phone: '351912000111', website: 'https://barbearia.pt',
      address: 'Lisboa', sourceProvider: 'tomtom', externalId: 't1',
    });
    const out = deduplicate([a, b]);
    assert.equal(out.length, 1);
    assert.equal(out[0].website, 'https://barbearia.pt');
    assert.ok(out[0].sources.includes('dataforseo') || out[0].sources.includes('apify'));
    assert.ok(out[0].sources.includes('tomtom'));
  });

  it('does not merge same name with empty addresses', () => {
    const a = normalizeLead({
      name: 'Cafe Central', phone: null, address: null,
      sourceProvider: 'dataforseo', externalId: '1',
    });
    const b = normalizeLead({
      name: 'Cafe Central', phone: null, address: '',
      sourceProvider: 'tomtom', externalId: '2',
    });
    const out = deduplicate([a, b]);
    assert.equal(out.length, 2);
  });

  it('does not treat external ids as equal across providers', () => {
    const a = normalizeLead({
      name: 'Place A', phone: null, address: 'Street 1',
      sourceProvider: 'dataforseo', externalId: 'same-id',
    });
    const b = normalizeLead({
      name: 'Place B', phone: null, address: 'Street 2',
      sourceProvider: 'tomtom', externalId: 'same-id',
    });
    const out = deduplicate([a, b]);
    assert.equal(out.length, 2);
  });

  it('does not merge different businesses with similar generic names far apart', () => {
    const a = normalizeLead({
      name: 'Cafe', phone: null, address: 'Porto', lat: 41.15, lng: -8.61,
      sourceProvider: 'dataforseo', externalId: '1',
    });
    const b = normalizeLead({
      name: 'Cafe', phone: null, address: 'Lisboa', lat: 38.72, lng: -9.14,
      sourceProvider: 'tomtom', externalId: '2',
    });
    const out = deduplicate([a, b]);
    assert.equal(out.length, 2);
  });

  it('preserves provider diagnostics', () => {
    const n = normalizeProviderResult({
      status: 'error',
      results: [],
      errorCode: 'HTTP_ERROR',
      errorMessage: 'HTTP 403',
      errorStage: 'fetch',
      httpStatus: 403,
    });
    assert.equal(n.errorCode, 'HTTP_ERROR');
    assert.equal(n.errorStage, 'fetch');
    assert.equal(n.httpStatus, 403);
  });

  it('runs sequential dataforseo then tomtom and preserves primary on tomtom failure', async () => {
    const providers = {
      dataforseo: {
        code: 'dataforseo',
        search: async () => ({
          status: 'ok',
          results: [
            { name: 'A', phone: '911111111', address: 'R1', sourceProvider: 'dataforseo', externalId: '1' },
          ],
        }),
      },
      tomtom: {
        code: 'tomtom',
        search: async () => ({ status: 'error', results: [], errorCode: 'HTTP_ERROR', httpStatus: 500, errorStage: 'search' }),
      },
    };
    const result2 = await executeSearch({
      query: 'barbearias',
      location: 'Lisboa',
      limit: 100,
      providers,
      allowedProviders: ['dataforseo', 'tomtom'],
    });
    assert.ok(result2.results.length >= 1);
    assert.ok(['partial', 'completed'].includes(result2.searchStatus));
    const codes = result2._providers.map((p) => p.code).sort();
    assert.ok(codes.includes('dataforseo'));
    assert.ok(codes.includes('tomtom'));
    const tt = result2._providers.find((p) => p.code === 'tomtom');
    assert.equal(tt.errorCode, 'HTTP_ERROR');
  });

  it('fires onProviderProgress for active providers', async () => {
    const events = [];
    const providers = {
      dataforseo: {
        code: 'dataforseo',
        search: async () => ({ status: 'ok', results: [{ name: 'A', sourceProvider: 'dataforseo', externalId: '1', address: 'X' }] }),
      },
      tomtom: {
        code: 'tomtom',
        search: async () => ({ status: 'empty', results: [] }),
      },
    };
    await executeSearch(
      { query: 'q', location: 'l', limit: 100, providers, allowedProviders: ['dataforseo', 'tomtom'] },
      { onProviderProgress: (e) => events.push(e) }
    );
    const codes = new Set(events.map((e) => e.code));
    assert.ok(codes.has('dataforseo'));
    // TomTom may be skipped if DFS already filled limit (1 result of 100) — progress still may include running for dfs
    assert.ok(events.some((e) => e.status === 'running'));
    assert.ok(events.some((e) => e.status === 'ok' || e.count > 0));
  });

  it('respects abort signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await executeSearch(
      {
        query: 'x',
        location: 'y',
        limit: 100,
        providers: {
          apify: { code: 'apify', search: async () => ({ status: 'ok', results: [{ name: 'Z', sourceProvider: 'dataforseo', externalId: 'z' }] }) },
          tomtom: { code: 'tomtom', search: async () => ({ status: 'ok', results: [] }) },
          brightdata: { code: 'brightdata', search: async () => ({ status: 'ok', results: [] }) },
        },
      },
      { signal: controller.signal }
    );
    assert.equal(result.searchStatus, 'cancelled');
    assert.equal(result.results.length, 0);
  });

  it('never exceeds global limit', async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({
      name: 'Shop ' + i,
      phone: '900000' + String(i).padStart(4, '0'),
      address: 'Addr ' + i,
      sourceProvider: 'dataforseo',
      externalId: 'id' + i,
    }));
    const result = await executeSearch({
      query: 'loja',
      location: 'Lisboa',
      limit: 100,
      providers: {
        dataforseo: { code: 'dataforseo', search: async () => ({ status: 'ok', results: many }) },
        tomtom: { code: 'tomtom', search: async () => ({ status: 'empty', results: [] }) },

      },
    });
    assert.ok(result.results.length <= 100);
  });

  it('always requests DataForSEO depth 700 and caps the final result count at the client limit', async () => {
    for (const requestedLimit of [100, 200, 300, 400, 500]) {
      const seen = {};
      const providers = {
        dataforseo: {
          code: 'dataforseo',
          search: async (c) => {
            seen.dataforseo = c.limit;
            seen.requestedLimit = c.requestedLimit;
            return { status: 'ok', results: Array.from({ length: 700 }, (_, i) => ({
              name: `Business ${i}`, address: `Address ${i}`, sourceProvider: 'dataforseo', externalId: `dfs-${i}`,
            })) };
          },
        },
        tomtom: {
          code: 'tomtom',
          search: async (c) => { seen.tomtom = c.limit; return { status: 'empty', results: [] }; },
        },
      };
      const result = await executeSearch({ query: 'q', location: 'l', limit: requestedLimit, providers, allowedProviders: ['dataforseo', 'tomtom'] });
      assert.equal(seen.dataforseo, 700);
      assert.equal(seen.requestedLimit, requestedLimit);
      assert.equal(seen.tomtom, undefined);
      assert.equal(result.results.length, requestedLimit);
      assert.equal(result.totals.limit, requestedLimit);
    }
  });
});
