-- Legacy prizes keep both their identity and their outstanding claims.
ALTER TABLE wheel_prizes ADD COLUMN pool TEXT NOT NULL DEFAULT 'LEGACY'
 CHECK(pool IN ('LEGACY','WELCOME','PURCHASE'));
ALTER TABLE wheel_prizes ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wheel_prizes ADD COLUMN club_active INTEGER NOT NULL DEFAULT 0 CHECK(club_active IN (0,1));
CREATE INDEX wheel_pool_revision ON wheel_prizes(pool,revision);
CREATE INDEX coupon_history ON coupons(user_id,created_at DESC,id DESC);
CREATE TABLE club_pools (
 pool TEXT NOT NULL CHECK(pool IN ('WELCOME','PURCHASE')),
 revision INTEGER NOT NULL,
 daily_cents INTEGER NOT NULL CHECK(daily_cents>=0),
 monthly_cents INTEGER NOT NULL CHECK(monthly_cents>=daily_cents),
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 created_at INTEGER NOT NULL,
 PRIMARY KEY(pool,revision)
);
INSERT INTO club_pools VALUES
 ('WELCOME',1,3000,30000,1,unixepoch()),('PURCHASE',1,10000,120000,1,unixepoch());

INSERT INTO wheel_prizes(id,code,title,prize_type,discount_cents,weight,valid_days,sort_order,pool,revision,is_active,club_active) VALUES
 ('club_0_0','CLUB_0_0','RM 0.50','COUPON_FIXED',50,50,14,0,'WELCOME',1,0,1),
 ('club_0_1','CLUB_0_1','RM 1.00','COUPON_FIXED',100,40,14,1,'WELCOME',1,0,1),
 ('club_0_2','CLUB_0_2','RM 2.00','COUPON_FIXED',200,10,14,2,'WELCOME',1,0,1),
 ('club_1_0','CLUB_1_0','RM 0.50','COUPON_FIXED',50,45,30,0,'PURCHASE',1,0,1),
 ('club_1_1','CLUB_1_1','RM 1.00','COUPON_FIXED',100,35,30,1,'PURCHASE',1,0,1),
 ('club_1_2','CLUB_1_2','RM 2.00','COUPON_FIXED',200,15,30,2,'PURCHASE',1,0,1),
 ('club_1_3','CLUB_1_3','RM 3.00','COUPON_FIXED',300,4,30,3,'PURCHASE',1,0,1),
 ('club_1_4','CLUB_1_4','RM 5.00','COUPON_FIXED',500,1,30,4,'PURCHASE',1,0,1);

-- Charge each draw once at reservation time, including across month boundaries.
-- Expiring an unverified hold releases its original allocation.
CREATE TABLE club_allocations (
 draw_id TEXT PRIMARY KEY,
 pool TEXT NOT NULL,
 cents INTEGER NOT NULL,
 day TEXT NOT NULL
);
CREATE INDEX club_cost ON club_allocations(pool,day,cents);
CREATE VIEW club_budget AS
 SELECT b.*,
 COALESCE((SELECT SUM(cents) FROM club_allocations WHERE pool=b.pool AND day=date('now','+8 hours')),0) AS today,
 COALESCE((SELECT SUM(cents) FROM club_allocations WHERE pool=b.pool AND day>=date('now','+8 hours','start of month')),0) AS month
 FROM club_pools b WHERE revision=(SELECT MAX(revision) FROM club_pools WHERE pool=b.pool);
CREATE VIEW club_eligible AS
 SELECT p.* FROM wheel_prizes p JOIN club_budget b ON b.pool=p.pool AND b.revision=p.revision
 WHERE b.enabled=1 AND p.club_active=1 AND p.weight>0
 AND (p.stock_total IS NULL OR p.stock_used+p.stock_reserved<p.stock_total)
 AND b.today+p.discount_cents<=b.daily_cents AND b.month+p.discount_cents<=b.monthly_cents;

CREATE TRIGGER club_hold AFTER INSERT ON guest_spin_claims BEGIN
 INSERT INTO club_allocations SELECT NEW.id,pool,discount_cents,date('now','+8 hours')
 FROM wheel_prizes WHERE id=NEW.prize_id AND pool='WELCOME';
END;
CREATE TRIGGER club_release AFTER UPDATE OF status ON guest_spin_claims
 WHEN OLD.status='PENDING_AUTH' AND NEW.status='EXPIRED' BEGIN
 DELETE FROM club_allocations WHERE draw_id=NEW.id;
