/**
 * Authentication domain service.
 * Passwords: Argon2id. Tokens: random + SHA-256 hash stored only.
 * Access requires email_verified_at to be set.
 */

const { getPool } = require('../db/pool');
const crypto = require('crypto');
const {
  normalizeEmail,
  isValidEmail,
  isValidPassword,
  hashPassword,
  verifyPassword,
  generateToken,
  hashToken,
} = require('../utils/crypto');
const emailService = require('./emailService');
const { config } = require('../config/env');
const {
  getMemoryEmailFailures,
  recordMemoryEmailFailure,
  persistMemoryEmailFailures,
  isTransientDbError,
} = require('../middleware/rateLimit');

const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LOCK_WAIT_MS = 3000;
const RESEND_COOLDOWN_MS = 60 * 1000;

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    status: row.status,
    emailVerified: Boolean(row.email_verified_at),
    freeSearchUsed: Boolean(row.free_search_used),
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

async function findUserByNormalizedEmail(emailNormalized, client) {
  const db = client || getPool();
  const { rows } = await db.query(
    'SELECT * FROM users WHERE email_normalized = $1 LIMIT 1',
    [emailNormalized]
  );
  return rows[0] || null;
}

async function findUserById(id, client) {
  const db = client || getPool();
  const { rows } = await db.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [id]);
  return rows[0] || null;
}

async function register({ name, email, password, passwordConfirm, appUrl }) {
  const errors = [];
  const trimmedName = String(name || '').trim();
  if (!trimmedName || trimmedName.length < 2 || trimmedName.length > 100) {
    errors.push('Nome inválido.');
  }
  if (!isValidEmail(email)) {
    errors.push('Email inválido.');
  }
  if (!isValidPassword(password)) {
    errors.push('A palavra-passe deve ter entre 8 e 128 caracteres.');
  }
  if (password !== passwordConfirm) {
    errors.push('A confirmação da palavra-passe não coincide.');
  }
  if (errors.length) {
    return { ok: false, code: 'VALIDATION', errors };
  }

  const emailNormalized = normalizeEmail(email);
  const existing = await findUserByNormalizedEmail(emailNormalized);
  if (existing) {
    return { ok: false, code: 'DUPLICATE', errors: ['Não foi possível concluir o registo.'] };
  }

  const passwordHash = await hashPassword(password);
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO users (email, email_normalized, password_hash, name, role, status)
       VALUES ($1, $2, $3, $4, 'user', 'active')
       RETURNING *`,
      [email.trim(), emailNormalized, passwordHash, trimmedName]
    );
    const user = rows[0];
    const rawToken = generateToken();
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + VERIFY_TTL_MS);
    await client.query(
      `INSERT INTO email_verification_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [user.id, tokenHash, expiresAt]
    );
    await client.query('COMMIT');

    const base = appUrl || config.appUrl || 'http://localhost:3000';
    const verifyUrl = `${base}/pages/verify-email.html?token=${encodeURIComponent(rawToken)}`;
    let emailSent = false;
    try {
      const mailResult = await emailService.sendVerificationEmail(
        user.email,
        verifyUrl,
        user.name
      );
      emailSent = Boolean(mailResult && mailResult.sent);
    } catch (mailErr) {
      console.error('[auth] verification email failed after register:', mailErr.message);
      emailSent = false;
    }

    return {
      ok: true,
      user: publicUser(user),
      emailSent,
      ...(config.isProduction ? {} : { _testVerifyToken: rawToken }),
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    if (err.code === '23505') {
      return { ok: false, code: 'DUPLICATE', errors: ['Não foi possível concluir o registo.'] };
    }
    throw err;
  } finally {
    client.release();
  }
}

