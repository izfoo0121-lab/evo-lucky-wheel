-- seed.sql: Initial wheel prizes, commission rules (L1 active, L2 reserved), and demo offline agent
-- Safe to run multiple times using INSERT OR IGNORE.

-- 1. Commission rules: Level 1 active (8% of deal amount), Level 2 reserved (inactive, 2%)
INSERT OR IGNORE INTO commission_rules (
  id, name, level, calc_mode, rate_bps, fixed_cents, min_deal_cents, max_commission_cents, settle_delay_hours, is_active, created_at
) VALUES
  ('rule_l1_default', 'Level 1 Offline Deal 8%', 1, 'PERCENT_BPS', 800, 0, 1000, 10000, 0, 1, 1733443200),
  ('rule_l2_reserved', 'Level 2 Reserved Expansion 2%', 2, 'PERCENT_BPS', 200, 0, 1000, 5000, 24, 0, 1733443200);

-- 2. Lucky Wheel prizes (weights sum to 100 for easy reasoning; stock_total NULL = unlimited)
INSERT OR IGNORE INTO wheel_prizes (
  id, code, title, description, prize_type, discount_bps, discount_cents, min_spend_cents, ticket_bonus, weight, stock_total, stock_used, stock_reserved, valid_days, is_active, sort_order
) VALUES
  ('prize_vip_20pct', 'VIP20', '20% OFF VIP Voucher', '20% off offline order ($30+ spend)', 'COUPON_PERCENT', 2000, 0, 3000, 0, 10, 50, 0, 0, 14, 1, 1),
  ('prize_cash_10', 'OFF10', '$10 Cash Discount', '$10 off offline order ($50+ spend)', 'COUPON_FIXED', 0, 1000, 5000, 0, 20, 200, 0, 0, 14, 1, 2),
  ('prize_cash_5', 'OFF5', '$5 Instant Discount', '$5 off any offline order ($20+ spend)', 'COUPON_FIXED', 0, 500, 2000, 0, 45, 500, 0, 0, 14, 1, 3),
  ('prize_bonus_spin', 'EXTRA1', '+1 Bonus Spin Ticket', 'Try your luck again!', 'TICKET_BONUS', 0, 0, 0, 1, 15, NULL, 0, 0, 7, 1, 4),
  ('prize_thanks', 'THANKS', 'Thank You Gift (5% OFF)', '5% starter discount on any order', 'COUPON_PERCENT', 500, 0, 0, 0, 10, NULL, 0, 0, 7, 1, 5);

-- 3. Demo Offline Agent (Agent Code: AGENT01, PIN: 888888)
-- pin_hash = SHA-256("AGENT01:888888")
INSERT OR IGNORE INTO agents (
  id, agent_code, name, store_name, pin_hash, is_active, created_at
) VALUES
  ('agent_demo_01', 'AGENT01', 'Alex Chen', 'Flagship Store #01', '20340dfbd8d2ccbbb4bfe4bbf4571808851cbbb08b75506376326f4b0a0fbd45', 1, 1733443200);

-- 4. Demo Referrer User (for quick local ?ref=DEMO888 attribution testing)
INSERT OR IGNORE INTO users (
  id, phone_e164, telegram_id, telegram_username, display_name, referral_code, referred_by_user_id, attribution_source, spin_tickets, tg_channel_verified, status, created_at, updated_at
) VALUES
  ('user_demo_ref', '+15550008888', '900000888', 'demo_ambassador', 'Demo Ambassador', 'DEMO888', NULL, 'seed', 3, 1, 'ACTIVE', 1733443200, 1733443200);

INSERT OR IGNORE INTO wallet_accounts (
  user_id, currency, pending_cents, available_cents, withdrawn_cents, updated_at
) VALUES
  ('user_demo_ref', 'USD', 0, 0, 0, 1733443200);
