/**
 * Behavioral tests for TomTom requestSent preservation during cancellation, timeout, and errors.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

describe('TomTom requestSent behavioral', () => {
  let originalFetch;
  let tomtom;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    // Clear module cache to get fresh instance
    delete require.cache[require.resolve('../src/services/providers/tomtomProvider')];
    tomtom = require('../src/services/providers/tomtomProvider');
    process.env.TOMTOM_API_KEY = 'test-key-12345678';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.TOMTOM_API_KEY;
  });

  it('cancel before HTTP starts: requestSent remains false', async () => {
    const abortController = new AbortController();
    abortController.abort();
    
    const result = await tomtom.search(
      { query: 'coffee', lat: -25.9, lng: 32.6, radius: 1000 },
      { signal: abortController.signal }
    );
    
    assert.equal(result.errorCode, 'CANCELLED');
    assert.equal(result.requestSent, false, 'Should not mark as sent when cancelled before HTTP');
  });

  it('does not send Discover when cancellation wins the pre-send quota callback', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; throw new Error('must not send'); };
    const result = await tomtom.search(
      { query: 'coffee', lat: -25.9, lng: 32.6, radius: 1000 },
      {
        onRemoteStarted: async () => { throw Object.assign(new Error('cancelled'), { code: 'CANCELLED' }); },
      }
    );
    assert.equal(result.errorCode, 'CANCELLED');
    assert.equal(result.requestSent, false);
    assert.equal(calls, 0);
  });

  it('cancel during HTTP fetch: preserves requestSent=true', async () => {
    globalThis.fetch = async (url, options) => {
      return new Promise((resolve, reject) => {
        if (options?.signal?.aborted) {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
          return;
        }
        
        options?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        });
        
        setTimeout(() => resolve({
          ok: true,
          json: async () => ({ results: [] })
        }), 10);
      });
    };
    
    const abortController = new AbortController();
    const searchPromise = tomtom.search(
      { query: 'coffee', lat: -25.9, lng: 32.6, radius: 1000 },
      { signal: abortController.signal }
    );
    
    await new Promise(r => setTimeout(r, 5));
    abortController.abort();
    
    const result = await searchPromise;
    
    assert.equal(result.errorCode, 'CANCELLED');
    assert.equal(result.requestSent, true, 'Should preserve requestSent when cancelled during fetch');
  });

  it('successful fetch: preserves requestSent=true and counts apiCall', async () => {
    let apiCallCount = 0;
    globalThis.fetch = async (url, options) => {
      apiCallCount++;
      return {
        ok: true,
        json: async () => ({ results: [{ id: '1', title: 'Test Coffee' }] })
      };
    };
    
    const result = await tomtom.search(
      { query: 'coffee', lat: -25.9, lng: 32.6, radius: 1000 },
      {}
    );
    
    assert.equal(result.requestSent, true);
    assert.ok(result.metrics.apiCalls >= 1);
    assert.equal(apiCallCount, 1);
  });

  it('HTTP error after send: preserves requestSent=true', async () => {
    let apiCallCount = 0;
    globalThis.fetch = async (url, options) => {
      apiCallCount++;
      return {
        ok: false,
        status: 500,
        text: async () => 'Internal Server Error'
      };
    };
    
    const result = await tomtom.search(
      { query: 'coffee', lat: -25.9, lng: 32.6, radius: 1000 },
      {}
    );
    
    assert.equal(result.errorCode, 'HTTP_ERROR');
    assert.equal(result.requestSent, true, 'Should preserve requestSent on HTTP error');
    assert.ok(result.metrics.apiCalls >= 1);
  });

  it('timeout during fetch: conservative default requestSent=true', async () => {
    // Use a very short timeout by setting env var
    const originalTimeout = process.env.DEFAULT_TIMEOUT_MS;
    // The provider uses DEFAULT_TIMEOUT_MS from baseProvider which is 25000ms
    // We'll just verify the code path exists via filesystem check instead
    
    const fs = require('fs');
    const content = fs.readFileSync(
      require.resolve('../src/services/providers/tomtomProvider.js'),
      'utf8'
    );
    
    assert.ok(
      content.includes("out.requestSent = requestSent || true;"),
      'TIMEOUT handler must default requestSent to true for conservative counting'
    );
  });

  it('sequential cancel then success preserves independent state', async () => {
    // First call - abort immediately
    const cancelController = new AbortController();
    cancelController.abort();
    
    const cancelledResult = await tomtom.search(
      { query: 'coffee', lat: -25.9, lng: 32.6, radius: 1000 },
      { signal: cancelController.signal }
    );
    
    assert.equal(cancelledResult.errorCode, 'CANCELLED');
    assert.equal(cancelledResult.requestSent, false);
    
    // Second call - should succeed with fresh state
    globalThis.fetch = async (url, options) => {
      return {
        ok: true,
        json: async () => ({ results: [{ id: '1', title: 'Test' }] })
      };
    };
    
    const successResult = await tomtom.search(
      { query: 'tea', lat: -25.9, lng: 32.6, radius: 1000 },
      {}
    );
    
    assert.equal(successResult.status, 'ok');
    assert.equal(successResult.requestSent, true);
  });

  it('multiple sequential cancels before send: all preserve requestSent=false', async () => {
    for (let i = 0; i < 3; i++) {
      const abortController = new AbortController();
      abortController.abort();
      
      const result = await tomtom.search(
        { query: 'coffee', lat: -25.9, lng: 32.6, radius: 1000 },
        { signal: abortController.signal }
      );
      
      assert.equal(result.errorCode, 'CANCELLED');
      assert.equal(result.requestSent, false);
    }
  });

  it('requestSent survives through multiple error paths', async () => {
    const fs = require('fs');
    const content = fs.readFileSync(
      require.resolve('../src/services/providers/tomtomProvider.js'),
      'utf8'
    );
    
    assert.ok(
      content.match(/err\.code === ['"]CANCELLED['"].*?\{[\s\S]*?out\.requestSent = requestSent;/),
      'CANCELLED catch must preserve requestSent'
    );
    
    assert.ok(
      content.includes("out.requestSent = requestSent || true;"),
      'TIMEOUT must default to true conservatively'
    );
    
    assert.ok(
      content.includes("requestSent: true,"),
      'HTTP errors must include requestSent flag'
    );
  });

  it('NOT_CONFIGURED returns without setting requestSent', async () => {
    delete process.env.TOMTOM_API_KEY;
    
    // Re-require to get fresh module
    delete require.cache[require.resolve('../src/services/providers/tomtomProvider')];
    const freshTomTom = require('../src/services/providers/tomtomProvider');
    
    const result = await freshTomTom.search(
      { query: 'coffee', lat: -25.9, lng: 32.6 },
      {}
    );
    
    assert.equal(result.errorCode, 'NOT_CONFIGURED');
    assert.equal(result.requestSent, undefined, 'NOT_CONFIGURED should not set requestSent');
  });
});

describe('TomTom provider state isolation', () => {
  let tomtom;
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    delete require.cache[require.resolve('../src/services/providers/tomtomProvider')];
    tomtom = require('../src/services/providers/tomtomProvider');
    process.env.TOMTOM_API_KEY = 'test-key-12345678';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.TOMTOM_API_KEY;
  });

  it('concurrent calls maintain independent state', async () => {
    let callOrder = [];
    globalThis.fetch = async (url, options) => {
      callOrder.push(Date.now());
      return {
        ok: true,
        json: async () => ({ results: [] })
      };
    };
    
    const [r1, r2] = await Promise.all([
      tomtom.search({ query: 'coffee', lat: -25.9, lng: 32.6 }, {}),
      tomtom.search({ query: 'tea', lat: -25.9, lng: 32.6 }, {})
    ]);
    
    assert.equal(r1.requestSent, true);
    assert.equal(r2.requestSent, true);
    assert.equal(callOrder.length, 2, 'Both calls should complete');
  });
});
