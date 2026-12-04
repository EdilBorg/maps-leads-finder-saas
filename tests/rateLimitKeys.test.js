const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { loginRateKey, clientIp, emailRateKey } = require('../src/middleware/rateLimitKeys');
const auth = fs.readFileSync(path.join(__dirname, '../src/routes/auth.js'), 'utf8');

describe('shared loginRateKey', () => {
  it('formats login:${req.ip}', () => {
    const req = { ip: '127.0.0.1' };
    assert.equal(loginRateKey(req), 'login:127.0.0.1');
    assert.equal(clientIp(req), '127.0.0.1');
  });

  it('does not create a shared bucket when req.ip is missing', () => {
    assert.equal(loginRateKey({}), null);
    assert.equal(clientIp({}), null);
  });

  it('creates stable opaque email keys from the normalized address and secret', () => {
    const secret = 'test-session-secret-value';
    const upper = emailRateKey(' User@Example.com ', secret);
    assert.equal(upper, emailRateKey('user@example.com', secret));
    assert.notEqual(upper, emailRateKey('other@example.com', secret));
    assert.doesNotMatch(upper, /user|example|test-session-secret-value/i);
  });

  it('auth login limiter references loginRateKey (not inline template)', () => {
    assert.match(auth, /keyFn:\s*loginRateKey/);
    assert.doesNotMatch(auth, /keyFn:\s*\(req\)\s*=>\s*`login:\$\{/);
  });

  it('keeps the approved per-IP limits on each authentication route', () => {
    assert.match(auth, /const limitRegister = rateLimit\(\{[\s\S]*?windowMs: 60 \* 60 \* 1000,[\s\S]*?max: 10,[\s\S]*?keyFn: registerRateKey/);
    assert.match(auth, /const limitLogin = rateLimit\(\{[\s\S]*?windowMs: 15 \* 60 \* 1000,[\s\S]*?max: 20,[\s\S]*?keyFn: loginRateKey/);
    assert.match(auth, /const limitForgot = rateLimit\(\{[\s\S]*?windowMs: 60 \* 60 \* 1000,[\s\S]*?max: 5,[\s\S]*?keyFn: forgotRateKey/);
    assert.match(auth, /const limitResend = rateLimit\(\{[\s\S]*?windowMs: 15 \* 60 \* 1000,[\s\S]*?max: 5,[\s\S]*?keyFn: resendRateKey/);
  });
});
