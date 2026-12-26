-- Prize revisions are immutable. Snapshot terms only on newly issued Club coupons.
ALTER TABLE wheel_prizes ADD COLUMN min_units INTEGER NOT NULL DEFAULT 1 CHECK(min_units BETWEEN 1 AND 999);
ALTER TABLE wheel_prizes ADD COLUMN stackable INTEGER NOT NULL DEFAULT 0 CHECK(stackable IN (0,1));
CREATE TABLE coupon_terms (
 coupon_id TEXT PRIMARY KEY REFERENCES coupons(id),
 min_units INTEGER NOT NULL,
 stackable INTEGER NOT NULL
);
-- A guest's terms are fixed at draw time, even if authentication finishes after upgrade.
CREATE TABLE pre_terms_guest_claims (
 claim_id TEXT PRIMARY KEY REFERENCES guest_spin_claims(id) ON DELETE CASCADE
);
INSERT INTO pre_terms_guest_claims SELECT id FROM guest_spin_claims WHERE status='PENDING_AUTH';
CREATE TRIGGER club_snapshot_terms AFTER INSERT ON coupons
WHEN NOT EXISTS (
 SELECT 1 FROM wheel_spins s JOIN pre_terms_guest_claims h ON h.claim_id=s.guest_claim_id
 WHERE s.id=NEW.spin_id
)
BEGIN
 INSERT INTO coupon_terms(coupon_id,min_units,stackable)
 SELECT NEW.id,min_units,stackable FROM wheel_prizes WHERE id=NEW.prize_id AND pool IN ('WELCOME','PURCHASE');
END;

CREATE TABLE voucher_settings (
 id INTEGER PRIMARY KEY CHECK(id=1),
 revision INTEGER NOT NULL,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 ttl INTEGER NOT NULL CHECK(ttl BETWEEN 30 AND 300)
);
INSERT INTO voucher_settings VALUES(1,1,1,120);

-- Reserve even cancelled PINs until expiry, so a recently replaced PIN cannot identify another coupon.
CREATE TABLE voucher_codes (
 id TEXT PRIMARY KEY,
 coupon_id TEXT NOT NULL REFERENCES coupons(id),
 pin_digest TEXT NOT NULL UNIQUE,
 qr_digest TEXT NOT NULL UNIQUE,
 revision INTEGER NOT NULL,
 created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL,
 revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
);
CREATE INDEX voucher_expiry ON voucher_codes(expires_at);
CREATE INDEX voucher_by_coupon ON voucher_codes(coupon_id,revoked);
-- Keep PIN reservations until expiry, even when membership is restored.
CREATE TRIGGER voucher_revoke_member AFTER UPDATE OF status,phone_e164 ON users
WHEN NEW.status <> 'ACTIVE' OR NEW.phone_e164 IS NULL OR OLD.phone_e164 IS NOT NEW.phone_e164
BEGIN
 UPDATE voucher_codes SET revoked=1
 WHERE revoked=0 AND coupon_id IN (SELECT id FROM coupons WHERE user_id=NEW.id);
END;
CREATE TRIGGER voucher_rotate AFTER INSERT ON voucher_codes BEGIN
 UPDATE voucher_codes SET revoked=1 WHERE coupon_id=NEW.coupon_id AND revoked=0 AND id<>NEW.id;
END;
CREATE VIEW presentable_coupons AS
 SELECT c.id AS coupon_id,c.user_id,c.expires_at,v.ttl,v.revision
 FROM coupons c JOIN wheel_prizes p ON p.id=c.prize_id JOIN users u ON u.id=c.user_id
 JOIN voucher_settings v ON v.id=1
 WHERE v.enabled=1 AND p.pool IN ('WELCOME','PURCHASE') AND c.status='ISSUED'
 AND u.status='ACTIVE' AND u.phone_e164 IS NOT NULL
 AND coalesce(c.starts_at,c.created_at)<=unixepoch() AND c.expires_at>unixepoch();
CREATE VIEW active_voucher_codes AS
 SELECT t.id,t.coupon_id,t.pin_digest,t.qr_digest,t.expires_at,c.user_id
 FROM voucher_codes t JOIN presentable_coupons c USING(coupon_id,revision)
 WHERE t.revoked=0 AND t.expires_at>unixepoch();
