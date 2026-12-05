const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildDashboardQuotaView, readDashboardQuotaResponse } = require('../public/js/dashboardQuota');

const root = path.join(__dirname, '..');

describe('dashboard quota view model', () => {
  it('keeps Free used, reserved and available units separate while Pro is active', () => {
    const view = buildDashboardQuotaView({
      currentPlan: { type: 'paid', name: 'Pro', status: 'Activo' },
      trial: { granted: true, maxSearches: 5, searchesUsed: 1, searchesReserved: 1, searchesRemaining: 3 },
      subscription: { status: 'active', planName: 'Pro', maxSearchesPerMonth: 30,
        searchesUsed: 4, searchesReserved: 2, searchesRemaining: 24 },
    });

    assert.equal(view.planName, 'Pro');
    assert.deepEqual(view.free, { granted: true, limit: 5, used: 1, reserved: 1, available: 3 });
    assert.deepEqual(view.pro, { active: true, limit: 30, used: 4, reserved: 2, available: 24 });
  });

  it('does not label a pending reservation as confirmed usage', () => {
    const view = buildDashboardQuotaView({
      currentPlan: { type: 'trial', name: 'Trial' },
      trial: { granted: true, maxSearches: 5, searchesUsed: 2, searchesReserved: 1, searchesRemaining: 2 },
      subscription: null,
    });

    assert.equal(view.planName, 'Free');
    assert.equal(view.free.used, 2);
    assert.equal(view.free.reserved, 1);
    assert.equal(view.free.available, 2);
    assert.equal(view.pro, null);
  });

  it('preserves a non-granted Free offer without fabricating an available balance', () => {
    const view = buildDashboardQuotaView({
      currentPlan: { type: 'trial', name: 'Trial', status: 'Sem oferta Free' },
      trial: { granted: false, maxSearches: 5, searchesUsed: 0, searchesReserved: 0, searchesRemaining: 0 },
      subscription: null,
    });

    assert.equal(view.planName, 'Free');
    assert.equal(view.free.granted, false);
    assert.equal(view.free.limit, 5);
    assert.equal(view.free.available, 0);
    assert.equal(view.pro, null);
  });

  it('does not invent quota values when a successful payload omits fields', () => {
    const view = buildDashboardQuotaView({ currentPlan: { type: 'paid', name: 'Pro' }, subscription: {} });
    assert.equal(view.free.limit, null);
    assert.equal(view.free.used, null);
    assert.equal(view.free.reserved, null);
    assert.equal(view.free.available, null);
    assert.equal(view.planName, 'Pro');
    assert.deepEqual(view.pro, { active: false, limit: null, used: null, reserved: null, available: null });
    assert.equal(buildDashboardQuotaView({}).planName, null);
  });

  it('keeps rejected quota responses in an error state instead of mapping them to zero', () => {
    const state = readDashboardQuotaResponse({ ok: false, status: 503, data: null });
    assert.equal(state.status, 'error');
    assert.equal(state.view, null);
  });

  it('keeps absent response in loading and incomplete successful values unknown', () => {
    assert.equal(readDashboardQuotaResponse(null).status, 'loading');
    const state = readDashboardQuotaResponse({ ok: true, data: { currentPlan: { type: 'trial' } } });
    assert.equal(state.status, 'ready');
    assert.equal(state.view.free.used, null);
    assert.equal(state.view.free.available, null);
  });
});

describe('dashboard quota wiring', () => {
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');

  it('loads the existing quota contract and presents separate Free and Pro balances', () => {
    assert.match(html, /id="dashboard-quota-summary"/);
    assert.match(html, /id="dashboard-free-used"/);
    assert.match(html, /id="dashboard-free-limit"/);
    assert.match(html, /id="dashboard-free-reserved"/);
    assert.match(html, /id="dashboard-free-available"/);
    assert.match(html, /id="dashboard-pro-used"/);
    assert.match(html, /id="dashboard-pro-limit"/);
    assert.match(html, /id="dashboard-pro-reserved"/);
    assert.match(html, /id="dashboard-pro-available"/);
    assert.match(app, /api\('\/api\/billing\/quota'\)/);
    assert.match(app, /readDashboardQuotaResponse\(/);
    assert.match(html, /\/js\/dashboardQuota\.js/);
  });

  it('provides direct actions to search, history and subscription views', () => {
    assert.match(html, /id="dashboard-new-search"[^>]*data-view="search"/);
    assert.match(html, /id="dashboard-open-history"[^>]*data-view="history"/);
    assert.match(html, /id="dashboard-open-plans"[^>]*data-view="plans"/);
  });
});
