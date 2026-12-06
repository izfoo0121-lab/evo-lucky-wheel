CREATE TABLE salesman_access (
 salesman_id TEXT PRIMARY KEY REFERENCES salesmen(id),
 password_hash TEXT,
 password_salt TEXT,
 token_version INTEGER NOT NULL DEFAULT 1,
 daily_limit INTEGER NOT NULL DEFAULT 0 CHECK(daily_limit BETWEEN 0 AND 1000000),
 total_limit INTEGER NOT NULL DEFAULT 0 CHECK(total_limit BETWEEN 0 AND 1000000)
);
CREATE TRIGGER salesman_disable_sessions AFTER UPDATE OF is_active ON salesmen
WHEN NEW.is_active = 0 BEGIN
 UPDATE salesman_access SET token_version=token_version+1 WHERE salesman_id=NEW.id;
END;
CREATE TABLE ticket_grants (
 id TEXT PRIMARY KEY,
 request_key TEXT NOT NULL UNIQUE,
 salesman_id TEXT NOT NULL REFERENCES salesmen(id),
 token_version INTEGER NOT NULL,
 user_id TEXT NOT NULL REFERENCES users(id),
 member_code TEXT NOT NULL,
 masked_phone TEXT NOT NULL,
 sale_reference TEXT NOT NULL UNIQUE,
 purchase_quantity INTEGER NOT NULL CHECK(purchase_quantity BETWEEN 1 AND 1000000),
 tickets INTEGER NOT NULL DEFAULT 1 CHECK(tickets=1),
 created_at INTEGER NOT NULL,
 singapore_day TEXT NOT NULL,
 reconciliation_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(reconciliation_status='PENDING')
);
CREATE INDEX idx_ticket_grants_salesman_day ON ticket_grants(salesman_id,singapore_day);
CREATE INDEX idx_ticket_grants_created ON ticket_grants(created_at DESC,id);
CREATE TRIGGER ticket_grant_admission BEFORE INSERT ON ticket_grants BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM salesmen s JOIN salesman_access a ON a.salesman_id=s.id WHERE s.id=NEW.salesman_id AND s.is_active=1 AND a.password_hash IS NOT NULL AND a.token_version=NEW.token_version) THEN RAISE(ABORT,'GRANT_SESSION_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.user_id AND referral_code=NEW.member_code AND phone_e164 IS NOT NULL AND status='ACTIVE') THEN RAISE(ABORT,'GRANT_CUSTOMER_INVALID') END;
 SELECT CASE WHEN NEW.singapore_day != date(NEW.created_at,'unixepoch','+8 hours') THEN RAISE(ABORT,'GRANT_DAY_INVALID') END;
 SELECT CASE WHEN (SELECT count(*) FROM ticket_grants WHERE salesman_id=NEW.salesman_id) >= (SELECT total_limit FROM salesman_access WHERE salesman_id=NEW.salesman_id) OR (SELECT count(*) FROM ticket_grants WHERE salesman_id=NEW.salesman_id AND singapore_day=NEW.singapore_day) >= (SELECT daily_limit FROM salesman_access WHERE salesman_id=NEW.salesman_id) THEN RAISE(ABORT,'GRANT_QUOTA_EXCEEDED') END;
END;
CREATE TRIGGER ticket_grant_credit AFTER INSERT ON ticket_grants BEGIN
 UPDATE users SET spin_tickets=spin_tickets+1,updated_at=NEW.created_at WHERE id=NEW.user_id;
 SELECT CASE WHEN changes()!=1 THEN RAISE(ABORT,'GRANT_CREDIT_FAILED') END;
END;
CREATE TRIGGER ticket_grant_immutable_update BEFORE UPDATE ON ticket_grants BEGIN SELECT RAISE(ABORT,'GRANT_IMMUTABLE'); END;
CREATE TRIGGER ticket_grant_immutable_delete BEFORE DELETE ON ticket_grants BEGIN SELECT RAISE(ABORT,'GRANT_IMMUTABLE'); END;
