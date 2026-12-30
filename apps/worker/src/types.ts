export interface Env {
  DB: D1Database;
  APP_ENV: string;
  JWT_SECRET: string;
  ADMIN_API_KEY?: string;
  SMS_PROVIDER: string;
  STAGING_OTP_PHONES?: string;
  STAGING_OTP_SECRET?: string;
  ALLOW_MOCK_OTP?: string;
  MOCK_OTP_CODE?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_VERIFY_SERVICE_SID?: string;
  SMS_WEBHOOK_URL?: string;
  SMS_WEBHOOK_SECRET?: string;
  WHATSAPP_CLOUD_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_OTP_TEMPLATE_NAME?: string;
  TURNSTILE_MODE?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  TG_WEEKLY_OWNER_IDS?: string;
  TG_API_MODE?: string;
  TG_BOT_TOKEN?: string;
  TG_BOT_USERNAME?: string;
  TG_WEBHOOK_SECRET?: string;
  TG_OWNER_IDS?: string;
  INVOICE_CHECK_MODE?: string;
  INVOICE_CHECKER_KEY?: string;
  TG_CHANNEL_ID?: string;
  TG_CHANNEL_URL?: string;
  TG_SUPPORT_URL?: string;
  WEBAPP_PUBLIC_URL?: string;
  CORS_ORIGIN?: string;
  COMMISSION_SETTLE_DELAY_HOURS?: string;
}

export interface UserRow {
  id: string;
  phone_e164: string | null;
  telegram_id: string | null;
  telegram_username: string | null;
  display_name: string;
  referral_code: string;
  referred_by_user_id: string | null;
  attribution_source: string | null;
  intro_available: number;
  purchase_tickets: number;
  spin_tickets: number;
  pending_guest_id?: string | null;
  tg_channel_verified: number;
  status: 'ACTIVE' | 'SUSPENDED';
  created_at: number;
  updated_at: number;
}

export interface WalletRow {
  user_id: string;
  currency: string;
  pending_cents: number;
  available_cents: number;
  withdrawn_cents: number;
  updated_at: number;
}

export interface WheelPrizeRow {
  delay_days: number;
  pool: 'LEGACY' | 'WELCOME' | 'PURCHASE';
  id: string;
  code: string;
  title: string;
  description: string;
  prize_type: 'COUPON_PERCENT' | 'COUPON_FIXED' | 'TICKET_BONUS' | 'NONE';
  discount_bps: number;
  discount_cents: number;
  min_spend_cents: number;
  ticket_bonus: number;
  weight: number;
  stock_total: number | null;
  stock_used: number;
  stock_reserved: number;
  valid_days: number;
  is_active: number;
  sort_order: number;
}

export interface CommissionRuleRow {
  id: string;
  name: string;
  level: number;
  calc_mode: 'PERCENT_BPS' | 'FIXED_CENTS';
  rate_bps: number;
  fixed_cents: number;
  min_deal_cents: number;
  max_commission_cents: number | null;
  settle_delay_hours: number;
  is_active: number;
  created_at: number;
}

export interface CouponRow {
  id: string;
  code: string;
  user_id: string;
  prize_id: string;
  spin_id: string | null;
  title: string;
  discount_bps: number;
  discount_cents: number;
  min_spend_cents: number;
  status: 'ISSUED' | 'REDEEMED' | 'EXPIRED' | 'VOID';
  expires_at: number;
  redeemed_at: number | null;
  created_at: number;
}

export interface AgentRow {
  id: string;
  agent_code: string;
  name: string;
  store_name: string;
  pin_hash: string;
  is_active: number;
  created_at: number;
}

export interface JwtClaims {
  sub: string;
  role: 'user' | 'agent' | 'salesman' | 'telegram-owner' | 'telegram-salesman';
  staffTelegramId?: string;
  purchaseTelegramId?: string;
  salesmanVersion?: number;
  iat: number;
  exp: number;
  agentCode?: string;
}
