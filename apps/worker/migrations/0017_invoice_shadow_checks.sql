ALTER TABLE salesmen ADD COLUMN telegram_user_id TEXT CHECK(
  telegram_user_id IS NULL OR (length(telegram_user_id)<=16
    AND telegram_user_id GLOB '[1-9]*' AND telegram_user_id NOT GLOB '*[^0-9]*'));
CREATE UNIQUE INDEX salesmen_telegram_user ON salesmen(telegram_user_id) WHERE telegram_user_id IS NOT NULL;

CREATE TABLE invoice_checks (
  id TEXT PRIMARY KEY,
  update_id INTEGER NOT NULL UNIQUE,
  salesman_id TEXT NOT NULL REFERENCES salesmen(id),
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  file_id TEXT NOT NULL,
  file_size INTEGER,
  received_at INTEGER NOT NULL,
  check_status TEXT CHECK(check_status IN ('PASS','DUPLICATE','MANUAL_REVIEW','REJECTED')),
  reference_key TEXT,
  result_json TEXT,
  checked_at INTEGER,
  CHECK((check_status IS NULL)=(result_json IS NULL) AND (check_status IS NULL)=(checked_at IS NULL))
);
CREATE INDEX invoice_checks_pending ON invoice_checks(received_at,id) WHERE check_status IS NULL;
CREATE INDEX invoice_checks_reference ON invoice_checks(reference_key);
