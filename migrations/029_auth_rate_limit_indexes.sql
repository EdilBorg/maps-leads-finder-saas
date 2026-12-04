-- Support recent failed-login lookups by IP. The email/created_at lookup
-- already has login_attempts_email_created_idx from 001_auth.sql.
CREATE INDEX IF NOT EXISTS login_attempts_ip_created_idx
  ON login_attempts (ip, created_at DESC);