END;
CREATE TRIGGER club_member_draw AFTER INSERT ON wheel_spins WHEN NEW.guest_claim_id IS NULL BEGIN
 INSERT INTO club_allocations SELECT NEW.id,pool,discount_cents,date('now','+8 hours')
 FROM wheel_prizes WHERE id=NEW.prize_id AND pool!='LEGACY';
END;

-- The original total stays authoritative. Only evidenced grants count as paid.
-- Worst case: every non-guest spin since a grant consumed paid credit first.
-- Net each second before the reverse running sum so ties never invent paid credit.
ALTER TABLE users ADD COLUMN purchase_tickets INTEGER NOT NULL DEFAULT 0
 CHECK(purchase_tickets>=0 AND purchase_tickets+intro_available<=spin_tickets);
ALTER TABLE wheel_spins ADD COLUMN ticket_source TEXT
 CHECK(ticket_source IN ('WELCOME','PURCHASE','LEGACY'));
ALTER TABLE coupons ADD COLUMN starts_at INTEGER;
WITH events AS (
 SELECT user_id,created_at,tickets AS delta FROM ticket_grants
 UNION ALL
 SELECT user_id,created_at,-1 FROM wheel_spins WHERE guest_claim_id IS NULL
), running AS (
 SELECT user_id,SUM(SUM(delta)) OVER (PARTITION BY user_id ORDER BY created_at DESC) AS balance
 FROM events GROUP BY user_id,created_at
), proven AS (
 SELECT user_id,MAX(balance) AS paid FROM running GROUP BY user_id HAVING MAX(balance)>0
)
UPDATE users SET purchase_tickets=MIN(spin_tickets-intro_available,proven.paid)
 FROM proven WHERE users.id=proven.user_id;

DROP TRIGGER ticket_grant_credit;
CREATE TRIGGER ticket_grant_credit AFTER INSERT ON ticket_grants BEGIN
 UPDATE users SET spin_tickets=spin_tickets+1,purchase_tickets=purchase_tickets+1,
   updated_at=NEW.created_at WHERE id=NEW.user_id;
 SELECT CASE WHEN changes()!=1 THEN RAISE(ABORT,'GRANT_CREDIT_FAILED') END;
END;

-- The pre-Club Worker has no source field and never sees new prizes as active.
-- During cutover refuse its new draws. Keep already reserved guest claims deliverable.
CREATE VIEW club_drawable AS
 SELECT * FROM club_eligible
 UNION ALL
 SELECT * FROM wheel_prizes WHERE pool='LEGACY' AND is_active=1 AND weight>0
 AND (stock_total IS NULL OR stock_used+stock_reserved<stock_total);

CREATE TRIGGER club_guest_admission BEFORE INSERT ON guest_spin_claims BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM club_eligible
   WHERE id=NEW.prize_id AND pool='WELCOME') THEN RAISE(ABORT,'CLUB_HOLD_DENIED') END;
END;

CREATE TRIGGER club_draw_admission BEFORE INSERT ON wheel_spins
WHEN NEW.guest_claim_id IS NULL BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM club_drawable p JOIN users u ON u.id=NEW.user_id
   WHERE p.id=NEW.prize_id AND p.pool=NEW.ticket_source AND u.status='ACTIVE'
   AND u.pending_guest_id IS NULL AND CASE NEW.ticket_source
     WHEN 'WELCOME' THEN u.intro_available=1
     WHEN 'PURCHASE' THEN u.purchase_tickets>0
     WHEN 'LEGACY' THEN u.spin_tickets>u.intro_available+u.purchase_tickets
   END) THEN RAISE(ABORT,'CLUB_DRAW_DENIED') END;
END;

CREATE TRIGGER club_claim_admission BEFORE INSERT ON wheel_spins
WHEN NEW.guest_claim_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM guest_spin_claims g JOIN wheel_prizes p ON p.id=g.prize_id
   WHERE g.id=NEW.guest_claim_id AND g.status='PENDING_AUTH' AND g.prize_id=NEW.prize_id
   AND p.pool IN ('WELCOME','LEGACY')) THEN RAISE(ABORT,'CLUB_CLAIM_DENIED') END;
END;

-- An old agent API must not be able to redeem Club coupons after a Worker rollback.
CREATE TRIGGER club_no_legacy_redemption BEFORE INSERT ON redemptions
 WHEN EXISTS (SELECT 1 FROM coupons c JOIN wheel_prizes p ON p.id=c.prize_id
   WHERE c.id=NEW.coupon_id AND p.pool!='LEGACY') BEGIN
 SELECT RAISE(ABORT,'CLUB_COUPON_READ_ONLY');
END;
