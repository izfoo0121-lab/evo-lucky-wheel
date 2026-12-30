import { normalizeSalesCode } from './salesman.service.ts';
import { AppError } from '../db/helpers.ts';
import {
  hmacSha256Hex,
  normalizeE164,
  nowSeconds,
  randomCode,
  randomId,
  randomNumericOtp,
  sha256Hex,
  signJwt,
  timingSafeEqualStr,
} from '../lib/crypto.ts';
import { consumeRateLimit } from '../lib/rate-limit.ts';
import { checkOwnerOtp, ownerOtp, stagingLimit, testPhoneAllowed, verifyOwnerAttempt } from '../lib/staging-otp.ts';
import { createSmsProvider } from '../lib/sms.ts';
import {
  verifyTelegramLoginWidget,
  verifyTelegramMiniAppInitData,
  type TelegramLoginWidgetPayload,
  type VerifiedTelegramUser,
} from '../lib/telegram.ts';
import { verifyTurnstileToken } from '../lib/turnstile.ts';
import type { Env, UserRow } from '../types.ts';
import { claimGuestSpinIfPresent, previousGuestReward, type ClaimedRewardSummary } from './wheel.service.ts';

async function resolveReferrerId(
  db: D1Database,
  refCode: string | undefined,
  selfUserId?: string
): Promise<string | null> {
  if (!refCode) return null;
  const clean = refCode.trim().toUpperCase();
  if (!clean) return null;
  const row = await db
    .prepare('SELECT id FROM users WHERE referral_code = ? AND status = ?')
    .bind(clean, 'ACTIVE')
    .first<{ id: string }>();
  if (!row) return null;
  if (selfUserId && row.id === selfUserId) return null;
  return row.id;
}

async function generateUniqueReferralCode(db: D1Database): Promise<string> {
  for (let i = 0; i < 6; i++) {
    const code = randomCode(7);
    const exists = await db
      .prepare('SELECT id FROM users WHERE referral_code = ?')
      .bind(code)
      .first();
    if (!exists) return code;
  }
  return randomCode(10);
}

export async function sanitizeUser(user: UserRow) {
  return {
    id: user.id,
    phoneE164: user.phone_e164,
    telegramId: user.telegram_id,
    telegramUsername: user.telegram_username,
    displayName: user.display_name,
    referralCode: user.referral_code,
    referredByUserId: user.referred_by_user_id,
    pendingGuestReward: Boolean(user.pending_guest_id),
    introAvailable: Boolean(user.intro_available),
    purchaseTickets: user.purchase_tickets,
    legacyTickets: user.spin_tickets - user.intro_available - user.purchase_tickets,
    spinTickets: user.spin_tickets - (user.pending_guest_id ? 1 : 0),
    tgChannelVerified: user.tg_channel_verified === 1,
    createdAt: user.created_at,
  };
}

