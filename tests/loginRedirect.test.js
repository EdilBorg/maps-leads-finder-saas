const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('node:test');

const loginSource = fs.readFileSync(
  path.join(__dirname, '..', 'public/pages/login.html'),
  'utf8'
);
const scriptSource = loginSource.match(/<script>\s*([\s\S]*?)\s*<\/script>/)[1];

class FakeElement {
  constructor() {
    this.listeners = {};
    this.classList = { add() {}, remove() {} };
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.value = '';
  }

  addEventListener(type, listener) {
    this.listeners[type] = listener;
  }
}

function response(status, body) {
  return { ok: status >= 200 && status < 300, json: async () => body, status };
}

async function runLoginPage(fetchResponses, configureForm = () => {}) {
  const elements = Object.fromEntries(
    ['pending', 'err', 'ok', 'btn', 'resend', 'email', 'password', 'form']
      .map((id) => [id, new FakeElement()])
  );
  configureForm(elements);
  const navigations = { replace: [], href: null };
  const calls = [];
  const window = {
    location: {
      replace(pathname) { navigations.replace.push(pathname); },
      get href() { return navigations.href; },
      set href(pathname) { navigations.href = pathname; },
    },
  };
  const document = { getElementById: (id) => elements[id] };
  const fetch = async (url, options) => {
    calls.push({ url, options });
    const next = fetchResponses.shift();
    if (next instanceof Error) throw next;
    return next;
  };

  vm.runInNewContext(scriptSource, { window, document, fetch, sessionStorage: { setItem() {} } }, {
    filename: 'public/pages/login.html',
  });
  await new Promise((resolve) => setImmediate(resolve));

  return { elements, navigations, calls };
}

describe('login role-based navigation', () => {
  it('redirects an already-authenticated admin to the admin dashboard', async () => {
    const result = await runLoginPage([response(200, { user: { id: 'admin-1', role: 'admin', status: 'active', emailVerified: true } })]);
    assert.deepEqual(result.navigations.replace, ['/admin']);
  });

  it('redirects an already-authenticated user to the normal dashboard', async () => {
    const result = await runLoginPage([response(200, { user: { id: 'user-1', role: 'user', status: 'active', emailVerified: true } })]);
    assert.deepEqual(result.navigations.replace, ['/']);
  });

  it('keeps the login flow open when /api/auth/me reports no session', async () => {
    const result = await runLoginPage([response(401, { error: 'Não autenticado.' })]);
    assert.deepEqual(result.navigations.replace, []);
  });

  it('redirects a successful admin login to the admin dashboard', async () => {
    const result = await runLoginPage([
      response(401, { error: 'Não autenticado.' }),
      response(200, { csrfToken: 'csrf-token' }),
      response(200, { user: { id: 'admin-1', role: 'admin', status: 'active', emailVerified: true }, csrfToken: 'session-csrf' }),
    ]);
    await result.elements.form.listeners.submit({ preventDefault() {} });
    assert.equal(result.navigations.href, '/admin');
  });

  it('redirects a successful user login to the normal dashboard', async () => {
    const result = await runLoginPage([
      response(401, { error: 'Não autenticado.' }),
      response(200, { csrfToken: 'csrf-token' }),
      response(200, { user: { id: 'user-1', role: 'user', status: 'active', emailVerified: true }, csrfToken: 'session-csrf' }),
    ]);
    await result.elements.form.listeners.submit({ preventDefault() {} });
    assert.equal(result.navigations.href, '/');
  });

  it('confirms the session through /api/auth/me when login omits the user envelope', async () => {
    const result = await runLoginPage([
      response(401, { error: 'Não autenticado.' }),
      response(200, { csrfToken: 'csrf-token' }),
      response(200, { csrfToken: 'session-csrf' }),
      response(200, { user: { id: 'admin-1', role: 'admin', status: 'active', emailVerified: true } }),
    ]);
    await result.elements.form.listeners.submit({ preventDefault() {} });
    assert.equal(result.navigations.href, '/admin');
    assert.equal(result.calls.at(-1).url, '/api/auth/me');
  });
});
