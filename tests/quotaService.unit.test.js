const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_PAID_LIMITS } = require('../src/services/quotaService');
const { okResult } = require('../src/services/providers/baseProvider');
const { PROVIDER_CODES } = require('../src/services/searchEngine');
const searchQuotaService = require('../src/services/searchQuotaService');

describe('quotaService constants', () => {
  it('default paid limits independent', () => {
    assert.equal(DEFAULT_PAID_LIMITS.apify.maxResults, 1000);
    assert.equal(DEFAULT_PAID_LIMITS.brightdata.maxResults, 1500);
    assert.equal(DEFAULT_PAID_LIMITS.tomtom.maxResults, null);
  });
});

describe('commercial search unit cost', () => {
  it('charges 1 unit for requested limits of 100, 200 and 300', () => {
    for (const limit of [100, 200, 300]) assert.equal(searchQuotaService.calculateSearchUnits(limit), 1);
  });
  it('charges 2 units for requests from 301 through 500, including 350, 400 and 500', () => {
    assert.equal(searchQuotaService.calculateSearchUnits(301), 2);
    assert.equal(searchQuotaService.calculateSearchUnits(350), 2);
    assert.equal(searchQuotaService.calculateSearchUnits(400), 2);
    assert.equal(searchQuotaService.calculateSearchUnits(500), 2);
  });
  it('rejects invalid ranges and separately rejects choices outside the client contract', () => {
    for (const limit of [0, 50, 301.5, 600, 'abc']) {
      assert.throws(() => searchQuotaService.calculateSearchUnits(limit), { code: 'VALIDATION' });
    }
    for (const limit of [301, 350]) {
      assert.throws(() => searchQuotaService.validateSearchLimit(limit), { code: 'VALIDATION' });
    }
  });
  it('keeps uncertain remote requests reserved and recognizes sent calls', () => {
    assert.equal(searchQuotaService.classifyProviderState([{ code: 'tomtom', status: 'running' }]), 'pending_remote');
    assert.equal(searchQuotaService.classifyProviderState([{ code: 'tomtom', requestSent: true }]), 'sent');
    assert.equal(searchQuotaService.classifyProviderState([{ code: 'dataforseo', metrics: { pendingRemote: true } }]), 'pending_remote');
    assert.equal(searchQuotaService.classifyProviderState([{ code: 'dataforseo', status: 'empty' }]), 'unknown');
    assert.equal(searchQuotaService.classifyProviderState([{
      code: 'dataforseo', status: 'error', requestSent: false, pendingRemote: false,
      metrics: { apiCalls: 0, requestSent: false, pendingRemote: false },
    }]), 'not_sent');
    assert.equal(searchQuotaService.classifyProviderState([{
      code: 'dataforseo', status: 'empty', requestSent: true, metrics: { apiCalls: 1 },
    }]), 'sent');
  });
});

describe('okResult metrics', () => {
  it('attaches metrics', () => {
    const r = okResult([{ name: 'A' }], { rawCount: 5, apiCalls: 2, geocodeCalls: 1 });
    assert.equal(r.metrics.rawCount, 5);
    assert.equal(r.metrics.apiCalls, 2);
  });
  it('works without metrics', () => {
    assert.equal(okResult([]).status, 'empty');
  });
});

describe('searchEngine providers', () => {
  it('limits new searches to DataForSEO and TomTom', () => {
    assert.deepEqual(PROVIDER_CODES, ['dataforseo', 'tomtom']);
  });
});

describe('initial provider progress', () => {
  it('initializes only DataForSEO and TomTom and marks unauthorized providers skipped', () => {
    const { initialProviderProgress } = require('../src/services/searchService');
    assert.deepEqual(initialProviderProgress([
      { code: 'dataforseo', allowed: true },
      { code: 'tomtom', allowed: false, reason: 'quota_exhausted' },
      { code: 'apify', allowed: true },
      { code: 'brightdata', allowed: true },
    ]), [
      { code: 'dataforseo', status: 'pending', count: 0 },
      { code: 'tomtom', status: 'skipped_quota', count: 0, reason: 'quota_exhausted' },
    ]);
  });
});
