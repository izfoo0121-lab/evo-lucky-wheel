-- Keep original invoice spellings and all historical credits, including duplicates.
CREATE TABLE ticket_grant_references (
  reference_key TEXT NOT NULL PRIMARY KEY,
  grant_id TEXT NOT NULL UNIQUE REFERENCES ticket_grants(id)
);

CREATE TABLE ticket_grant_reversals (
  grant_id TEXT NOT NULL PRIMARY KEY REFERENCES ticket_grants(id),
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 200),
  operator TEXT NOT NULL CHECK(length(trim(operator)) BETWEEN 1 AND 80),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  -- Snapshot the receipt so a retry after another purchase or draw is identical.
  remaining_tickets INTEGER NOT NULL,
  purchase_tickets INTEGER NOT NULL
);

-- Index both sides without changing the redemption table's own uniqueness rule.
CREATE INDEX ticket_grants_invoice_key ON ticket_grants(
  replace(replace(replace(replace(replace(upper(trim(sale_reference)), '-', ''), '_', ''), '.', ''), '/', ''), ' ', '')
);
CREATE INDEX club_redemptions_invoice_key ON club_redemptions(
  replace(replace(replace(replace(replace(upper(trim(sale_reference)), '-', ''), '_', ''), '.', ''), '/', ''), ' ', '')
);

-- Check every unreversed historical grant, even if a different row owns the key.
CREATE VIEW active_ticket_grant_invoices AS
  SELECT g.id,g.user_id,g.member_code,g.salesman_id,g.purchase_quantity,g.created_at,
    replace(replace(replace(replace(replace(upper(trim(g.sale_reference)), '-', ''), '_', ''), '.', ''), '/', ''), ' ', '') AS reference_key
  FROM ticket_grants g
  WHERE NOT EXISTS (SELECT 1 FROM ticket_grant_reversals v WHERE v.grant_id=g.id);

CREATE VIEW club_redemption_invoices AS
  SELECT user_id,salesman_id,purchase_quantity,
    replace(replace(replace(replace(replace(upper(trim(sale_reference)), '-', ''), '_', ''), '.', ''), '/', ''), ' ', '') AS reference_key
  FROM club_redemptions;

-- The reversal table starts empty. Only the backfill may skip a duplicate.
INSERT INTO ticket_grant_references(reference_key,grant_id)
  SELECT reference_key,id FROM active_ticket_grant_invoices WHERE true
  ORDER BY created_at,id
  ON CONFLICT(reference_key) DO NOTHING;

-- An outer INSERT OR IGNORE / REPLACE can override a trigger's default
-- uniqueness policy. Never silently skip or replace a reservation after backfill.
CREATE TRIGGER ticket_grant_reference_conflict BEFORE INSERT ON ticket_grant_references
WHEN EXISTS(SELECT 1 FROM ticket_grant_references
            WHERE reference_key=NEW.reference_key OR grant_id=NEW.grant_id)
BEGIN SELECT RAISE(ABORT,'SALE_REFERENCE_EXISTS'); END;

CREATE TRIGGER ticket_grant_reserve_reference AFTER INSERT ON ticket_grants BEGIN
  INSERT INTO ticket_grant_references(reference_key,grant_id)
  VALUES(replace(replace(replace(replace(replace(upper(trim(NEW.sale_reference)), '-', ''), '_', ''), '.', ''), '/', ''), ' ', ''), NEW.id);
END;

DROP TRIGGER club_grant_invoice;
CREATE TRIGGER club_grant_invoice BEFORE INSERT ON ticket_grants
WHEN EXISTS(
  SELECT 1 FROM club_redemption_invoices r
  WHERE r.reference_key=replace(replace(replace(replace(replace(upper(trim(NEW.sale_reference)), '-', ''), '_', ''), '.', ''), '/', ''), ' ', '')
    AND (r.user_id<>NEW.user_id OR r.salesman_id<>NEW.salesman_id OR r.purchase_quantity<>NEW.purchase_quantity)
)
BEGIN SELECT RAISE(ABORT,'CLUB_INVOICE_MISMATCH'); END;

-- Block replacement even with recursive delete triggers disabled.
CREATE TRIGGER ticket_grant_reversal_no_replace BEFORE INSERT ON ticket_grant_reversals
WHEN EXISTS(SELECT 1 FROM ticket_grant_reversals WHERE grant_id=NEW.grant_id)
BEGIN SELECT RAISE(ABORT,'GRANT_ALREADY_REVERSED'); END;
CREATE TRIGGER ticket_grant_reversal_no_update BEFORE UPDATE ON ticket_grant_reversals
BEGIN SELECT RAISE(ABORT,'GRANT_REVERSAL_IMMUTABLE'); END;
CREATE TRIGGER ticket_grant_reversal_no_delete BEFORE DELETE ON ticket_grant_reversals
BEGIN SELECT RAISE(ABORT,'GRANT_REVERSAL_IMMUTABLE'); END;

CREATE TRIGGER ticket_grant_reverse AFTER INSERT ON ticket_grant_reversals BEGIN
  UPDATE users SET spin_tickets=spin_tickets-1, purchase_tickets=purchase_tickets-1,
    updated_at=NEW.created_at
  WHERE id=(SELECT user_id FROM ticket_grants WHERE id=NEW.grant_id)
    AND purchase_tickets>=1 AND spin_tickets>=purchase_tickets+intro_available;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'GRANT_TICKET_SPENT') END;

  UPDATE telegram_alerts SET state='cancelled'
  WHERE kind='GRANT' AND source_id=NEW.grant_id AND state IN ('pending','sending');
END;