async function recordLoginAttempt(client, emailNormalized, ip, success, attempt = {}) {
  await client.query(
    `INSERT INTO login_attempts (id, email_normalized, ip, success, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [attempt.id || crypto.randomUUID(), emailNormalized, ip || null, success, attempt.createdAt || new Date()]
  );
}

async function recordFailedLogin(client, emailNormalized, ip, baselineAttempts) {
  const attempt = { id: crypto.randomUUID(), ip: ip || null, createdAt: new Date() };
  try {
    await recordLoginAttempt(client, emailNormalized, ip, false, attempt);
    return true;
  } catch (err) {
    if (isTransientDbError(err)) {
      try {
        recordMemoryEmailFailure(emailNormalized, LOGIN_WINDOW_MS, MAX_LOGIN_ATTEMPTS, baselineAttempts, attempt);
        return true;
      } catch (_) {
        return false;
      }
    }
    console.error('[auth] login failure counter persistence error', err && err.code ? err.code : 'DB_ERROR');
    return false;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A session advisory lock serializes the count-and-record decision for one
 * normalized email. Credential lookup and Argon2 happen before acquiring the
 * lock, so memory-hard verification does not occupy a pooled DB connection.
 * Different email hashes use independent locks. The wait is bounded.
 */
async function acquireEmailLoginLock(client, emailNormalized) {
  const deadline = Date.now() + LOGIN_LOCK_WAIT_MS;
  do {
    const { rows } = await client.query(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 19477)) AS locked',
      [emailNormalized]
    );
    if (rows[0] && rows[0].locked) return true;
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(25, Math.max(1, deadline - Date.now())));
  } while (Date.now() < deadline);
  return false;
}

async function countRecentFailedLoginAttempts(db, emailNormalized) {
  const since = new Date(Date.now() - LOGIN_WINDOW_MS);
  const { rows } = await db.query(
    `SELECT created_at FROM login_attempts
     WHERE email_normalized = $1 AND success = FALSE AND created_at >= $2
     ORDER BY created_at ASC LIMIT $3`,
    [emailNormalized, since, MAX_LOGIN_ATTEMPTS]
  );
  return rows.length;
}

/**
 * Avoid Argon2 work for an already blocked email. This check is only an
 * optimization: login repeats the authoritative check under the email lock
 * before recording a failure or accepting the decision.
 */
async function precheckEmailLoginLimit(emailNormalized, memoryFailures) {
  if (memoryFailures && memoryFailures.count >= MAX_LOGIN_ATTEMPTS) {
    if (!memoryFailures.attempts.length) return { limited: true };

    // Pending fallback attempts must be reconciled idempotently before the
    // memory entry is removed. Do this before Argon2 and never hold the lock
    // while password verification runs.
    let client;
    let locked = false;
    let destroyClient = false;
    try {
      client = await getPool().connect();
      locked = await acquireEmailLoginLock(client, emailNormalized);
      if (!locked) return { limited: true };
      await persistMemoryEmailFailures(client, emailNormalized);
      const count = await countRecentFailedLoginAttempts(client, emailNormalized);
      return { limited: count >= MAX_LOGIN_ATTEMPTS };
    } catch (err) {
      if (isTransientDbError(err)) {
        const current = getMemoryEmailFailures(emailNormalized);
        if (current && current.count >= MAX_LOGIN_ATTEMPTS) return { limited: true };
      }
      console.error('[auth] login precheck unavailable', err && err.code ? err.code : 'DB_ERROR');
      return { unavailable: true };
    } finally {
      if (client) {
        if (locked) {
          try {
            const { rows } = await client.query(
              'SELECT pg_advisory_unlock(hashtextextended($1, 19477)) AS unlocked',
              [emailNormalized]
            );
            if (!rows[0] || rows[0].unlocked !== true) destroyClient = true;
          } catch (_) {
            destroyClient = true;
          }
        }
        client.release(destroyClient ? new Error('advisory lock state could not be confirmed') : undefined);
      }
    }
  }

  try {
    const count = await countRecentFailedLoginAttempts(getPool(), emailNormalized);
    return { limited: count >= MAX_LOGIN_ATTEMPTS };
  } catch (err) {
    console.error('[auth] login precheck unavailable', err && err.code ? err.code : 'DB_ERROR');
    return { unavailable: true };
  }
}

async function login({ email, password, ip }) {
  if (!isValidEmail(email)) return { ok: false, code: 'INVALID_CREDENTIALS' };
  const emailNormalized = normalizeEmail(email);
  const passwordCandidate = typeof password === 'string' ? password : '';
  const memoryFailures = getMemoryEmailFailures(emailNormalized);
  const precheck = await precheckEmailLoginLimit(emailNormalized, memoryFailures);
  if (precheck.unavailable) return { ok: false, code: 'AUTH_UNAVAILABLE' };
  if (precheck.limited) return { ok: false, code: 'RATE_LIMITED' };

  // Do all potentially memory-heavy verification before reserving a DB client.
  let user;
  try {
    user = await findUserByNormalizedEmail(emailNormalized);
  } catch (err) {
    console.error('[auth] login user lookup unavailable', err && err.code ? err.code : 'DB_ERROR');
    return { ok: false, code: 'AUTH_UNAVAILABLE' };
  }
  let match = false;
  if (user) {
    match = await verifyPassword(user.password_hash, passwordCandidate);
  } else {
    await verifyPassword(
      '$argon2id$v=19$m=65536,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      passwordCandidate
    ).catch(() => false);
  }
  const credentialsInvalid = !user || !match;

  let client;
  try {
    client = await getPool().connect();
  } catch (err) {
    console.error('[auth] login decision storage unavailable', err && err.code ? err.code : 'DB_ERROR');
    return { ok: false, code: 'AUTH_UNAVAILABLE' };
  }
  let locked = false;
  let destroyClient = false;
  try {
    locked = await acquireEmailLoginLock(client, emailNormalized);
    if (!locked) return { ok: false, code: 'AUTH_BUSY' };

    try {
      await persistMemoryEmailFailures(client, emailNormalized);
    } catch (err) {
      if (isTransientDbError(err)) {
        const currentMemoryFailures = getMemoryEmailFailures(emailNormalized) || memoryFailures;
        if (currentMemoryFailures && currentMemoryFailures.count >= MAX_LOGIN_ATTEMPTS) {
          return { ok: false, code: 'RATE_LIMITED' };
        }
        if (credentialsInvalid) {
          const baselineAttempts = currentMemoryFailures ? currentMemoryFailures.baselineAttempts : [];
          if (await recordFailedLogin(client, emailNormalized, ip, baselineAttempts)) {
            return { ok: false, code: 'INVALID_CREDENTIALS' };
          }
        }
      }
      console.error('[auth] login failure counter persistence error', err && err.code ? err.code : 'DB_ERROR');
      return { ok: false, code: 'AUTH_UNAVAILABLE' };
    }

    const since = new Date(Date.now() - LOGIN_WINDOW_MS);
    const { rows: countRows } = await client.query(
      `SELECT created_at FROM login_attempts
       WHERE email_normalized = $1 AND success = FALSE AND created_at >= $2
       ORDER BY created_at ASC LIMIT $3`,
      [emailNormalized, since, MAX_LOGIN_ATTEMPTS]
    );
    if (countRows.length >= MAX_LOGIN_ATTEMPTS) {
      return { ok: false, code: 'RATE_LIMITED' };
    }

    if (credentialsInvalid) {
      const baselineAttempts = countRows.map((row) => row.created_at);
      if (!(await recordFailedLogin(client, emailNormalized, ip, baselineAttempts))) {
        return { ok: false, code: 'AUTH_UNAVAILABLE' };
      }
      return { ok: false, code: 'INVALID_CREDENTIALS' };
    }
    if (user.status === 'suspended') {
      const baselineAttempts = countRows.map((row) => row.created_at);
      if (!(await recordFailedLogin(client, emailNormalized, ip, baselineAttempts))) {
        return { ok: false, code: 'AUTH_UNAVAILABLE' };
      }
      return { ok: false, code: 'SUSPENDED' };
    }
    if (!user.email_verified_at) return { ok: false, code: 'EMAIL_NOT_VERIFIED' };

    await recordLoginAttempt(client, emailNormalized, ip, true);
    await client.query('UPDATE users SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1', [
      user.id,
    ]);
    return { ok: true, user: publicUser(user) };
  } catch (err) {
    console.error('[auth] login decision storage error', err && err.code ? err.code : 'DB_ERROR');
    return { ok: false, code: 'AUTH_UNAVAILABLE' };
  } finally {
    if (locked) {
      try {
        const { rows } = await client.query(
          'SELECT pg_advisory_unlock(hashtextextended($1, 19477)) AS unlocked',
          [emailNormalized]
        );
        if (!rows[0] || rows[0].unlocked !== true) destroyClient = true;
      } catch (_) {
        destroyClient = true;
      }
    }
    client.release(destroyClient ? new Error('advisory lock state could not be confirmed') : undefined);
  }
}

async function verifyEmail(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') {
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  const tokenHash = hashToken(rawToken);
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM email_verification_tokens
       WHERE token_hash = $1 FOR UPDATE`,
      [tokenHash]
    );
    const row = rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'INVALID_TOKEN' };
    }
    if (row.used_at) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'TOKEN_USED' };
    }
    if (new Date(row.expires_at) < new Date()) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'TOKEN_EXPIRED' };
    }
    await client.query(
      `UPDATE email_verification_tokens SET used_at = NOW() WHERE id = $1`,
      [row.id]
    );
    await client.query(
      `UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW()), updated_at = NOW()
       WHERE id = $1`,
      [row.user_id]
    );
    await client.query('COMMIT');
    const user = await findUserById(row.user_id);
    return { ok: true, user: publicUser(user) };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function resendVerification({ email, appUrl }) {
  if (!isValidEmail(email)) {
    return { ok: true };
  }
  const emailNormalized = normalizeEmail(email);
  const user = await findUserByNormalizedEmail(emailNormalized);
  if (!user || user.email_verified_at) {
    return { ok: true };
  }

  const { rows } = await getPool().query(
    `SELECT created_at FROM email_verification_tokens
     WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [user.id]
  );
  if (rows[0] && Date.now() - new Date(rows[0].created_at).getTime() < RESEND_COOLDOWN_MS) {
    return { ok: false, code: 'RATE_LIMITED' };
  }

  const rawToken = generateToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + VERIFY_TTL_MS);
  await getPool().query(
    `INSERT INTO email_verification_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
    [user.id, tokenHash, expiresAt]
  );
  const base = appUrl || config.appUrl || 'http://localhost:3000';
  const verifyUrl = `${base}/pages/verify-email.html?token=${encodeURIComponent(rawToken)}`;
  let emailSent = false;
  try {
    const mailResult = await emailService.sendVerificationEmail(
      user.email,
      verifyUrl,
      user.name
    );
    emailSent = Boolean(mailResult && mailResult.sent);
  } catch (mailErr) {
    console.error('[auth] resend verification email failed:', mailErr.message);
  }
  return {
    ok: true,
    emailSent,
    ...(config.isProduction ? {} : { _testVerifyToken: rawToken }),
  };
}

