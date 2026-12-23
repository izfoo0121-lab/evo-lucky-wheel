-- One of spin_tickets is the introductory draw while this flag is set.
-- Never reinterpret existing purchase tickets as welcome rewards.
ALTER TABLE users ADD COLUMN intro_available INTEGER NOT NULL DEFAULT 0
  CHECK (intro_available IN (0, 1) AND spin_tickets >= intro_available);
