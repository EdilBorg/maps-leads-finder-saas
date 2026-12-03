/**
 * Behavioral tests for requestSent propagation through normalizeProviderResult.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeProviderResult } = require('../src/services/searchEngine');

describe('normalizeProviderResult preserves requestSent', () => {
  it('preserves requestSent=true', () => {
    const raw = {
      status: 'ok',
      results: [{ id: '1', title: 'Test' }],
      requestSent: true,
      metrics: { rawCount: 1, apiCalls: 1, geocodeCalls: 0 }
    };
    const result = normalizeProviderResult(raw);
    assert.equal(result.requestSent, true);
  });

  it('preserves requestSent=false', () => {
    const raw = {
      status: 'error',
      errorCode: 'CANCELLED',
      errorMessage: 'TomTom search cancelled',
      requestSent: false,
      metrics: { rawCount: 0, apiCalls: 0, geocodeCalls: 1 }
    };
    const result = normalizeProviderResult(raw);
    assert.equal(result.requestSent, false);
  });

  it('leaves requestSent undefined when absent', () => {
    const raw = {
      status: 'ok',
      results: [],
      metrics: { rawCount: 0, apiCalls: 0, geocodeCalls: 0 }
    };
    const result = normalizeProviderResult(raw);
    assert.equal(result.requestSent, undefined);
  });

  it('preserves requestSent in error results', () => {
    const raw = {
      status: 'error',
      errorCode: 'HTTP_ERROR',
      httpStatus: 500,
      requestSent: true,
      metrics: { rawCount: 0, apiCalls: 1, geocodeCalls: 0 }
    };
    const result = normalizeProviderResult(raw);
    assert.equal(result.requestSent, true);
    assert.equal(result.errorCode, 'HTTP_ERROR');
    assert.equal(result.httpStatus, 500);
  });

  it('preserves requestSent in empty results', () => {
    const raw = {
      status: 'empty',
      results: [],
      requestSent: false,
      metrics: { rawCount: 0, apiCalls: 0, geocodeCalls: 0 }
    };
    const result = normalizeProviderResult(raw);
    assert.equal(result.status, 'empty');
    assert.equal(result.requestSent, false);
  });

  it('requestSent survives through runProviderSafe', async () => {
    const { runProviderSafe } = require('../src/services/searchEngine');

    // Mock provider that returns requestSent
    const mockProvider = {
      code: 'test-provider',
      search: async () => ({
        status: 'error',
        errorCode: 'CANCELLED',
        requestSent: false,
        metrics: { apiCalls: 0 }
      })
    };

    const result = await runProviderSafe(mockProvider, {});
    assert.equal(result.code, 'test-provider');
    assert.equal(result.result.requestSent, false);
  });

});