async function requestPasswordReset({ email, appUrl }) {
  if (!isValidEmail(email)) {
    return { ok: true };
  }
  const emailNormalized = normalizeEmail(email);
  const user = await findUserByNormalizedEmail(emailNormalized);
  if (!user || user.status === 'suspended') {
    return { ok: true };
  }

  const rawToken = generateToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + RESET_TTL_MS);
  await getPool().query(
    `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
    [user.id, tokenHash, expiresAt]
  );
  const base = appUrl || config.appUrl || 'http://localhost:3000';
  const resetUrl = `${base}/pages/reset-password.html?token=${encodeURIComponent(rawToken)}`;
  try {
    await emailService.sendPasswordResetEmail(user.email, resetUrl, user.name);
  } catch (mailErr) {
    console.error('[auth] password reset email failed:', mailErr.message);
  }
  return {
    ok: true,
    ...(config.isProduction ? {} : { _testResetToken: rawToken }),
  };
}

async function resetPassword({ token, password, passwordConfirm }) {
  if (!isValidPassword(password) || password !== passwordConfirm) {
    return { ok: false, code: 'VALIDATION', errors: ['Palavra-passe inválida ou não coincide.'] };
  }
  if (!token || typeof token !== 'string') {
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  const tokenHash = hashToken(token);
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM password_reset_tokens WHERE token_hash = $1 FOR UPDATE`,
      [tokenHash]
    );
    const row = rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'INVALID_TOKEN' };
    }
    if (row.used_at) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'TOKEN_USED' };
    }
    if (new Date(row.expires_at) < new Date()) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'TOKEN_EXPIRED' };
    }
    const passwordHash = await hashPassword(password);
    await client.query(
      `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
      [passwordHash, row.user_id]
    );
    await client.query(`UPDATE password_reset_tokens SET used_at = NOW() WHERE id = $1`, [row.id]);
    await client.query(
      `UPDATE password_reset_tokens SET used_at = NOW()
       WHERE user_id = $1 AND used_at IS NULL`,
      [row.user_id]
    );
    await client.query(
      `DELETE FROM session WHERE sess::text LIKE $1`,
      [`%"userId":"${row.user_id}"%`]
    );
    await client.query('COMMIT');
    return { ok: true, userId: row.user_id };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

async function revokeUserSessions(userId) {
  await getPool().query(
    `DELETE FROM session WHERE sess::text LIKE $1`,
    [`%"userId":"${userId}"%`]
  );
}

async function changePassword({ userId, currentPassword, newPassword, newPasswordConfirm }) {
  if (!userId) {
    return { ok: false, code: 'UNAUTHORIZED' };
  }
  if (typeof currentPassword !== 'string' || !currentPassword) {
    return { ok: false, code: 'VALIDATION', errors: ['Indique a palavra-passe atual.'] };
  }
  if (!isValidPassword(newPassword)) {
    return { ok: false, code: 'VALIDATION', errors: ['A nova palavra-passe deve ter entre 8 e 128 caracteres.'] };
  }
  if (newPassword !== newPasswordConfirm) {
    return { ok: false, code: 'VALIDATION', errors: ['A confirmação da nova palavra-passe não coincide.'] };
  }
  if (newPassword === currentPassword) {
    return { ok: false, code: 'VALIDATION', errors: ['A nova palavra-passe deve ser diferente da atual.'] };
  }

  const user = await findUserById(userId);
  if (!user || user.status !== 'active') {
    return { ok: false, code: 'UNAUTHORIZED' };
  }

  const match = await verifyPassword(user.password_hash, currentPassword);
  if (!match) {
    return { ok: false, code: 'INVALID_CURRENT', errors: ['A palavra-passe atual está incorrecta.'] };
  }

  const passwordHash = await hashPassword(newPassword);
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
      [passwordHash, userId]
    );
    await client.query(
      `DELETE FROM session WHERE sess::text LIKE $1`,
      [`%"userId":"${userId}"%`]
    );
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
  return { ok: true };
}

module.exports = {
  publicUser,
  findUserById,
  findUserByNormalizedEmail,
  register,
  login,
  verifyEmail,
  resendVerification,
  requestPasswordReset,
  resetPassword,
  changePassword,
  revokeUserSessions,
  MAX_LOGIN_ATTEMPTS,
};
