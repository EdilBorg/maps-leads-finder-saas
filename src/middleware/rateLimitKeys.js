const crypto = require('crypto');
const { normalizeEmail } = require('../utils/crypto');

/**
 * Shared rate-limit key builders.
 * Single source used by auth route limiters and test endpoints.
 * IP source is exclusively Express req.ip (never parse X-Forwarded-For manually).
 */

function clientIp(req) {
  return req.ip || null;
}

function loginRateKey(req) {
  const ip = clientIp(req);
  return ip ? `login:${ip}` : null;
}

function registerRateKey(req) {
  const ip = clientIp(req);
  return ip ? `reg:${ip}` : null;
}

function forgotRateKey(req) {
  const ip = clientIp(req);
  return ip ? `forgot:${ip}` : null;
}

function resendRateKey(req) {
  const ip = clientIp(req);
  return ip ? `resend:${ip}` : null;
}

function emailRateKey(email, secret) {
  const normalized = normalizeEmail(email);
  if (!normalized || typeof secret !== 'string' || secret.length < 16) {
    throw new Error('Email rate limit key configuration is invalid');
  }
  const digest = crypto.createHmac('sha256', secret).update(normalized).digest('hex');
  return `login-email:${digest}`;
}

module.exports = {
  clientIp,
  loginRateKey,
  registerRateKey,
  forgotRateKey,
  resendRateKey,
  emailRateKey,
};
