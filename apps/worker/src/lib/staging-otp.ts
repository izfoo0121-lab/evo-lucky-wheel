import type { Env } from '../types.ts';
import { AppError } from '../db/helpers.ts';
import { hmacSha256Hex, normalizeE164, nowSeconds, timingSafeEqualStr } from './crypto.ts';

export const ownerOtp = 'staging_owner';

function unavailable(): never {
  throw new AppError(503, 'OTP_CONFIG_MISSING', 'Phone verification unavailable');
}

// Never fall back to local mock or an external provider for an owner-issued challenge.
export function checkOwnerOtp(env: Env, phone?: string): boolean {
  if (env.SMS_PROVIDER !== ownerOtp) {
    if (env.APP_ENV === 'staging') unavailable();
    return false;
  }
  if (env.APP_ENV !== 'staging' || env.ALLOW_MOCK_OTP !== 'false' || env.MOCK_OTP_CODE ||
      env.TURNSTILE_MODE !== 'real' || !env.TURNSTILE_SECRET_KEY?.trim() || !env.TURNSTILE_SITE_KEY?.trim() ||
      !env.ADMIN_API_KEY?.trim() || !env.JWT_SECRET?.trim() || !env.STAGING_OTP_SECRET ||
      env.STAGING_OTP_SECRET.trim().length < 32 ||
      [env.ADMIN_API_KEY, env.JWT_SECRET].includes(env.STAGING_OTP_SECRET)) unavailable();
  const numbers = allowedPhones(env);
  if (phone !== undefined && !numbers.includes(phone)) {
    throw new AppError(403, 'STAGING_PHONE_DENIED', 'Test number unavailable');
  }
  return true;
}

function allowedPhones(env: Env): string[] {
  let numbers: unknown;
  try { numbers = JSON.parse(env.STAGING_OTP_PHONES || ''); } catch { unavailable(); }
  if (!Array.isArray(numbers) || !numbers.length ||
      !numbers.every(n => typeof n === 'string' && /^\+[1-9]\d{7,14}$/.test(n))) unavailable();
  return numbers;
}

// A fresh random challenge ID determines each code. No SMS, plaintext storage or logging.
export async function ownerCode(env: Env, phone: string, id: string) {
  if (!checkOwnerOtp(env, phone)) unavailable();
  return deriveCode(env, phone, id);
}

async function deriveCode(env: Env, phone: string, id: string) {
  const mac = await hmacSha256Hex(env.STAGING_OTP_SECRET!, `staging-otp:v1:${phone}:${id}`);
  return String(parseInt(mac.slice(0, 12), 16) % 1_000_000).padStart(6, '0');
}

export async function latestOwnerCode(env: Env, input: unknown) {
  const phone = typeof input === 'string' ? normalizeE164(input) : null;
  if (!phone) throw new AppError(400, 'INVALID_PHONE', 'Invalid test phone');
  if (!checkOwnerOtp(env, phone)) unavailable();
  const row = await env.DB.prepare(`SELECT id, status, expires_at, attempts, max_attempts
    FROM otp_challenges WHERE phone_e164 = ? AND provider = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).bind(phone, ownerOtp)
    .first<{ id: string; status: string; expires_at: number; attempts: number; max_attempts: number }>();
  if (!row || row.status !== 'PENDING' || row.expires_at <= nowSeconds() || row.attempts >= row.max_attempts) {
    throw new AppError(404, 'NO_TEST_OTP', 'No available test challenge');
  }
  return { code: await ownerCode(env, phone, row.id), reference: row.id.slice(-8), expiresAt: row.expires_at };
}

// One conditional write per bucket, including concurrent requests from different isolates.
export async function stagingLimit(db: D1Database, key: string, max: number, seconds: number) {
  const now = nowSeconds();
  const result = await db.prepare(`INSERT INTO rate_limits(bucket_key, count, window_start, expires_at)
    VALUES (?, 1, ?, ?)
    ON CONFLICT(bucket_key) DO UPDATE SET
      count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
      window_start = CASE WHEN expires_at <= ? THEN excluded.window_start ELSE window_start END,
      expires_at = CASE WHEN expires_at <= ? THEN excluded.expires_at ELSE expires_at END
    WHERE expires_at <= ? OR count < ?`)
    .bind(key, now, now + seconds, now, now, now, now, max).run();
  return { allowed: !!result.meta.changes, retryAfterSeconds: seconds };
}

export function testPhoneAllowed(env: Env, phone: string) {
  return allowedPhones(env).includes(phone);
}

export async function verifyOwnerAttempt(env: Env, phone: string, id: string, code: string) {
  const allowed = testPhoneAllowed(env, phone);
  const attempt = await env.DB.prepare(`UPDATE otp_challenges SET attempts = attempts + 1
    WHERE id = ? AND phone_e164 = ? AND provider = ? AND status = 'PENDING'
      AND expires_at > ? AND attempts < max_attempts AND ? = 1`)
    .bind(id, phone, ownerOtp, nowSeconds(), Number(allowed)).run();
  // Do the same MAC work for missing, disallowed and exhausted challenges.
  const matches = timingSafeEqualStr(await deriveCode(env, phone, id), code);
  if (!allowed || !attempt.meta.changes || !matches) {
    throw new AppError(401, 'OTP_INVALID', 'Verification unsuccessful');
  }
}
