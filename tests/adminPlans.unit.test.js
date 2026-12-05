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

async function loadAdminAppPlansIntegration(confirmImpl) {
  const source = fs.readFileSync(path.join(root, 'public/admin/js/admin-app.js'), 'utf8');
  const plansPanel = new FakeElement('plans-panel');
  const listeners = {};
  const captured = [];
  const window = {
    location: { hash: '#plans' },
    confirm: confirmImpl,
    MapleadsAdminApi: { createAdminApi: () => ({}) },
    MapleadsAdminComponents: {},
    MapleadsAdminPresenters: {},
    MapleadsAdminPlans: {
      createController: (options) => {
        captured.push(options);
        return { mount: async () => [] };
      },
    },
    MapleadsAdminDialog: {},
    MapleadsAdminRoute: { normalizeRoute: (route) => route, applyRouteTitle: () => {} },
    addEventListener: (type, listener) => { listeners[type] = listener; },
  };
  const document = {
    activeElement: null,
    title: '',
    addEventListener: (type, listener) => { listeners[type] = listener; },
    querySelector: (selector) => selector === '#plans-panel' ? plansPanel : null,
    querySelectorAll: () => [],
    getElementById: (id) => id === 'plans-panel' ? plansPanel : null,
  };
  vm.runInNewContext(source, { window, document, console });
  listeners.DOMContentLoaded();
  await new Promise((resolve) => setImmediate(resolve));
  return { captured, plansPanel };
}

class FakeElement {
  constructor(id = '') {
    this.id = id;
    this.innerHTML = '';
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.elements = {};
    this.listeners = {};
  }

  addEventListener(type, listener) { this.listeners[type] = listener; }
  querySelector(selector) { return selector === '[type="submit"]' ? this.submitButton : null; }
  querySelectorAll() { return []; }
  focus() {}
}

class FakeRoot extends FakeElement {
  constructor() {
    super('root');
    this.nodes = {};
  }

  set innerHTML(value) {
    this._innerHTML = value;
    if (value) {
      ['plans-feedback', 'plans-list', 'plan-editor', 'limits-editor', 'plan-form', 'limits-form', 'plan-create', 'plan-cancel', 'limits-cancel', 'plan-name', 'plan-form-feedback', 'limits-form-feedback', 'limit-provider'].forEach((id) => {
        if (!this.nodes[id]) this.nodes[id] = new FakeElement(id);
      });
      this.nodes['plan-form'].submitButton = new FakeElement('plan-submit');
      this.nodes['limits-form'].submitButton = new FakeElement('limits-submit');
    }
  }

  get innerHTML() { return this._innerHTML; }
  querySelector(selector) {
    if (selector.startsWith('#')) return this.nodes[selector.slice(1)] || null;
    if (selector === '[data-plan-create]') return this.nodes['plan-create'];
    if (selector === '[data-plan-cancel]') return this.nodes['plan-cancel'];
    if (selector === '[data-limits-cancel]') return this.nodes['limits-cancel'];
    return null;
  }
  querySelectorAll() { return []; }
}

function planFixture(id = 'p1') {
  return {
    id, name: 'Free', description: 'Plano gratuito', priceCents: 0, currency: 'USD',
    maxSearchesPerMonth: 0, maxResultsPerMonth: 0, maxResultsPerSearch: 0,
    features: {}, isActive: true, providerLimits: [],
  };
}

function validPlanForm(root, overrides = {}) {
  const values = {
    name: 'Free', description: '', priceCents: '0', currency: 'USD',
    maxSearchesPerMonth: '0', maxResultsPerMonth: '0', maxResultsPerSearch: '0',
    features: '{}', isActive: true, ...overrides,
  };
  const form = root.querySelector('#plan-form');
  form.elements = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, {
    type: name === 'isActive' ? 'checkbox' : 'text', value: name === 'isActive' ? '' : String(value), checked: name === 'isActive' ? value : false,
  }]));
  return form;
}

