-- Preserve command deduplication while waiting for Telegram to permit a retry.
ALTER TABLE telegram_updates ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE telegram_updates ADD COLUMN rejections INTEGER NOT NULL DEFAULT 0;
CREATE TABLE telegram_chat_limits (
  chat_id TEXT PRIMARY KEY,
  retry_at INTEGER NOT NULL
);
CREATE INDEX telegram_limit_expiry ON telegram_chat_limits(retry_at);

-- Explicit, private-chat opt-in. No backfill of old purchases, vouchers or member data.
CREATE TABLE telegram_alert_settings (
  chat_id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  rejected_at INTEGER NOT NULL DEFAULT 0,
  command_date INTEGER NOT NULL,
  update_id INTEGER NOT NULL
);
CREATE INDEX telegram_alert_member ON telegram_alert_settings(user_id) WHERE enabled=1;

CREATE TABLE telegram_alerts (
  kind TEXT NOT NULL CHECK(kind IN ('GRANT','VOUCHER','EXPIRY')),
  source_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  -- Stamp the opt-in known at creation, independent of any retry time.
  consent_date INTEGER NOT NULL,
  consent_id INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','sent','cancelled','failed','unknown')),
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(kind,source_id)
);
CREATE INDEX telegram_alert_due ON telegram_alerts(state,due_at,deadline);
CREATE INDEX telegram_alert_chat ON telegram_alerts(chat_id,state);
CREATE INDEX telegram_alert_retention ON telegram_alerts(deadline);

CREATE TRIGGER telegram_alert_stop AFTER UPDATE OF enabled,user_id ON telegram_alert_settings
WHEN NEW.enabled=0 OR NEW.user_id IS NOT OLD.user_id BEGIN
  UPDATE telegram_alerts SET state='cancelled' WHERE chat_id=OLD.chat_id AND state IN ('pending','sending');
END;
-- Record only the start of the current eligible identity. Profile edits and a
-- second bind of the same account must not invalidate an existing opt-in.
CREATE TABLE telegram_alert_bindings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  valid_after INTEGER NOT NULL
);
INSERT INTO telegram_alert_bindings(user_id,valid_after)
  SELECT id,unixepoch() FROM users
  WHERE telegram_id IS NOT NULL AND phone_e164 IS NOT NULL AND status='ACTIVE';
CREATE TRIGGER telegram_alert_initial_binding AFTER INSERT ON users
WHEN NEW.telegram_id IS NOT NULL AND NEW.phone_e164 IS NOT NULL AND NEW.status='ACTIVE' BEGIN
  INSERT INTO telegram_alert_bindings(user_id,valid_after) VALUES(NEW.id,unixepoch());
END;
CREATE TRIGGER telegram_alert_identity_change AFTER UPDATE OF telegram_id,status,phone_e164 ON users
WHEN NEW.telegram_id IS NOT OLD.telegram_id OR NEW.status IS NOT OLD.status OR NEW.phone_e164 IS NOT OLD.phone_e164 BEGIN
  UPDATE telegram_alert_settings SET enabled=0,user_id=NULL WHERE chat_id=OLD.telegram_id AND user_id=OLD.id;
  DELETE FROM telegram_alert_bindings WHERE user_id=OLD.id;
  INSERT INTO telegram_alert_bindings(user_id,valid_after)
    SELECT NEW.id,unixepoch()
    WHERE NEW.telegram_id IS NOT NULL AND NEW.phone_e164 IS NOT NULL AND NEW.status='ACTIVE';
END;

-- Enqueue in the source transaction, never call Telegram on the write path.
CREATE TRIGGER telegram_alert_grant AFTER INSERT ON ticket_grants BEGIN
  INSERT INTO telegram_alerts(kind,source_id,user_id,chat_id,consent_date,consent_id,due_at,deadline)
  SELECT 'GRANT',NEW.id,NEW.user_id,chat_id,command_date,update_id,unixepoch(),unixepoch()+3600
  FROM telegram_alert_settings WHERE user_id=NEW.user_id AND enabled=1;
END;

CREATE TRIGGER telegram_alert_coupon AFTER INSERT ON coupons
WHEN NEW.status='ISSUED' AND EXISTS (
  SELECT 1 FROM wheel_prizes WHERE id=NEW.prize_id AND pool IN ('WELCOME','PURCHASE')
) BEGIN
  INSERT INTO telegram_alerts(kind,source_id,user_id,chat_id,consent_date,consent_id,due_at,deadline)
  SELECT 'VOUCHER',NEW.id,NEW.user_id,chat_id,command_date,update_id,unixepoch(),min(NEW.expires_at,unixepoch()+3600)
  FROM telegram_alert_settings WHERE user_id=NEW.user_id AND enabled=1;
  INSERT INTO telegram_alerts(kind,source_id,user_id,chat_id,consent_date,consent_id,due_at,deadline)
  SELECT 'EXPIRY',NEW.id,NEW.user_id,chat_id,command_date,update_id,
    max(NEW.expires_at-86400,coalesce(NEW.starts_at,NEW.created_at),unixepoch()+3600),NEW.expires_at
  FROM telegram_alert_settings WHERE user_id=NEW.user_id AND enabled=1 AND NEW.expires_at>unixepoch()+3600;
END;
CREATE TRIGGER telegram_alert_coupon_closed AFTER UPDATE OF status ON coupons
WHEN NEW.status<>'ISSUED' BEGIN
  UPDATE telegram_alerts SET state='cancelled'
    WHERE source_id=NEW.id AND kind IN ('VOUCHER','EXPIRY') AND state IN ('pending','sending');
END;
