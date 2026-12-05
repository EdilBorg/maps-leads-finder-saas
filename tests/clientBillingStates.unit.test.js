const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

describe('billing request states', () => {
  it('keeps quota failures distinct from a zero quota and offers a retry', () => {
    assert.match(app, /qRes\s*&&\s*qRes\.ok/);
    assert.match(app, /quota.*(indisponível|indisponivel|erro)/i);
    assert.match(app, /id="billing-quota-retry"/);
  });

  it('shows an empty payment state only after a successful payments response', () => {
    assert.match(app, /payRes\s*&&\s*payRes\.ok/);
    assert.match(app, /payRes\.ok[\s\S]*Ainda não existem pagamentos/);
    assert.match(app, /payRes\.ok[\s\S]*Erro ao carregar pagamentos/);
  });

  it('does not discard healthy sections when one billing request fails', () => {
    assert.match(app, /pRes\s*&&\s*pRes\.ok/);
    assert.match(app, /methRes\s*&&\s*methRes\.ok/);
    assert.match(html, /id="plans-current-panel"[^>]*aria-live/);
    assert.match(html, /id="plans-payments-panel"[^>]*aria-live/);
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
