-- No implicit enrolment. /notify is necessary, but never sufficient.
CREATE TABLE weekly_consent (
  chat_id TEXT PRIMARY KEY REFERENCES telegram_alert_settings(chat_id) ON DELETE CASCADE,
  command_date INTEGER NOT NULL,
  update_id INTEGER NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
);

CREATE VIEW weekly_audience AS
 SELECT a.chat_id,a.user_id,a.command_date AS consent_date,a.update_id AS consent_id
 FROM telegram_alert_settings a JOIN weekly_consent w USING(chat_id)
 JOIN users u ON u.id=a.user_id AND u.telegram_id=a.chat_id
 JOIN telegram_alert_bindings b ON b.user_id=u.id
 WHERE a.enabled=1 AND w.enabled=1 AND u.status='ACTIVE' AND u.phone_e164 IS NOT NULL
   AND w.command_date>b.valid_after AND w.command_date>a.rejected_at;

CREATE TABLE weekly_issue (
  week TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  stage TEXT NOT NULL CHECK(stage IN ('fetch','error','draft','confirm','sending','done','cancelled')),
  body TEXT NOT NULL DEFAULT '',
  until_at INTEGER NOT NULL DEFAULT 0,
  touched INTEGER NOT NULL,
  approver TEXT
);

CREATE TABLE weekly_queue (
  week TEXT NOT NULL REFERENCES weekly_issue(week) ON DELETE CASCADE,
  token TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  user_id TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('customer','owner')),
  state TEXT NOT NULL CHECK(state IN ('held','pending','sending','sent','blocked','failed','unknown','skipped')),
  due INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)),
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(week,token,kind,chat_id)
);
CREATE UNIQUE INDEX weekly_one_chat ON weekly_queue(week,chat_id) WHERE kind='customer';
CREATE UNIQUE INDEX weekly_one_member ON weekly_queue(week,user_id) WHERE kind='customer';
CREATE INDEX weekly_due ON weekly_queue(state,due);
CREATE INDEX weekly_stop ON weekly_queue(chat_id,state);

-- Never revive an old audience snapshot after /stop, block, suspension or rebinding.
CREATE TRIGGER weekly_disable AFTER UPDATE OF enabled,user_id ON telegram_alert_settings
WHEN NEW.enabled=0 OR NEW.user_id IS NOT OLD.user_id BEGIN
  UPDATE weekly_consent SET enabled=0 WHERE chat_id=OLD.chat_id;
  UPDATE weekly_queue SET revoked=1,state=CASE WHEN state='sending' THEN state ELSE 'skipped' END
    WHERE kind='customer' AND chat_id=OLD.chat_id AND state IN ('pending','held','sending');
END;
CREATE TRIGGER weekly_opt_out AFTER UPDATE OF enabled ON weekly_consent WHEN NEW.enabled=0 BEGIN
  UPDATE weekly_queue SET revoked=1,state=CASE WHEN state='sending' THEN state ELSE 'skipped' END
    WHERE kind='customer' AND chat_id=NEW.chat_id AND state IN ('pending','held','sending');
END;

-- Freeze the list in the same statement that enters second confirmation.
CREATE TRIGGER weekly_freeze AFTER UPDATE OF stage ON weekly_issue WHEN NEW.stage='confirm' BEGIN
  INSERT INTO weekly_queue(week,token,chat_id,user_id,kind,state)
    SELECT NEW.week,NEW.token,chat_id,user_id,'customer','held' FROM weekly_audience;
END;
CREATE TRIGGER weekly_release AFTER UPDATE OF stage ON weekly_issue WHEN NEW.stage='sending' BEGIN
  UPDATE weekly_queue SET state='pending' WHERE week=NEW.week AND kind='customer' AND state='held';
END;
CREATE TRIGGER weekly_discard AFTER UPDATE OF stage ON weekly_issue
WHEN NEW.stage IN ('fetch','cancelled') BEGIN
  DELETE FROM weekly_queue WHERE week=NEW.week AND kind='customer' AND state IN ('held','skipped');
END;

CREATE TABLE weekly_dispatch (
  id INTEGER PRIMARY KEY CHECK(id=1),
  retry_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  holder TEXT
);
INSERT INTO weekly_dispatch(id) VALUES (1);
