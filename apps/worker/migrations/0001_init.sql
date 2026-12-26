-- 0001_init.sql: Cloudflare D1 initial schema for TG + H5 Growth & Offline Redemption MVP
PRAGMA foreign_keys = ON;

-- 1. Users & Referral Attribution
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  phone_e164 TEXT UNIQUE,
  telegram_id TEXT UNIQUE,
  telegram_username TEXT,
  display_name TEXT NOT NULL DEFAULT 'Guest',
  referral_code TEXT NOT NULL UNIQUE,
  referred_by_user_id TEXT REFERENCES users(id),
  attribution_source TEXT,
  spin_tickets INTEGER NOT NULL DEFAULT 1 CHECK (spin_tickets >= 0),
  tg_channel_verified INTEGER NOT NULL DEFAULT 0 CHECK (tg_channel_verified IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by_user_id);

-- 2. Wallet Accounts (derived materialization synced atomically with ledger_entries)
CREATE TABLE IF NOT EXISTS wallet_accounts (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  currency TEXT NOT NULL DEFAULT 'USD',
  pending_cents INTEGER NOT NULL DEFAULT 0 CHECK (pending_cents >= 0),
  available_cents INTEGER NOT NULL DEFAULT 0 CHECK (available_cents >= 0),
  withdrawn_cents INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn_cents >= 0),
  updated_at INTEGER NOT NULL
);

-- 3. Immutable Ledger Entries
CREATE TABLE IF NOT EXISTS ledger_entries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  entry_type TEXT NOT NULL CHECK (
    entry_type IN (
      'COMMISSION_ACCRUED',
      'COMMISSION_SETTLED',
      'COMMISSION_REVERSED',
      'WITHDRAW_REQUESTED',
      'WITHDRAW_COMPLETED',
      'WITHDRAW_REJECTED',
      'BONUS_ACCRUED'
    )
  ),
  bucket TEXT NOT NULL CHECK (bucket IN ('PENDING', 'AVAILABLE', 'WITHDRAWN')),
  delta_cents INTEGER NOT NULL,
  balance_after_cents INTEGER NOT NULL CHECK (balance_after_cents >= 0),
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  meta_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ledger_user_created ON ledger_entries(user_id, created_at DESC);

-- 4. Commission Rules (Level 1 active; Level 2+ reserved for expansion)
CREATE TABLE IF NOT EXISTS commission_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  level INTEGER NOT NULL CHECK (level >= 1 AND level <= 3),
  calc_mode TEXT NOT NULL CHECK (calc_mode IN ('PERCENT_BPS', 'FIXED_CENTS')),
  rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (rate_bps >= 0 AND rate_bps <= 10000),
  fixed_cents INTEGER NOT NULL DEFAULT 0 CHECK (fixed_cents >= 0),
  min_deal_cents INTEGER NOT NULL DEFAULT 0 CHECK (min_deal_cents >= 0),
  max_commission_cents INTEGER,
  settle_delay_hours INTEGER NOT NULL DEFAULT 0 CHECK (settle_delay_hours >= 0),
  is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_commission_rules_active_level
  ON commission_rules(level)
  WHERE is_active = 1;

