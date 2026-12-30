-- Campaign edits never move outstanding claims or reset ticket balances.
ALTER TABLE club_pools ADD COLUMN max_cents INTEGER NOT NULL DEFAULT 200;
UPDATE club_pools SET max_cents=500 WHERE pool='PURCHASE';
ALTER TABLE club_pools ADD COLUMN start_day TEXT;
ALTER TABLE club_pools ADD COLUMN end_day TEXT;
ALTER TABLE club_pools ADD COLUMN restored_from INTEGER;
ALTER TABLE club_pools ADD COLUMN stock_edit TEXT;
ALTER TABLE wheel_prizes ADD COLUMN stock_key TEXT;
ALTER TABLE wheel_prizes ADD COLUMN delay_days INTEGER NOT NULL DEFAULT 0;
UPDATE wheel_prizes SET stock_key=id, delay_days=(pool='PURCHASE'), weight=weight*100 WHERE pool!='LEGACY';
CREATE UNIQUE INDEX club_stock_revision ON wheel_prizes(stock_key,revision);
CREATE TABLE club_controls (
 revision INTEGER PRIMARY KEY, paused INTEGER NOT NULL, legacy_enabled INTEGER NOT NULL,
 purchase_first INTEGER NOT NULL, created_at INTEGER NOT NULL, restored_from INTEGER
);
INSERT INTO club_controls VALUES(1,0,1,0,unixepoch(),NULL);
CREATE VIEW club_policy AS SELECT * FROM club_controls ORDER BY revision DESC LIMIT 1;

-- Reservations can be released or converted on a previous revision.
CREATE VIEW club_stock AS SELECT stock_key, sum(stock_used) AS used, sum(stock_reserved) AS held
 FROM wheel_prizes WHERE stock_key IS NOT NULL GROUP BY stock_key;
CREATE TRIGGER club_stock_floor BEFORE INSERT ON wheel_prizes
 WHEN NEW.stock_total IS NOT NULL AND EXISTS (
 SELECT 1 FROM club_stock WHERE stock_key=NEW.stock_key AND used+held>NEW.stock_total)
 BEGIN SELECT RAISE(ABORT,'STOCK_CONFLICT'); END;

DROP VIEW club_drawable;
DROP VIEW club_eligible;
CREATE VIEW club_eligible AS
 SELECT p.* FROM wheel_prizes p JOIN club_budget b ON b.pool=p.pool AND b.revision=p.revision
 JOIN club_stock s ON s.stock_key=p.stock_key
 WHERE (SELECT paused FROM club_policy)=0 AND b.enabled=1 AND p.club_active=1 AND p.weight>0
 AND (b.start_day IS NULL OR b.start_day<=date('now','+8 hours'))
 AND (b.end_day IS NULL OR b.end_day>=date('now','+8 hours'))
 AND (p.stock_total IS NULL OR s.used+s.held<p.stock_total)
 AND b.today+p.discount_cents<=b.daily_cents AND b.month+p.discount_cents<=b.monthly_cents;
CREATE VIEW club_drawable AS
 SELECT * FROM club_eligible UNION ALL
 SELECT * FROM wheel_prizes WHERE pool='LEGACY' AND is_active=1 AND weight>0
 AND EXISTS (SELECT 1 FROM club_policy WHERE paused=0 AND legacy_enabled=1)
 AND (stock_total IS NULL OR stock_used+stock_reserved<stock_total);

-- The admission statement verifies the exact set displayed, including pool selection.
CREATE VIEW club_preview AS
 SELECT pool, pool || ':' || (SELECT revision FROM club_policy) || ':' || group_concat(id,',') AS preview
 FROM (SELECT pool,id FROM club_drawable ORDER BY pool,id) GROUP BY pool;
