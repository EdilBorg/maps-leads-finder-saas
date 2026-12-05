const assert = require('node:assert/strict');
const http = require('node:http');
const session = require('express-session');
const signature = require('cookie-signature');
const { describe, it, before, after } = require('node:test');

const authService = require('../src/services/authService');
const { config } = require('../src/config/env');

function request(app, path, cookie) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const req = http.request({ hostname: '127.0.0.1', port, path, headers: cookie ? { Cookie: cookie } : {} }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => server.close(() => resolve({ statusCode: res.statusCode, body, location: res.headers.location })));
      });
      req.on('error', (error) => server.close(() => reject(error)));
      req.end();
    });
  });
}

function sessionCookie(store, id) {
  return new Promise((resolve, reject) => {
    store.set(id, { cookie: { originalMaxAge: null, expires: null, httpOnly: true, path: '/', sameSite: 'lax' }, userId: id }, (error) => {
      if (error) reject(error);
      else resolve(`mlf.sid=s:${signature.sign(id, config.sessionSecret)}`);
    });
  });
}

describe('admin HTTP access boundary', () => {
  let createApp;
  let originalFindUserById;
  before(() => {
    ({ createApp } = require('../src/app'));
    originalFindUserById = authService.findUserById;
  });
  after(() => { authService.findUserById = originalFindUserById; });

  it('protects every administrative document and static resource before public static serving', async () => {
    const paths = ['/admin', '/admin/', '/admin/index.html', '/admin/./index.html', '/admin//css/admin.css', '/admin/css/admin.css', '/admin/js/admin-app.js', '/admin/js/admin-app.js/'];
    const store = new session.MemoryStore();
    const app = createApp({ sessionStore: store });
    for (const path of paths) {
      const response = await request(app, path);
      assert.equal(response.statusCode, 302, path);
      assert.equal(response.location, '/pages/login.html', path);
    }
  });

  it('allows only an active verified admin to read the administrative document and assets', async () => {
    const store = new session.MemoryStore();
    const app = createApp({ sessionStore: store });
    const users = {
      user: { status: 'active', role: 'user', email_verified_at: new Date() },
      unverified: { status: 'active', role: 'admin', email_verified_at: null },
      admin: { status: 'active', role: 'admin', email_verified_at: new Date() },
    };
    authService.findUserById = async (id) => ({ id, ...users[id] });
    for (const id of ['user', 'unverified']) {
      const cookie = await sessionCookie(store, id);
      const response = await request(app, '/admin/index.html', cookie);
      assert.equal(response.statusCode, id === 'unverified' ? 302 : 403, id);
      if (id === 'unverified') assert.equal(response.location, '/pages/check-email.html');
    }
    const cookie = await sessionCookie(store, 'admin');
    for (const path of ['/admin', '/admin/', '/admin/index.html', '/admin/css/admin.css', '/admin/js/admin-app.js']) {
      const response = await request(app, path, cookie);
      assert.equal(response.statusCode, 200, path);
      assert.ok(response.body.length > 0, path);
    }
  });
});