export async function sendOtpChallenge(
  env: Env,
  input: { phone: string; turnstileToken?: string; ip: string | null; salesCode?: string }
) {
  const phoneE164 = normalizeE164(input.phone);
  if (!phoneE164) {
    throw new AppError(400, 'INVALID_PHONE', 'Phone number must be valid E.164 format (e.g. +14155550100)');
  }

  const internal = checkOwnerOtp(env);
  let salesmanId: string | null = null;
  if (input.salesCode !== undefined) {
    const salesCode = normalizeSalesCode(input.salesCode);
    const salesman = await env.DB.prepare('SELECT id, is_active FROM salesmen WHERE code = ?').bind(salesCode).first<{ id: string; is_active: number }>();
    if (!salesman) throw new AppError(400, 'SALESMAN_LINK_INVALID', 'This salesman link is invalid or inactive');
    salesmanId = salesman.is_active ? salesman.id : null;
  }

  const ts = await verifyTurnstileToken(input.turnstileToken, input.ip, env);
  if (!ts.success) {
    throw new AppError(403, 'TURNSTILE_FAILED', 'Human verification failed');
  }

  // Anti-bombing rate limits: 1 per 60s/phone, 5 per hour/phone, 20 per hour/IP
  const limit = internal ? stagingLimit : consumeRateLimit;
  if (internal && !(await stagingLimit(env.DB, 'otp:ip:' + (input.ip || 'unknown'), 20, 3600)).allowed) {
    throw new AppError(429, 'OTP_IP_LIMIT', 'Too many OTP requests from this network');
  }
  const bucket = internal ? await hmacSha256Hex(env.STAGING_OTP_SECRET!, 'limit:' + phoneE164) : phoneE164;
  const phoneCooldown = await limit(env.DB, `otp:cd:${bucket}`, 1, 60);
  if (!phoneCooldown.allowed) {
    throw new AppError(
      429,
      'OTP_COOLDOWN',
      `Please wait ${phoneCooldown.retryAfterSeconds}s before requesting another code`
    );
  }
  const phoneHourly = await limit(env.DB, `otp:hr:${bucket}`, 5, 3600);
  if (!phoneHourly.allowed) {
    throw new AppError(429, 'OTP_PHONE_LIMIT', 'Hourly OTP limit reached for this phone');
  }
  if (!internal && input.ip) {
    const ipHourly = await consumeRateLimit(env.DB, `otp:ip:${input.ip}`, 20, 3600);
    if (!ipHourly.allowed) {
      throw new AppError(429, 'OTP_IP_LIMIT', 'Too many OTP requests from this network');
    }
  }

  const provider = internal ? null : createSmsProvider(env);
  const challengeId = randomId('otp');
  const now = nowSeconds();
  const expiresAt = now + 300; // 5 minutes

  let rawCode: string | null = null;
  let otpHash: string | null = null;
  if (provider && !provider.delegatesVerification) {
    rawCode =
      provider.name === 'mock' && env.MOCK_OTP_CODE
        ? env.MOCK_OTP_CODE
        : randomNumericOtp(6);
    otpHash = await sha256Hex(`${challengeId}:${rawCode}`);
  }

  // Both paths return the same opaque receipt. Only approved phones persist a challenge.
  const issue = !internal || testPhoneAllowed(env, phoneE164);
  const insert = env.DB.prepare(
    `INSERT INTO otp_challenges (id, phone_e164, provider, otp_hash, attempts, max_attempts, status, ip_address, expires_at, created_at, salesman_id)
     SELECT ?, ?, ?, ?, 0, 5, 'PENDING', ?, ?, ?, ? WHERE ? = 1`
  ).bind(challengeId, phoneE164, provider?.name ?? ownerOtp, otpHash, input.ip, expiresAt, now, salesmanId, Number(issue));
  if (internal) {
    await env.DB.batch([
      env.DB.prepare(`UPDATE otp_challenges SET status = 'EXPIRED'
        WHERE phone_e164 = ? AND provider = ? AND status = 'PENDING' AND ? = 1`)
        .bind(phoneE164, ownerOtp, Number(issue)),
      insert,
    ]);
  } else {
    await insert.run();
  }

  const sendResult = await provider?.sendOtp(phoneE164, rawCode, challengeId);

  return {
    challengeId,
    phoneE164,
    salesInactive: input.salesCode !== undefined && !salesmanId,
    provider: sendResult?.provider ?? ownerOtp,
    expiresInSeconds: 300,
    debugCode: sendResult?.debugCode,
  };
}

