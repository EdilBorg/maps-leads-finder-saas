const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  executeSearch,
  providersForModality,
  classifySearchOutcome,
  normalizeProviderResult,
  runProviderSafe,
  PROVIDER_CODES,
} = require('../src/services/searchEngine');

function mockProvider(code, status, results, opts = {}) {
  return {
    code,
    async search() {
      if (opts.throwError) {
        const err = new Error(opts.throwMessage || 'boom');
        err.code = opts.throwCode || 'PROVIDER_ERROR';
        throw err;
      }
      if (Object.prototype.hasOwnProperty.call(opts, 'raw')) return opts.raw;
      return {
        status,
        results: results || [],
        errorCode: status === 'error' ? opts.errorCode || 'E' : null,
        errorMessage: status === 'error' ? opts.errorMessage || 'err' : null,
        errorStage: opts.errorStage || null,
        httpStatus: opts.httpStatus != null ? opts.httpStatus : null,
      };
    },
  };
}

function lead(name, externalId, sourceProvider, extra = {}) {
  return {
    name,
    address: extra.address || 'Rua 1',
    phone: extra.phone || null,
    email: extra.email || null,
    website: extra.website || null,
    rating: extra.rating != null ? extra.rating : 4,
    reviewsCount: extra.reviewsCount != null ? extra.reviewsCount : 10,
    category: 'test',
    lat: extra.lat != null ? extra.lat : 1,
    lng: extra.lng != null ? extra.lng : 1,
    sourceProvider,
    externalId,
  };
}

function baseInput(providers) {
  return { query: 'cafe', location: 'Lisboa', limit: 100, providers };
}

describe('classifySearchOutcome matrix', () => {
  it('results + results → completed/results', () => {
    assert.deepEqual(classifySearchOutcome(['ok', 'ok'], true), { outcome: 'results', searchStatus: 'completed' });
  });
  it('results + empty → completed/results', () => {
    assert.deepEqual(classifySearchOutcome(['ok', 'empty'], true), { outcome: 'results', searchStatus: 'completed' });
  });
  it('results + error → partial/results', () => {
    assert.deepEqual(classifySearchOutcome(['ok', 'error'], true), { outcome: 'results', searchStatus: 'partial' });
  });
  it('empty + empty → completed/no_results', () => {
    assert.deepEqual(classifySearchOutcome(['empty', 'empty'], false), { outcome: 'no_results', searchStatus: 'completed' });
  });
  it('empty + error → inconclusive / partial', () => {
    assert.deepEqual(classifySearchOutcome(['empty', 'error'], false), { outcome: 'inconclusive', searchStatus: 'partial' });
  });
  it('error + error → failed/error', () => {
    assert.deepEqual(classifySearchOutcome(['error', 'error'], false), { outcome: 'error', searchStatus: 'failed' });
  });
  it('not_configured + empty → inconclusive / partial', () => {
    assert.deepEqual(classifySearchOutcome(['not_configured', 'empty'], false), { outcome: 'inconclusive', searchStatus: 'partial' });
  });
  it('not_configured + results → partial/results', () => {
    assert.deepEqual(classifySearchOutcome(['not_configured', 'ok'], true), { outcome: 'results', searchStatus: 'partial' });
  });
  it('all not_configured → failed/error', () => {
    assert.deepEqual(classifySearchOutcome(['not_configured', 'not_configured'], false), { outcome: 'error', searchStatus: 'failed' });
  });
});

describe('normalizeProviderResult', () => {
  it('handles null and non-object', () => {
    assert.equal(normalizeProviderResult(null).status, 'error');
    assert.equal(normalizeProviderResult('x').status, 'error');
  });
  it('handles non-array results on ok', () => {
    const r = normalizeProviderResult({ status: 'ok', results: null });
    assert.ok(['ok', 'empty', 'error'].includes(r.status));
  });
  it('coerces ok with empty array to empty', () => {
    assert.equal(normalizeProviderResult({ status: 'ok', results: [] }).status, 'empty');
  });
  it('preserves errorStage and httpStatus from provider', () => {
    const r = normalizeProviderResult({ status: 'error', results: [], errorCode: 'HTTP_ERROR', errorStage: 'fetch', httpStatus: 502 });
    assert.equal(r.status, 'error');
    assert.equal(r.errorStage, 'fetch');
    assert.equal(r.httpStatus, 502);
  });
});

