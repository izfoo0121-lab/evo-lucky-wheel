-- Once OTP succeeds the prize is owed to this member, even after the guest deadline.
ALTER TABLE users ADD COLUMN pending_guest_id TEXT REFERENCES guest_spin_claims(id);
CREATE UNIQUE INDEX idx_pending_guest_owner ON users(pending_guest_id) WHERE pending_guest_id IS NOT NULL;
ALTER TABLE guest_spin_claims ADD COLUMN salesman_id TEXT REFERENCES salesmen(id);
