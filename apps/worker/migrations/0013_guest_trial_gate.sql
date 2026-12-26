-- Keep this protection installed across Pages and Worker rollbacks. Old
-- writers omit gate_revision. NULL is valid for history, never for a new hold.
CREATE TABLE guest_trial_gate (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  paused INTEGER NOT NULL CHECK (paused IN (0, 1))
);
-- An owner must explicitly open new trials after the compatible pair is ready.
INSERT INTO guest_trial_gate (id, revision, paused) VALUES (1, 1, 1);
ALTER TABLE guest_spin_claims ADD COLUMN gate_revision INTEGER;

CREATE TRIGGER guest_trial_admission BEFORE INSERT ON guest_spin_claims
WHEN NOT EXISTS (
  SELECT 1 FROM guest_trial_gate
  WHERE id = 1 AND paused = 0 AND revision = NEW.gate_revision
)
BEGIN
  SELECT RAISE(ABORT, 'GUEST_GATE_DENIED');
END;

-- Before the first cutover a still-running v1 timer can erase the last
-- browser reference. Wait for actual settlement, not just a wall-clock
-- deadline. This neither assigns holds to a device nor expires any claim.
CREATE INDEX guest_legacy_pending ON guest_spin_claims(status)
  WHERE gate_revision IS NULL AND status = 'PENDING_AUTH';
CREATE TRIGGER guest_trial_cutover BEFORE UPDATE OF paused ON guest_trial_gate
WHEN NEW.paused = 0 AND EXISTS (
  SELECT 1 FROM guest_spin_claims WHERE gate_revision IS NULL AND status = 'PENDING_AUTH'
)
BEGIN
  SELECT RAISE(ABORT, 'GUEST_LEGACY_PENDING');
END;
