const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('node:test');

const root = path.join(__dirname, '..');

function loadPlansModule() {
  const window = {};
  const components = fs.readFileSync(path.join(root, 'public/admin/js/admin-components.js'), 'utf8');
  vm.runInNewContext(components, { window, globalThis: window, console });
  const source = fs.readFileSync(path.join(root, 'public/admin/js/admin-plans.js'), 'utf8');
  vm.runInNewContext(source, { window, globalThis: window, console });
  return window.MapleadsAdminPlans;
}

describe('admin Plans & Limits contracts', () => {
  it('builds exact plan payloads and excludes UI-only fields', () => {
    const plans = loadPlansModule();
    assert.deepEqual(JSON.parse(JSON.stringify(plans.planPayload({
      name: 'Pro', description: 'Team', priceCents: '1900', currency: 'usd',
      maxSearchesPerMonth: '25', maxResultsPerMonth: '5000', maxResultsPerSearch: '200',
      features: '{"priority":true}', isActive: false, displayLabel: 'ignored', id: 'ignored',
    }))), {
      name: 'Pro', description: 'Team', priceCents: 1900, currency: 'USD',
      maxSearchesPerMonth: 25, maxResultsPerMonth: 5000, maxResultsPerSearch: 200,
      features: { priority: true }, isActive: false,
    });
  });

  it('validates plan fields without inventing defaults for submitted values', () => {
    const plans = loadPlansModule();
    assert.deepEqual(JSON.parse(JSON.stringify(plans.validatePlan({ name: '', priceCents: '-1', currency: 'USD', maxSearchesPerMonth: '0', maxResultsPerMonth: '0', maxResultsPerSearch: '0' }))), {
      name: 'Indica um nome para o plano.', priceCents: 'Introduz um inteiro igual ou superior a zero.',
    });
    assert.deepEqual(JSON.parse(JSON.stringify(plans.validatePlan({ name: 'Free', priceCents: '0', maxSearchesPerMonth: '0', maxResultsPerMonth: '0', maxResultsPerSearch: '0', currency: 'USD', features: '{}' }))), {});
  });

  it('preserves null, zero, and positive provider limit meanings', () => {
    const plans = loadPlansModule();
    assert.deepEqual(JSON.parse(JSON.stringify(plans.limitPayload({ maxResultsPerPeriod: '', maxCostMicroUsdPerPeriod: '0', maxApiCallsPerPeriod: '500' }))), {
      maxResultsPerPeriod: null, maxCostMicroUsdPerPeriod: 0, maxApiCallsPerPeriod: 500,
    });
    assert.deepEqual(JSON.parse(JSON.stringify(plans.validateLimit({ maxResultsPerPeriod: '', maxCostMicroUsdPerPeriod: 'nope', maxApiCallsPerPeriod: '2.5' }))), {
      maxCostMicroUsdPerPeriod: 'Introduz um inteiro igual ou superior a zero, ou deixa vazio para ilimitado.',
      maxApiCallsPerPeriod: 'Introduz um inteiro igual ou superior a zero, ou deixa vazio para ilimitado.',
    });
  });

  it('renders real plan values safely and distinguishes empty state', () => {
    const plans = loadPlansModule();
    const html = plans.renderPlanTable([{ id: '1', name: '<script>', description: 'A & B', priceCents: 0, currency: 'USD', maxSearchesPerMonth: 0, maxResultsPerMonth: 0, maxResultsPerSearch: 0, isActive: false, providerLimits: [] }]);
    assert.match(html, /&lt;script&gt;/);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /0/);
    assert.match(plans.renderPlanTable([]), /Não existem planos configurados/);
  });

  it('exposes only provider codes accepted by the current plan service', () => {
    const plans = loadPlansModule();
    assert.deepEqual([...plans.PROVIDER_CODES], ['dataforseo', 'tomtom', 'apify', 'brightdata']);
  });

  it('prevents duplicate submissions until the first operation finishes', () => {
    const plans = loadPlansModule();
    const gate = plans.createSubmissionGate();
    assert.equal(gate.tryStart(), true);
    assert.equal(gate.tryStart(), false);
    gate.finish();
    assert.equal(gate.tryStart(), true);
  });

  it('maps administrative HTTP failures without hiding their meaning', () => {
    const plans = loadPlansModule();
    assert.match(plans.errorMessage({ status: 401 }), /sessão expirou/i);
    assert.match(plans.errorMessage({ status: 403 }), /permissão/i);
    assert.match(plans.errorMessage({ status: 409 }), /estado mudou/i);
    assert.match(plans.errorMessage({ status: 500, message: 'falha' }), /falha/);
  });

  it('does not turn an invalid response envelope into a false empty state', () => {
    const plans = loadPlansModule();
    assert.deepEqual(JSON.parse(JSON.stringify(plans.extractPlansResponse({ ok: true, plans: [] }))), []);
    assert.throws(() => plans.extractPlansResponse({ ok: true }), /Resposta de planos inválida/);
    assert.throws(() => plans.extractPlansResponse({ ok: false, plans: [] }), /Resposta de planos inválida/);
  });
});

describe('admin API plan mutations', () => {
  it('uses the existing plan endpoints and CSRF for every mutation', async () => {
    const apiModule = require('../public/admin/js/admin-api.js');
    const calls = [];
    const responses = [
      { ok: true, status: 200, json: async () => ({ csrfToken: 'csrf-plan' }) },
      { ok: true, status: 201, json: async () => ({ ok: true, plan: { id: 'p1' } }) },
      { ok: true, status: 200, json: async () => ({ ok: true, plan: { id: 'p1' } }) },
      { ok: true, status: 200, json: async () => ({ ok: true, limit: { providerCode: 'tomtom' } }) },
    ];
    const api = apiModule.createAdminApi({ fetchImpl: async (url, options) => { calls.push({ url, options }); return responses.shift(); } });
    await api.post('/api/admin/plans', { name: 'Free' });
    await api.patch('/api/admin/plans/p1', { name: 'Free v2' });
    await api.put('/api/admin/plans/p1/limits/tomtom', { maxResultsPerPeriod: 0 });
    assert.deepEqual(calls.map((call) => [call.url, call.options.method]), [
      ['/api/auth/csrf', 'GET'], ['/api/admin/plans', 'POST'],
      ['/api/admin/plans/p1', 'PATCH'], ['/api/admin/plans/p1/limits/tomtom', 'PUT'],
    ]);
    assert.equal(calls[3].options.headers['X-CSRF-Token'], 'csrf-plan');
  });
});
