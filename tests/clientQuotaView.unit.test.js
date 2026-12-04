const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

describe('client quota view — unified plan usage', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/quotaService.js'), 'utf8');
  const searchQuota = fs.readFileSync(path.join(__dirname, '../src/services/searchQuotaService.js'), 'utf8');

  it('aggregates total_after_filters for completed/partial searches', () => {
    assert.match(src, /SUM\(total_after_filters\)/);
    assert.match(src, /status IN \('completed', 'partial'\)/);
  });

  it('exposes unified currentPlan and usage.deliveredResults', () => {
    assert.match(src, /currentPlan/);
    assert.match(src, /deliveredResults/);
    assert.match(src, /planLimit/);
    assert.match(src, /duplicatesRemoved/);
  });

  it('exposes commercial search units and keeps Free one-time', () => {
    assert.match(src, /searchesUsed: searchQuota\.used/);
    assert.match(src, /searchesAvailable: searchQuota\.remaining/);
    assert.match(src, /renews: false/);
    assert.match(searchQuota, /FREE_SEARCH_UNITS = 5/);
    assert.match(searchQuota, /PRO_SEARCH_UNITS = 30/);
  });

  it('grants Free only to future user inserts and does not backfill legacy accounts', () => {
    const migration = fs.readFileSync(path.join(__dirname, '../migrations/024_search_unit_quotas.sql'), 'utf8');
    assert.match(migration, /ALTER COLUMN free_search_granted_at SET DEFAULT NOW\(\)/);
    assert.doesNotMatch(migration, /UPDATE users\s+SET\s+free_search_granted_at/i);
  });
});

describe('settings and plans UI', () => {
  const app = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

  it('keeps email recovery and removes direct change-password form', () => {
    assert.match(app, /\/api\/auth\/forgot-password/);
    assert.match(app, /\/api\/auth\/resend-verification/);
    assert.doesNotMatch(app, /\/api\/auth\/change-password/);
    assert.doesNotMatch(html, /form-change-password/);
    assert.match(html, /btn-show-reset-password/);
    assert.match(html, /reset-password-panel/);
  });

  it('uses a single plans interface for trial and paid', () => {
    assert.match(html, /plans-current-panel/);
    assert.match(html, /plans-usage-panel/);
    assert.doesNotMatch(html, /plans-trial-panel/);
    const start = app.indexOf('async function loadPlansQuotaView');
    const end = app.indexOf('\n  function init()', start + 10);
    const body = app.slice(start, end > 0 ? end : start + 8000);
    assert.doesNotMatch(body, /Apify|Bright Data|TomTom|providers\.apify/);
    assert.match(body, /fmtMoney/);
    assert.match(body, /Plano/);
    assert.match(body, /Pesquisas utilizadas/);
    assert.match(body, /Próxima renovação/);
    assert.match(body, /proPlan/);
    assert.match(body, /fmtMoney\(proPlan && proPlan\.priceCents, proPlan && proPlan\.currency\)/);
    assert.doesNotMatch(body, /USD 19\.99/);
  });

  it('uses catalogue price for checkout original and keeps converted quote separate', () => {
    const start = app.indexOf('function openSubscribeModal()');
    const end = app.indexOf('\n  async function handleBillingReturn()', start + 10);
    const modal = app.slice(start, end > 0 ? end : start + 20000);
    assert.match(modal, /formatPlanPrice\(pro\)/);
    assert.match(modal, /checkout-price[^\n]*originalPlanPrice/);
    assert.match(modal, /Original[\s\S]{0,120}originalPlanPrice/);
    assert.doesNotMatch(modal, /\$19\.99/);
    assert.match(modal, /formatMajor\(res\.data\.amountMajor, res\.data\.currency, digits\)/);
    assert.match(modal, /id="checkout-amount"/);
    assert.match(modal, /if \(!currency\) return '—'/);
  });

  it('formats USD prices with dollar sign', () => {
    assert.match(app, /'\$' \+ n\.toFixed\(2\)/);
  });
});
