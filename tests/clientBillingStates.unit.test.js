const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

describe('billing request states', () => {
  it('keeps quota failures distinct from a zero quota and offers a retry', () => {
    assert.match(app, /buildBillingState\([\s\S]*quota: qRes/);
    assert.match(app, /billingState\.quota\)/);
    assert.match(app, /quota.*(indisponível|indisponivel|erro)/i);
    assert.match(app, /id="billing-quota-retry"/);
  });

  it('shows an empty payment state only after a successful payments response', () => {
    assert.match(app, /billingState\.payments\.status === 'empty'[\s\S]*Ainda não existem pagamentos/);
    assert.match(app, /billingState\.payments\.status === 'available'[\s\S]*payments\.map/);
    assert.match(app, /Erro ao carregar pagamentos/);
  });

  it('does not discard healthy sections when one billing request fails', () => {
    assert.match(app, /plans: pRes/);
    assert.match(app, /methods: methRes/);
    assert.match(app, /hasData\(billingState\.plans\)/);
    assert.match(app, /hasData\(billingState\.methods\)/);
    assert.match(html, /id="plans-current-panel"[^>]*aria-live/);
    assert.match(html, /id="plans-payments-panel"[^>]*aria-live/);
  });

  it('offers a retry only when loading plans fails', () => {
    const start = app.indexOf('async function loadPlansQuotaViewBody');
    const end = app.indexOf('function openSubscribeModal()', start);
    const billing = app.slice(start, end);
    const plansSection = billing.slice(billing.indexOf('if (plansOk)'), billing.indexOf('if (!methodsOk)'));

    assert.match(plansSection, /if \(plansOk\) \{[\s\S]*billing-pro-price[\s\S]*\} else \{[\s\S]*id="billing-plans-retry"/);
    assert.match(billing, /bindRetry\(retryPlans, function \(\) \{ loadPlansQuotaView\(\); \}\)/);
  });

  it('keeps reserved searches separate and leaves unavailable quota values unknown', () => {
    const start = app.indexOf('async function loadPlansQuotaViewBody');
    const end = app.indexOf('function openSubscribeModal()', start);
    const billing = app.slice(start, end);
    assert.match(billing, /searchesReserved = quotaOk \? quotaNumber\(usage\.searchesReserved\) : null/);
    assert.match(billing, /pesquisas reservadas \(em curso\)/);
    assert.doesNotMatch(billing, /Number\(usage\.searchesUsed\)\s*\|\|\s*0/);
  });
});
