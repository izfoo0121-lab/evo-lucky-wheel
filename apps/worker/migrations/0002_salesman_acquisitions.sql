CREATE TABLE salesmen (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL
);
ALTER TABLE otp_challenges ADD COLUMN salesman_id TEXT REFERENCES salesmen(id);
CREATE TABLE salesman_acquisitions (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  phone_e164 TEXT NOT NULL UNIQUE,
  salesman_id TEXT NOT NULL REFERENCES salesmen(id),
  verified_at INTEGER NOT NULL,
  challenge_id TEXT NOT NULL UNIQUE REFERENCES otp_challenges(id)
);
CREATE INDEX idx_salesman_acquisitions_verified ON salesman_acquisitions(salesman_id, verified_at DESC, user_id);
