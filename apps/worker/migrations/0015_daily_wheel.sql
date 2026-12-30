CREATE TABLE daily_wheel_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  daily_limit INTEGER NOT NULL DEFAULT 1 CHECK (typeof(daily_limit) = 'integer' AND daily_limit BETWEEN 0 AND 100),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

INSERT INTO daily_wheel_config (id) VALUES (1);

CREATE TABLE daily_wheel_prizes (
  prize_id TEXT PRIMARY KEY NOT NULL,
  weight INTEGER NOT NULL CHECK (typeof(weight) = 'integer' AND weight >= 0),
  stock_total INTEGER CHECK (stock_total IS NULL OR (typeof(stock_total) = 'integer' AND stock_total >= 0)),
  stock_used INTEGER NOT NULL DEFAULT 0 CHECK (typeof(stock_used) = 'integer' AND stock_used >= 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  CHECK (stock_used <= stock_total)
);

INSERT INTO daily_wheel_prizes (prize_id, weight, stock_total, sort_order) VALUES
  ('Prize_1', 70, 1000, 1),
  ('Prize_2', 25,  100, 2),
  ('Prize_3',  5,   10, 3);

CREATE TABLE spin_logs (
  telegram_user_id TEXT NOT NULL,
  spin_date TEXT NOT NULL,
  spin_count INTEGER NOT NULL CHECK (typeof(spin_count) = 'integer' AND spin_count >= 1),
  last_spin_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(telegram_user_id, spin_date)
);

CREATE TABLE spin_results (
  spin_id TEXT PRIMARY KEY NOT NULL,
  telegram_user_id TEXT NOT NULL,
  spin_date TEXT NOT NULL,
  spin_no INTEGER NOT NULL CHECK (typeof(spin_no) = 'integer' AND spin_no >= 1),
  prize_id TEXT NOT NULL REFERENCES daily_wheel_prizes(prize_id),
  request_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(telegram_user_id, spin_date, spin_no),
  UNIQUE(telegram_user_id, request_id)
);