describe('runProviderSafe isolation', () => {
  it('captures thrown exceptions', async () => {
    const out = await runProviderSafe(mockProvider('apify', 'ok', [], { throwError: true, throwCode: 'HTTP_ERROR' }), { query: 'q', location: 'l', limit: 10 });
    assert.equal(out.result.status, 'error');
  });
  it('handles missing search function', async () => {
    const out = await runProviderSafe({ code: 'tomtom' }, { query: 'q', location: 'l', limit: 10 });
    assert.equal(out.result.status, 'error');
  });
});

describe('executeSearch full pipeline with mocked providers', () => {
  it('modality contract selects DataForSEO followed by TomTom top-up', () => {
    assert.deepEqual(providersForModality('standard'), PROVIDER_CODES);
    assert.deepEqual(PROVIDER_CODES, ['dataforseo', 'tomtom']);
  });

  it('normalizes and deduplicates DataForSEO before deciding whether TomTom is needed', async () => {
    let tomtomCalls = 0;
    const dfsRows = Array.from({ length: 99 }, (_, i) => lead(`Lead ${i}`, String(i), 'dataforseo', { lat: i, lng: i }));
    dfsRows[0].phone = '+351900000000';
    dfsRows.push(lead('Duplicate 0', 'dup-0', 'dataforseo', { phone: dfsRows[0].phone, lat: 0, lng: 0 }));
    const r = await executeSearch(baseInput({
      dataforseo: mockProvider('dataforseo', 'ok', dfsRows),
      tomtom: { code: 'tomtom', async search(criteria) { tomtomCalls++; assert.equal(criteria.limit, 1); return { status: 'ok', results: [lead('Top-up', 'tt-1', 'tomtom', { lat: 200, lng: 200 })] }; } },
    }));
    assert.equal(tomtomCalls, 1);
    assert.ok(r.results.length <= 100);
    assert.equal(r.results.length, r.totals.returned);
  });

  it('does not call TomTom when DataForSEO already fills the requested limit', async () => {
    let tomtomCalls = 0;
    const dfsRows = Array.from({ length: 100 }, (_, i) => lead(`Lead ${i}`, String(i), 'dataforseo', { lat: i, lng: i }));
    const r = await executeSearch(baseInput({
      dataforseo: mockProvider('dataforseo', 'ok', dfsRows),
      tomtom: { code: 'tomtom', async search() { tomtomCalls++; return { status: 'empty', results: [] }; } },
    }));
    assert.equal(tomtomCalls, 0);
    assert.equal(r.results.length, 100);
  });

  it('uses TomTom only as a complementary top-up after successful DataForSEO', async () => {
    const r = await executeSearch(baseInput({
      dataforseo: mockProvider('dataforseo', 'empty', []),
      tomtom: mockProvider('tomtom', 'ok', [lead('Top-up', 'tt-1', 'tomtom')]),
    }));
    assert.equal(r.outcome, 'results');
    assert.equal(r.results.length, 1);
    assert.deepEqual(r._providers.map((p) => p.code), ['dataforseo', 'tomtom']);
  });

  it('does not use TomTom as fallback when DataForSEO fails', async () => {
    let tomtomCalls = 0;
    const r = await executeSearch(baseInput({
      dataforseo: mockProvider('dataforseo', 'error', []),
      tomtom: { code: 'tomtom', async search() { tomtomCalls++; return { status: 'ok', results: [lead('Top-up', 'tt-1', 'tomtom')] }; } },
    }));
    assert.equal(tomtomCalls, 0);
    assert.equal(r._providers.find((p) => p.code === 'tomtom').status, 'skipped_primary_failed');
  });

  it('caps the returned results at the requested limit', async () => {
    const dfsRows = Array.from({ length: 700 }, (_, i) => lead(`Lead ${i}`, String(i), 'dataforseo', { lat: i, lng: i }));
    const r = await executeSearch({ ...baseInput({ dataforseo: mockProvider('dataforseo', 'ok', dfsRows) }), limit: 100 });
    assert.equal(r.results.length, 100);
    assert.equal(r.totals.returned, 100);
  });

  it('ignores legacy providers in the new search path', async () => {
    let legacyCalls = 0;
    const r = await executeSearch(baseInput({
      apify: { code: 'apify', async search() { legacyCalls++; return { status: 'ok', results: [lead('Old', 'a-1', 'apify')] }; } },
      brightdata: { code: 'brightdata', async search() { legacyCalls++; return { status: 'ok', results: [lead('Old', 'b-1', 'brightdata')] }; } },
      dataforseo: mockProvider('dataforseo', 'empty', []),
      tomtom: mockProvider('tomtom', 'empty', []),
    }));
    assert.equal(legacyCalls, 0);
    assert.ok(!r.results.some((item) => item.name === 'Old'));
  });
});
