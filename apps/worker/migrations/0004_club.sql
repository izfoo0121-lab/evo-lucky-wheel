-- Historical duplicates remain readable. New admissions check this index in the D1 batch.
CREATE INDEX IF NOT EXISTS idx_guest_member ON guest_spin_claims(claimed_user_id, status);
CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id INTEGER PRIMARY KEY,
  received_at INTEGER NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0
);
