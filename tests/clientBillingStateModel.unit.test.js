const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  buildBillingState,
  bindRetry,
} = require('../public/js/billingViewState');

describe('billing response state model', () => {
  it('starts each section in loading state', () => {
    const state = buildBillingState();
    assert.equal(state.quota.status, 'loading');
    assert.equal(state.plans.status, 'loading');
    assert.equal(state.payments.status, 'loading');
    assert.equal(state.methods.status, 'loading');
  });

  it('distinguishes loaded data from a legitimate empty payment history', () => {
    const state = buildBillingState({
      quota: { ok: true, data: { usage: { searchesUsed: 2, searchesReserved: 1, searchesAvailable: 2 } } },
      plans: { ok: true, data: { plans: [{ name: 'Pro' }] } },
      payments: { ok: true, data: { payments: [] } },
      methods: { ok: true, data: { methods: [], gatewayConfigured: false } },
    });

    assert.equal(state.quota.status, 'available');
    assert.deepEqual(state.quota.data.usage, { searchesUsed: 2, searchesReserved: 1, searchesAvailable: 2 });
    assert.equal(state.plans.status, 'available');
    assert.equal(state.payments.status, 'empty');
    assert.deepEqual(state.payments.data, []);
    assert.equal(state.methods.status, 'empty');
  });

  it('keeps failed sections in error and preserves successful sibling sections', () => {
    const state = buildBillingState({
      quota: { ok: false, status: 503, data: { error: 'indisponível' } },
      plans: { ok: true, data: { plans: [{ name: 'Pro' }] } },
      payments: { ok: false, status: 500, data: null },
      methods: { ok: true, data: { methods: [{ id: 'card' }], gatewayConfigured: true } },
    });

    assert.equal(state.quota.status, 'error');
    assert.equal(state.plans.status, 'available');
    assert.deepEqual(state.plans.data, [{ name: 'Pro' }]);
    assert.equal(state.payments.status, 'error');
    assert.equal(state.payments.data, null);
    assert.equal(state.methods.status, 'available');
  });

  it('treats malformed success payloads as errors rather than empty data', () => {
    const state = buildBillingState({
      quota: { ok: true, data: null },
      plans: { ok: true, data: {} },
      payments: { ok: true, data: {} },
      methods: { ok: true, data: { methods: null } },
    });

    assert.equal(state.quota.status, 'error');
    assert.equal(state.plans.status, 'error');
    assert.equal(state.payments.status, 'error');
    assert.equal(state.methods.status, 'error');
  });

  it('retries the supplied operation when the retry control is activated', () => {
    const listeners = {};
    const button = { addEventListener: (name, callback) => { listeners[name] = callback; } };
    let attempts = 0;
    let state = buildBillingState({ payments: { ok: false, status: 500, data: null } });
    assert.equal(state.payments.status, 'error');
    bindRetry(button, () => {
      attempts += 1;
      state = buildBillingState({ payments: { ok: true, data: { payments: [] } } });
    });
    listeners.click();
    assert.equal(attempts, 1);
    assert.equal(state.payments.status, 'empty');
  });
});