async function mountedController(api, onStatus = () => {}) {
  const plans = loadPlansModule();
  const rootElement = new FakeRoot();
  const controller = plans.createController({ api, rootElement, onStatus });
  await controller.mount();
  return { controller, rootElement };
}

describe('admin Plans & Limits contracts', () => {
  it('exports the public module through CommonJS and browser globals', () => {
    const commonjs = require('../public/admin/js/admin-plans.js');
    assert.equal(typeof commonjs.createController, 'function');
    assert.equal(typeof loadPlansModule().createController, 'function');
  });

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

  it('accepts the largest safe integer and rejects unsafe plan integers', () => {
    const plans = loadPlansModule();
    const safe = { name: 'Large', currency: 'USD', priceCents: String(Number.MAX_SAFE_INTEGER), maxSearchesPerMonth: '0', maxResultsPerMonth: '0', maxResultsPerSearch: '0' };
    assert.equal(JSON.stringify(plans.validatePlan(safe)), '{}');
    assert.match(plans.validatePlan({ ...safe, priceCents: String(Number.MAX_SAFE_INTEGER + 1) }).priceCents, /inteiro/i);
    assert.match(plans.validatePlan({ ...safe, priceCents: '999999999999999999999999999999999999' }).priceCents, /inteiro/i);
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

  it('rejects unsafe integers in every provider limit field', () => {
    const plans = loadPlansModule();
    const unsafe = String(Number.MAX_SAFE_INTEGER + 1);
    const errors = plans.validateLimit({ maxResultsPerPeriod: unsafe, maxCostMicroUsdPerPeriod: unsafe, maxApiCallsPerPeriod: unsafe });
    assert.equal(Object.keys(errors).length, 3);
    assert.match(errors.maxResultsPerPeriod, /inteiro/i);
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

describe('admin Plans & Limits controller states', () => {
  it('ends loading and renders data after a successful load', async () => {
    const { rootElement } = await mountedController({ get: async () => ({ ok: true, plans: [planFixture()] }) });
    assert.doesNotMatch(rootElement.querySelector('#plans-list').innerHTML, /A carregar planos/);
    assert.match(rootElement.querySelector('#plans-list').innerHTML, /Plano gratuito/);
  });

  it('ends loading in the list and shows an error after a failed load', async () => {
    const { rootElement } = await mountedController({ get: async () => { throw new Error('falha de rede'); } });
    assert.doesNotMatch(rootElement.querySelector('#plans-list').innerHTML, /A carregar planos/);
    assert.match(rootElement.querySelector('#plans-list').innerHTML, /falha de rede/);
    assert.match(rootElement.querySelector('#plans-feedback').innerHTML, /falha de rede/);
  });

  it('reports a saved mutation when its refresh also succeeds', async () => {
    const statuses = [];
    let getCount = 0;
    const { controller, rootElement } = await mountedController({
      get: async () => { getCount += 1; return { ok: true, plans: getCount === 1 ? [] : [planFixture()] }; },
      post: async () => ({ ok: true, plan: planFixture() }),
    }, (message, kind) => statuses.push({ message, kind }));
    controller.openCreate();
    const form = validPlanForm(rootElement);
    await controller.submitPlan({ preventDefault() {}, currentTarget: form });
    assert.deepEqual(statuses, [{ message: 'Plano guardado.', kind: 'success' }]);
    assert.match(rootElement.querySelector('#plans-list').innerHTML, /Plano gratuito/);
    assert.doesNotMatch(rootElement.querySelector('#plans-list').innerHTML, /A carregar planos/);
  });

  it('distinguishes a saved mutation from a failed refresh', async () => {
    const statuses = [];
    let getCount = 0;
    const { controller, rootElement } = await mountedController({
      get: async () => { getCount += 1; if (getCount === 1) return { ok: true, plans: [] }; throw new Error('refresh indisponível'); },
      post: async () => ({ ok: true, plan: planFixture() }),
    }, (message, kind) => statuses.push({ message, kind }));
    controller.openCreate();
    const form = validPlanForm(rootElement);
    await controller.submitPlan({ preventDefault() {}, currentTarget: form });
    assert.deepEqual(statuses, [{ message: 'Plano guardado, mas não foi possível atualizar a lista.', kind: 'warning' }]);
    assert.match(rootElement.querySelector('#plans-list').innerHTML, /refresh indisponível/);
    assert.doesNotMatch(rootElement.querySelector('#plans-list').innerHTML, /A carregar planos/);
  });

  it('does not send an unsafe integer to the mutation API', async () => {
    let postCalls = 0;
    const { controller, rootElement } = await mountedController({
      get: async () => ({ ok: true, plans: [] }),
      post: async () => { postCalls += 1; return { ok: true, plan: planFixture() }; },
    });
    controller.openCreate();
    const form = validPlanForm(rootElement, { priceCents: String(Number.MAX_SAFE_INTEGER + 1) });
    await controller.submitPlan({ preventDefault() {}, currentTarget: form });
    assert.equal(postCalls, 0);
    assert.match(rootElement.querySelector('#plan-form-feedback').textContent, /inteiro/i);
  });
});

describe('admin Plans & Limits confirmation integration', () => {
  it('injects the real window confirmation function from admin-app', async () => {
    const seen = [];
    const { captured } = await loadAdminAppPlansIntegration((message) => { seen.push(message); return true; });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].confirmFn('confirmar?'), true);
    assert.deepEqual(seen, ['confirmar?']);
  });

  it('allows a confirmed plan creation and identifies the operation', async () => {
    const prompts = [];
    const plans = loadPlansModule();
    const rootElement = new FakeRoot();
    const calls = [];
    const controller = plans.createController({
      api: { get: async () => ({ ok: true, plans: [] }), post: async (url, payload) => { calls.push({ url, payload }); return { ok: true, plan: planFixture() }; } },
      rootElement,
      confirmFn: (message) => { prompts.push(message); return true; },
    });
    await controller.mount();
    controller.openCreate();
    await controller.submitPlan({ preventDefault() {}, currentTarget: validPlanForm(rootElement, { name: 'Pro' }) });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/admin/plans');
    assert.match(prompts[0], /Criar o plano "Pro"/i);
  });

  it('cancelling a plan change prevents writes and preserves form values', async () => {
    const calls = [];
    const statuses = [];
    const plans = loadPlansModule();
    const rootElement = new FakeRoot();
    const controller = plans.createController({
      api: { get: async () => ({ ok: true, plans: [] }), post: async () => { calls.push('post'); return { ok: true, plan: planFixture() }; } },
      rootElement,
      confirmFn: () => false,
      onStatus: (message) => statuses.push(message),
    });
    await controller.mount();
    controller.openCreate();
    const form = validPlanForm(rootElement, { name: 'Plano mantido no formulário' });
    await controller.submitPlan({ preventDefault() {}, currentTarget: form });
    assert.equal(calls.length, 0);
    assert.equal(statuses.length, 0);
    assert.equal(form.elements.name.value, 'Plano mantido no formulário');
  });

  it('cancelling provider limits identifies the plan and provider without writing', async () => {
    const prompts = [];
    const calls = [];
    const plans = loadPlansModule();
    const rootElement = new FakeRoot();
    const controller = plans.createController({
      api: { get: async () => ({ ok: true, plans: [planFixture()] }), put: async () => { calls.push('put'); return { ok: true }; } },
      rootElement,
      confirmFn: (message) => { prompts.push(message); return false; },
    });
    await controller.mount();
    controller.openLimits('p1');
    const form = rootElement.querySelector('#limits-form');
    form.elements = {
      provider: { value: 'tomtom' },
      maxResultsPerPeriod: { value: '1' }, maxCostMicroUsdPerPeriod: { value: '' }, maxApiCallsPerPeriod: { value: '' },
    };
    await controller.submitLimit({ preventDefault() {}, currentTarget: form });
    assert.equal(calls.length, 0);
    assert.match(prompts[0], /limites.*tomtom.*Free/i);
  });
});
