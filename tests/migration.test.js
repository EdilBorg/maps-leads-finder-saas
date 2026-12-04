const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

describe('migration SQL shape', () => {
  it('001_auth.sql has no OIDS clause and defines session PK', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '001_auth.sql'), 'utf8');
    assert.equal(/WITH\s*\(\s*OIDS/i.test(sql), false);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS "session"/);
    assert.match(sql, /PRIMARY KEY/);
    assert.match(sql, /rate_limit_buckets/);
  });

  it('adds the auth failure lookup index without replacing the email index', () => {
    const auth = fs.readFileSync(path.join(__dirname, '..', 'migrations', '001_auth.sql'), 'utf8');
    const rateLimit = fs.readFileSync(path.join(__dirname, '..', 'migrations', '029_auth_rate_limit_indexes.sql'), 'utf8');
    assert.match(auth, /login_attempts_email_created_idx ON login_attempts \(email_normalized, created_at DESC\)/);
    assert.match(rateLimit, /CREATE INDEX IF NOT EXISTS login_attempts_ip_created_idx\s+ON login_attempts \(ip, created_at DESC\)/);
  });

  it('002_fix_session_oids.sql is idempotent DDL without OIDS clause', () => {
    const sql = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', '002_fix_session_oids.sql'),
      'utf8'
    );
    assert.equal(/WITH\s*\(\s*OIDS/i.test(sql), false);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS "session"/);
  });
});
