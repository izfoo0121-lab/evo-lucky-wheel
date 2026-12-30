-- Separate from legacy agent commissions. A lock never outlives the original credential.
CREATE TABLE club_locks (
 id TEXT PRIMARY KEY,
 coupon_id TEXT NOT NULL UNIQUE REFERENCES coupons(id),
 code_id TEXT NOT NULL,
 salesman_id TEXT NOT NULL REFERENCES salesmen(id),
 token_version INTEGER NOT NULL,
 expires_at INTEGER NOT NULL
);
CREATE VIEW live_club_locks AS
 SELECT l.*,v.user_id FROM club_locks l
 JOIN active_voucher_codes v ON v.id=l.code_id AND v.coupon_id=l.coupon_id
 JOIN salesmen s ON s.id=l.salesman_id AND s.is_active=1
 JOIN salesman_access a ON a.salesman_id=s.id AND a.token_version=l.token_version
 WHERE l.expires_at>unixepoch();

CREATE TABLE club_redemptions (
 id TEXT PRIMARY KEY,
 coupon_id TEXT NOT NULL UNIQUE REFERENCES coupons(id),
 salesman_id TEXT NOT NULL REFERENCES salesmen(id),
 user_id TEXT NOT NULL REFERENCES users(id),
 member_code TEXT NOT NULL,
 sale_reference TEXT NOT NULL UNIQUE,
 purchase_quantity INTEGER NOT NULL CHECK(purchase_quantity BETWEEN 1 AND 1000000),
 amount_cents INTEGER NOT NULL,
 discount_cents INTEGER NOT NULL CHECK(discount_cents>0 AND discount_cents<=amount_cents),
 stacked INTEGER NOT NULL CHECK(stacked IN (0,1)),
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 review TEXT NOT NULL DEFAULT 'PENDING' CHECK(review IN ('PENDING','MATCHED','FLAGGED')),
 review_version INTEGER NOT NULL DEFAULT 0,
 reviewed_at INTEGER
);
CREATE INDEX club_sales_history ON club_redemptions(salesman_id,created_at DESC,id);
CREATE INDEX club_review_history ON club_redemptions(review,created_at DESC,id);
CREATE TABLE club_review_log (
 id INTEGER PRIMARY KEY,
 receipt_id TEXT NOT NULL REFERENCES club_redemptions(id),
 decision TEXT NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TRIGGER club_review_audit AFTER UPDATE OF review ON club_redemptions
WHEN NEW.review<>OLD.review BEGIN
 INSERT INTO club_review_log(receipt_id,decision) VALUES(NEW.id,NEW.review);
END;

-- The same invoice can earn a spin, but both records must agree.
CREATE TRIGGER club_grant_invoice BEFORE INSERT ON ticket_grants
WHEN EXISTS(SELECT 1 FROM club_redemptions r WHERE r.sale_reference=NEW.sale_reference
 AND (r.user_id<>NEW.user_id OR r.salesman_id<>NEW.salesman_id OR r.purchase_quantity<>NEW.purchase_quantity))
BEGIN SELECT RAISE(ABORT,'CLUB_INVOICE_MISMATCH'); END;

CREATE TRIGGER club_spend AFTER INSERT ON club_redemptions BEGIN
 UPDATE coupons SET status='REDEEMED',redeemed_at=NEW.created_at
 WHERE id=NEW.coupon_id AND user_id=NEW.user_id AND status='ISSUED' AND expires_at>unixepoch();
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'CLUB_SPEND_FAILED') END;
 UPDATE voucher_codes SET revoked=1 WHERE coupon_id=NEW.coupon_id AND revoked=0;
 DELETE FROM club_locks WHERE coupon_id=NEW.coupon_id;
END;