-- 5. OTP Challenges & Rate Limits
CREATE TABLE IF NOT EXISTS otp_challenges (
  id TEXT PRIMARY KEY,
  phone_e164 TEXT NOT NULL,
  provider TEXT NOT NULL,
  otp_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'VERIFIED', 'EXPIRED', 'LOCKED')),
  ip_address TEXT,
  expires_at INTEGER NOT NULL,
  verified_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_otp_phone_created ON otp_challenges(phone_e164, created_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- 6. Lucky Wheel Prizes (with atomic stock counters)
CREATE TABLE IF NOT EXISTS wheel_prizes (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  prize_type TEXT NOT NULL CHECK (prize_type IN ('COUPON_PERCENT', 'COUPON_FIXED', 'TICKET_BONUS', 'NONE')),
  discount_bps INTEGER NOT NULL DEFAULT 0 CHECK (discount_bps >= 0 AND discount_bps <= 10000),
  discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  min_spend_cents INTEGER NOT NULL DEFAULT 0 CHECK (min_spend_cents >= 0),
  ticket_bonus INTEGER NOT NULL DEFAULT 0 CHECK (ticket_bonus >= 0),
  weight INTEGER NOT NULL CHECK (weight >= 0),
  stock_total INTEGER,
  stock_used INTEGER NOT NULL DEFAULT 0 CHECK (stock_used >= 0),
  stock_reserved INTEGER NOT NULL DEFAULT 0 CHECK (stock_reserved >= 0),
  valid_days INTEGER NOT NULL DEFAULT 14,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0
);

-- 7. Guest Spin Claims ("Spin first, verify later")
CREATE TABLE IF NOT EXISTS guest_spin_claims (
  id TEXT PRIMARY KEY,
  claim_token TEXT NOT NULL UNIQUE,
  guest_fingerprint TEXT NOT NULL,
  prize_id TEXT NOT NULL REFERENCES wheel_prizes(id),
  referrer_code TEXT,
  utm_source TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING_AUTH' CHECK (status IN ('PENDING_AUTH', 'CLAIMED', 'EXPIRED')),
  claimed_user_id TEXT REFERENCES users(id),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_guest_claims_fp ON guest_spin_claims(guest_fingerprint, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_guest_claims_status_exp ON guest_spin_claims(status, expires_at);

-- 8. Wheel Spins & Issued Coupons
CREATE TABLE IF NOT EXISTS wheel_spins (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id),
  guest_claim_id TEXT UNIQUE REFERENCES guest_spin_claims(id),
  prize_id TEXT NOT NULL REFERENCES wheel_prizes(id),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wheel_spins_user ON wheel_spins(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS coupons (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id),
  prize_id TEXT NOT NULL REFERENCES wheel_prizes(id),
  spin_id TEXT UNIQUE REFERENCES wheel_spins(id),
  title TEXT NOT NULL,
  discount_bps INTEGER NOT NULL DEFAULT 0,
  discount_cents INTEGER NOT NULL DEFAULT 0,
  min_spend_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED', 'REDEEMED', 'EXPIRED', 'VOID')),
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_coupons_user ON coupons(user_id, created_at DESC);

-- 9. Offline Agents & Redemptions
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  agent_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  store_name TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS redemptions (
  id TEXT PRIMARY KEY,
  coupon_id TEXT NOT NULL UNIQUE REFERENCES coupons(id),
  coupon_code TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  customer_user_id TEXT NOT NULL REFERENCES users(id),
  deal_amount_cents INTEGER NOT NULL CHECK (deal_amount_cents > 0),
  discount_applied_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_applied_cents >= 0),
  net_amount_cents INTEGER NOT NULL CHECK (net_amount_cents >= 0),
  notes TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_redemptions_agent ON redemptions(agent_id, created_at DESC);

-- 10. Commissions (triggered exclusively by verified offline redemptions)
CREATE TABLE IF NOT EXISTS commissions (
  id TEXT PRIMARY KEY,
  redemption_id TEXT NOT NULL REFERENCES redemptions(id),
  beneficiary_user_id TEXT NOT NULL REFERENCES users(id),
  source_user_id TEXT NOT NULL REFERENCES users(id),
  level INTEGER NOT NULL CHECK (level >= 1),
  rule_id TEXT NOT NULL REFERENCES commission_rules(id),
  deal_amount_cents INTEGER NOT NULL CHECK (deal_amount_cents > 0),
  commission_cents INTEGER NOT NULL CHECK (commission_cents >= 0),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'AVAILABLE', 'CANCELLED')),
  mature_at INTEGER NOT NULL,
  settled_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(redemption_id, level)
);

CREATE INDEX IF NOT EXISTS idx_commissions_beneficiary ON commissions(beneficiary_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_commissions_mature ON commissions(status, mature_at);

-- 11. Tasks, Check-ins, Share Clicks, TG Bind Tokens, Withdrawals
CREATE TABLE IF NOT EXISTS checkins (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  checkin_date TEXT NOT NULL,
  streak INTEGER NOT NULL DEFAULT 1,
  reward_tickets INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, checkin_date)
);

CREATE TABLE IF NOT EXISTS share_clicks (
  id TEXT PRIMARY KEY,
  sharer_user_id TEXT NOT NULL REFERENCES users(id),
  visitor_hash TEXT NOT NULL,
  click_date TEXT NOT NULL,
  source TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(sharer_user_id, visitor_hash, click_date)
);

CREATE INDEX IF NOT EXISTS idx_share_clicks_sharer_date ON share_clicks(sharer_user_id, click_date);

CREATE TABLE IF NOT EXISTS task_completions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  task_code TEXT NOT NULL,
  period_key TEXT NOT NULL,
  reward_tickets INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, task_code, period_key)
);

CREATE TABLE IF NOT EXISTS tg_bind_tokens (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE IF NOT EXISTS withdrawals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  payout_channel TEXT NOT NULL,
  payout_account TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'PAID', 'REJECTED')),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_withdrawals_user ON withdrawals(user_id, created_at DESC);