export async function verifyOtpAndLogin(
  env: Env,
  input: {
    challengeId: string;
    phone: string;
    code: string;
    refCode?: string;
    source?: string;
    guestClaimToken?: string;
  }
) {
  const phoneE164 = normalizeE164(input.phone);
  if (!phoneE164) {
    throw new AppError(400, 'INVALID_PHONE', 'Invalid phone number');
  }
  const internal = checkOwnerOtp(env);
  const code = input.code.trim();
  if (!/^\d{4,8}$/.test(code)) {
    throw new AppError(400, 'INVALID_OTP_FORMAT', 'OTP code must be 4-8 digits');
  }

  const challengeId = input.challengeId;
  if (internal) {
    await verifyOwnerAttempt(env, phoneE164, challengeId, code);
  } else {
    const now = nowSeconds();
    const challenge = await env.DB.prepare(
      `SELECT id, phone_e164, provider, otp_hash, attempts, max_attempts, status, expires_at
       FROM otp_challenges WHERE id = ?`
    )
      .bind(challengeId)
      .first<{
        id: string;
        phone_e164: string;
        provider: string;
        otp_hash: string | null;
        attempts: number;
        max_attempts: number;
        status: string;
        expires_at: number;
      }>();

    if (!challenge || challenge.phone_e164 !== phoneE164 || challenge.provider === ownerOtp) {
      throw new AppError(400, 'OTP_NOT_FOUND', 'OTP challenge not found');
    }
    if (challenge.status !== 'PENDING') {
      throw new AppError(400, 'OTP_ALREADY_USED', 'OTP challenge is no longer valid');
    }
    if (challenge.expires_at <= now) {
      await env.DB.prepare("UPDATE otp_challenges SET status = 'EXPIRED' WHERE id = ? AND status = 'PENDING'")
        .bind(challenge.id)
        .run();
      throw new AppError(400, 'OTP_EXPIRED', 'OTP code has expired');
    }
    if (challenge.attempts >= challenge.max_attempts) {
      throw new AppError(429, 'OTP_LOCKED', 'Too many wrong attempts; request a new code');
    }

    // Reserve before any external verification. The counter is authoritative even
    // while status remains PENDING: exhausted challenges cannot admit more calls.
    // Do not mark LOCKED on failure: another admitted request may still succeed.
    const admitted = await env.DB.prepare(
      `UPDATE otp_challenges SET attempts = attempts + 1
       WHERE id = ? AND phone_e164 = ? AND status = 'PENDING'
         AND expires_at > ? AND attempts < max_attempts`
    ).bind(challenge.id, phoneE164, nowSeconds()).run();
    if (!admitted.meta.changes) {
      throw new AppError(429, 'OTP_LOCKED', 'OTP challenge expired, consumed or attempt limit reached');
    }

    let verified = false;
    const provider = createSmsProvider(env);
    if (challenge.provider === 'twilio_verify' && provider?.verifyOtp) {
      verified = await provider.verifyOtp(phoneE164, code);
    } else if (challenge.otp_hash) {
      const candidateHash = await sha256Hex(`${challenge.id}:${code}`);
      verified = timingSafeEqualStr(candidateHash, challenge.otp_hash);
    }

    if (!verified) {
      throw new AppError(401, 'OTP_INVALID', 'Incorrect verification code');
    }
  }

  // The fresh ID gates attribution: a conflicting existing phone can never gain
  // acquisition credit. D1 executes the batch as one serialized transaction.
  const userId = randomId('usr');
  const referralCode = await generateUniqueReferralCode(env.DB);
  const referrerId = await resolveReferrerId(env.DB, input.refCode, userId);
  const verifiedAt = nowSeconds();
  const claimToken = typeof input.guestClaimToken === 'string' ? input.guestClaimToken.trim() : '';
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, phone_e164, display_name, referral_code, referred_by_user_id, attribution_source, spin_tickets, intro_available, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, 1, 1, ?, ?
       WHERE EXISTS (SELECT 1 FROM otp_challenges WHERE id = ? AND status = 'PENDING' AND expires_at > ?)
       ON CONFLICT(phone_e164) DO NOTHING`
    ).bind(userId, phoneE164, `User ${phoneE164.slice(-4)}`, referralCode, referrerId, input.source || 'h5_sms', verifiedAt, verifiedAt, challengeId, verifiedAt),
    env.DB.prepare(
      `INSERT INTO wallet_accounts (user_id, currency, pending_cents, available_cents, withdrawn_cents, updated_at)
       SELECT id, 'USD', 0, 0, 0, ? FROM users WHERE id = ?`
    ).bind(verifiedAt, userId),
    env.DB.prepare(
      `INSERT INTO salesman_acquisitions (user_id, phone_e164, salesman_id, verified_at, challenge_id)
       SELECT u.id, u.phone_e164, s.id, ?, c.id FROM users u
       JOIN otp_challenges c ON c.id = ? AND c.phone_e164 = u.phone_e164
       LEFT JOIN guest_spin_claims g ON g.claim_token = ? AND g.status = 'PENDING_AUTH'
         AND g.expires_at > ? AND NOT EXISTS (SELECT 1 FROM users WHERE pending_guest_id = g.id)
       JOIN salesmen s ON s.id = COALESCE(g.salesman_id, c.salesman_id) AND s.is_active = 1
       WHERE u.id = ? AND c.status = 'PENDING' AND c.expires_at > ?`
    ).bind(verifiedAt, challengeId, claimToken, verifiedAt, userId, verifiedAt),
    // A consumed challenge can never reserve a second guest reward.
    env.DB.prepare(`UPDATE users SET pending_guest_id = (
        SELECT g.id FROM guest_spin_claims g
        WHERE g.claim_token = ? AND g.status = 'PENDING_AUTH' AND g.expires_at > ?
          AND NOT EXISTS (SELECT 1 FROM users owner WHERE owner.pending_guest_id = g.id)
      ) WHERE phone_e164 = ? AND status = 'ACTIVE' AND intro_available = 1
        AND pending_guest_id IS NULL AND EXISTS (
          SELECT 1 FROM otp_challenges WHERE id = ? AND status = 'PENDING' AND expires_at > ?
        )`).bind(claimToken, verifiedAt, phoneE164, challengeId, verifiedAt),
    env.DB.prepare(
      `UPDATE otp_challenges SET status = 'VERIFIED', verified_at = ?
       WHERE id = ? AND status = 'PENDING' AND expires_at > ?`
    ).bind(verifiedAt, challengeId, verifiedAt),
  ]);
  if (!results[4]?.meta.changes) {
    if (internal) throw new AppError(401, 'OTP_INVALID', 'Verification unsuccessful');
    throw new AppError(409, 'OTP_CONCURRENT_USE', 'OTP already consumed or expired');
  }
  // Disabling a salesman after send still permits login but awards no credit.
  const user = await env.DB.prepare('SELECT * FROM users WHERE phone_e164 = ?')
    .bind(phoneE164).first<UserRow>();

  if (!user || user.status !== 'ACTIVE') {
    throw new AppError(403, 'USER_SUSPENDED', 'Account is suspended');
  }

  let claimedReward: ClaimedRewardSummary | null = null;
  let refreshed = user;
  if (claimToken) {
    try {
      claimedReward = await claimGuestSpinIfPresent(env.DB, user.id, claimToken, true);
      refreshed = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first<UserRow>() ?? user;
    } catch (error) {
      if (!user.pending_guest_id) throw error;
      // Registration committed. The authenticated recovery route can replay delivery.
      console.warn('Guest reward delivery pending');
    }
  }
  // A fresh browser may have lost the claim token along with the OTP response.
  // A history lookup must never block a verified login or perform another grant.
  let previous: ClaimedRewardSummary | null = null;
  if (!claimToken && !results[0]!.meta.changes && !user.pending_guest_id) {
    try {
      previous = await previousGuestReward(env.DB, user.id);
    } catch {
      console.warn('Guest reward history unavailable');
    }
  }
  const token = await signJwt({ sub: user.id, role: 'user' }, env.JWT_SECRET);

  return {
    token,
    isNewMember: results[0]!.meta.changes === 1,
    user: await sanitizeUser(refreshed ?? user),
    claimedReward,
    previousGuestReward: previous,
  };
}

async function loginBoundTelegram(env: Env, tgUser: VerifiedTelegramUser, preferPurchase = false) {
  const user = await env.DB.prepare('SELECT * FROM users WHERE telegram_id = ?')
    .bind(tgUser.id).first<UserRow>();
  // Preserve legacy Telegram-only accounts for manual reconciliation.
  if (!user) throw new AppError(409, 'TG_PHONE_REQUIRED', 'Verify your phone before linking Telegram');
  if (!user.phone_e164) throw new AppError(409, 'TG_LEGACY_ACCOUNT', 'Please contact support to link this account');
  if (!user || user.status !== 'ACTIVE') {
    throw new AppError(403, 'USER_SUSPENDED', 'Account is suspended');
  }

  // Only the verified Mini App entry can request this session-specific pool order.
  const token = await signJwt({
    sub: user.id, role: 'user', purchaseTelegramId: preferPurchase ? tgUser.id : undefined,
  }, env.JWT_SECRET);
  return { token, user: await sanitizeUser(user), preferPurchase: preferPurchase || undefined };
}

export async function loginWithTelegramMiniApp(
  env: Env,
  input: {
    initData?: string;
    preferPurchase?: boolean;
    mockUserId?: string;
    mockUsername?: string;
    refCode?: string;
    guestClaimToken?: string;
  }
) {
  let tgUser: VerifiedTelegramUser | null = null;

  if (input.initData) {
    if (!env.TG_BOT_TOKEN) {
      throw new AppError(500, 'TG_CONFIG_MISSING', 'Telegram Bot token not configured');
    }
    tgUser = await verifyTelegramMiniAppInitData(input.initData, env.TG_BOT_TOKEN);
  } else if (
    env.TG_API_MODE === 'mock' &&
    env.APP_ENV === 'local' &&
    input.mockUserId
  ) {
    tgUser = {
      id: String(input.mockUserId),
      username: input.mockUsername || 'local_tg_tester',
      firstName: 'Local TG User',
    };
  }

  if (!tgUser) {
    throw new AppError(401, 'INVALID_TG_INIT_DATA', 'Telegram initData signature verification failed');
  }

  return loginBoundTelegram(env, tgUser, Boolean(input.initData) && input.preferPurchase === true);
}

export async function loginWithTelegramWidget(
  env: Env,
  input: {
    widgetPayload: TelegramLoginWidgetPayload;
    refCode?: string;
    guestClaimToken?: string;
  }
) {
  if (!env.TG_BOT_TOKEN) {
    throw new AppError(500, 'TG_CONFIG_MISSING', 'Telegram Bot token not configured');
  }
  const tgUser = await verifyTelegramLoginWidget(input.widgetPayload, env.TG_BOT_TOKEN);
  if (!tgUser) {
    throw new AppError(401, 'INVALID_TG_WIDGET', 'Telegram Login signature verification failed');
  }
  return loginBoundTelegram(env, tgUser);
}

export async function bindTelegramToUser(
  env: Env,
  userId: string,
  input: {
    initData?: string;
    widgetPayload?: TelegramLoginWidgetPayload;
    mockUserId?: string;
    mockUsername?: string;
  }
) {
  let tgUser: VerifiedTelegramUser | null = null;
  if (input.initData) {
    if (!env.TG_BOT_TOKEN) throw new AppError(500, 'TG_CONFIG_MISSING', 'TG_BOT_TOKEN missing');
    tgUser = await verifyTelegramMiniAppInitData(input.initData, env.TG_BOT_TOKEN);
  } else if (input.widgetPayload) {
    if (!env.TG_BOT_TOKEN) throw new AppError(500, 'TG_CONFIG_MISSING', 'TG_BOT_TOKEN missing');
    tgUser = await verifyTelegramLoginWidget(input.widgetPayload, env.TG_BOT_TOKEN);
  } else if (
    env.TG_API_MODE === 'mock' &&
    env.APP_ENV === 'local' &&
    input.mockUserId
  ) {
    tgUser = {
      id: String(input.mockUserId),
      username: input.mockUsername || 'local_tg_bound',
      firstName: 'Mock Bound TG',
    };
  }

  if (!tgUser) {
    throw new AppError(401, 'INVALID_TG_PROOF', 'Invalid Telegram verification payload');
  }

  // Both sides of this binding are immutable, including concurrent requests.
  const result = await env.DB.prepare(`UPDATE OR IGNORE users
    SET telegram_id = ?, telegram_username = ?, updated_at = ?
    WHERE id = ? AND status = 'ACTIVE' AND phone_e164 IS NOT NULL
      AND (telegram_id IS NULL OR telegram_id = ?)`)
    .bind(tgUser.id, tgUser.username ?? null, nowSeconds(), userId, tgUser.id).run();
  if (!result.meta.changes) {
    throw new AppError(409, 'TG_ALREADY_BOUND', 'Binding conflict or phone verification required');
  }

  const updated = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<UserRow>();
  if (!updated) throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
  return sanitizeUser(updated);
}

export type { ClaimedRewardSummary };
