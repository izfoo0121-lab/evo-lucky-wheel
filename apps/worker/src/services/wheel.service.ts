import { AppError } from '../db/helpers.ts';
import { nowSeconds, randomCode, randomId, secureRandomInt } from '../lib/crypto.ts';
import { consumeRateLimit } from '../lib/rate-limit.ts';
import type { CouponRow, Env, UserRow, WheelPrizeRow } from '../types.ts';

export interface ClaimedRewardSummary {
  spinId: string;
  prize: {
    id: string;
    code: string;
    title: string;
    prizeType: WheelPrizeRow['prize_type'];
    ticketBonus: number;
  };
  coupon: {
    id: string;
    code: string;
    title: string;
    expiresAt: number;
  } | null;
}

export async function listActivePrizes(db: D1Database): Promise<WheelPrizeRow[]> {
  const res = await db
    .prepare(
      `SELECT * FROM wheel_prizes
       WHERE is_active = 1
       ORDER BY sort_order ASC`
    )
    .all<WheelPrizeRow>();
  return res.results;
}

/**
 * Reclaims expired guest spin holds so abandoned unverified guest spins never leak stock.
 */
export async function reclaimExpiredGuestHolds(db: D1Database): Promise<number> {
  const now = nowSeconds();
  const expired = await db
    .prepare(
      `SELECT id, prize_id FROM guest_spin_claims
       WHERE status = 'PENDING_AUTH' AND expires_at <= ?
       LIMIT 50`
    )
    .bind(now)
    .all<{ id: string; prize_id: string }>();

  let reclaimed = 0;
  for (const row of expired.results) {
    const upd = await db
      .prepare(
        `UPDATE guest_spin_claims SET status = 'EXPIRED'
         WHERE id = ? AND status = 'PENDING_AUTH'`
      )
      .bind(row.id)
      .run();
    if (upd.meta.changes) {
      await db
        .prepare(
          `UPDATE wheel_prizes
           SET stock_reserved = MAX(0, stock_reserved - 1)
           WHERE id = ?`
        )
        .bind(row.prize_id)
        .run();
      reclaimed++;
    }
  }
  return reclaimed;
}

function pickWeightedPrize(prizes: WheelPrizeRow[]): WheelPrizeRow {
  const eligible = prizes.filter(
    (p) =>
      p.is_active === 1 &&
      p.weight > 0 &&
      (p.stock_total === null || p.stock_used + p.stock_reserved < p.stock_total)
  );
  if (eligible.length === 0) {
    throw new AppError(503, 'NO_PRIZES_AVAILABLE', 'No active prizes with remaining stock');
  }
  const totalWeight = eligible.reduce((sum, p) => sum + p.weight, 0);
  let roll = secureRandomInt(totalWeight);
  for (const prize of eligible) {
    if (roll < prize.weight) return prize;
    roll -= prize.weight;
  }
  return eligible[eligible.length - 1]!;
}

async function generateUniqueCouponCode(db: D1Database): Promise<string> {
  for (let i = 0; i < 6; i++) {
    const code = `TG-${randomCode(4)}-${randomCode(4)}`;
    const exists = await db.prepare('SELECT id FROM coupons WHERE code = ?').bind(code).first();
    if (!exists) return code;
  }
  return `TG-${randomCode(6)}-${randomCode(4)}`;
}

async function issueRewardForSpin(
  db: D1Database,
  userId: string,
  spinId: string,
  prize: WheelPrizeRow
): Promise<ClaimedRewardSummary> {
  const now = nowSeconds();
  let couponSummary: ClaimedRewardSummary['coupon'] = null;

  if (prize.prize_type === 'COUPON_PERCENT' || prize.prize_type === 'COUPON_FIXED') {
    const couponId = randomId('cpn');
    const code = await generateUniqueCouponCode(db);
    const expiresAt = now + prize.valid_days * 86400;

    await db
      .prepare(
        `INSERT INTO coupons (id, code, user_id, prize_id, spin_id, title, discount_bps, discount_cents, min_spend_cents, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ISSUED', ?, ?)`
      )
      .bind(
        couponId,
        code,
        userId,
        prize.id,
        spinId,
        prize.title,
        prize.discount_bps,
        prize.discount_cents,
        prize.min_spend_cents,
        expiresAt,
        now
      )
      .run();

    couponSummary = {
      id: couponId,
      code,
      title: prize.title,
      expiresAt,
    };
  } else if (prize.prize_type === 'TICKET_BONUS' && prize.ticket_bonus > 0) {
    await db
      .prepare('UPDATE users SET spin_tickets = spin_tickets + ?, updated_at = ? WHERE id = ?')
      .bind(prize.ticket_bonus, now, userId)
      .run();
  }

  return {
    spinId,
    prize: {
      id: prize.id,
      code: prize.code,
      title: prize.title,
      prizeType: prize.prize_type,
      ticketBonus: prize.ticket_bonus,
    },
    coupon: couponSummary,
  };
}

/**
 * Guest trial spin ("先试玩转盘，领奖再验证"):
 * Atomically reserves prize stock for 30 minutes until the guest completes OTP/TG verification.
 */
export async function guestTrialSpin(
  env: Env,
  input: {
    guestFingerprint: string;
    refCode?: string;
    utmSource?: string;
    ip: string | null;
  }
) {
  const fp = input.guestFingerprint.trim();
  if (!fp || fp.length < 8) {
    throw new AppError(400, 'INVALID_GUEST_FP', 'Missing guest session fingerprint');
  }

  if (input.ip) {
    const ipLimit = await consumeRateLimit(env.DB, `gspin:ip:${input.ip}`, 10, 3600);
    if (!ipLimit.allowed) {
      throw new AppError(429, 'GUEST_SPIN_RATE_LIMIT', 'Too many trial spins from this network');
    }
  }

  const existing = await env.DB.prepare(
    `SELECT g.*, p.code as prize_code, p.title as prize_title, p.prize_type, p.ticket_bonus
     FROM guest_spin_claims g
     JOIN wheel_prizes p ON p.id = g.prize_id
     WHERE g.guest_fingerprint = ? AND g.status IN ('PENDING_AUTH', 'CLAIMED')
     ORDER BY g.created_at DESC LIMIT 1`
  )
    .bind(fp)
    .first<{
      claim_token: string;
      status: string;
      expires_at: number;
      prize_id: string;
      prize_code: string;
      prize_title: string;
      prize_type: WheelPrizeRow['prize_type'];
      ticket_bonus: number;
    }>();

  const now = nowSeconds();
  if (existing && existing.status === 'CLAIMED') {
    throw new AppError(409, 'GUEST_ALREADY_CLAIMED', 'Trial spin already claimed; please sign in to spin more');
  }
  if (existing && existing.status === 'PENDING_AUTH' && existing.expires_at > now) {
    return {
      claimToken: existing.claim_token,
      expiresAt: existing.expires_at,
      alreadySpun: true,
      prize: {
        id: existing.prize_id,
        code: existing.prize_code,
        title: existing.prize_title,
        prizeType: existing.prize_type,
        ticketBonus: existing.ticket_bonus,
      },
    };
  }

  await reclaimExpiredGuestHolds(env.DB);
  const prizes = await listActivePrizes(env.DB);

  let lockedPrize: WheelPrizeRow | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const candidate = pickWeightedPrize(prizes);
    const lockRes = await env.DB.prepare(
      `UPDATE wheel_prizes
       SET stock_reserved = stock_reserved + 1
       WHERE id = ? AND is_active = 1
         AND (stock_total IS NULL OR stock_used + stock_reserved < stock_total)`
    )
      .bind(candidate.id)
      .run();
    if (lockRes.meta.changes) {
      lockedPrize = candidate;
      break;
    }
  }

  if (!lockedPrize) {
    throw new AppError(503, 'STOCK_CONTENTION', 'Please retry spin');
  }

  const claimId = randomId('gclm');
  const claimToken = randomId('claim');
  const expiresAt = now + 1800; // 30 mins to verify & claim

  await env.DB.prepare(
    `INSERT INTO guest_spin_claims (id, claim_token, guest_fingerprint, prize_id, referrer_code, utm_source, status, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING_AUTH', ?, ?)`
  )
    .bind(
      claimId,
      claimToken,
      fp,
      lockedPrize.id,
      input.refCode?.trim().toUpperCase() || null,
      input.utmSource || null,
      expiresAt,
      now
    )
    .run();

  return {
    claimToken,
    expiresAt,
    alreadySpun: false,
    prize: {
      id: lockedPrize.id,
      code: lockedPrize.code,
      title: lockedPrize.title,
      prizeType: lockedPrize.prize_type,
      ticketBonus: lockedPrize.ticket_bonus,
    },
  };
}

export async function claimGuestSpinIfPresent(
  db: D1Database,
  userId: string,
  claimToken?: string
): Promise<ClaimedRewardSummary | null> {
  if (!claimToken) return null;
  const now = nowSeconds();
  const claim = await db
    .prepare('SELECT * FROM guest_spin_claims WHERE claim_token = ?')
    .bind(claimToken.trim())
    .first<{
      id: string;
      prize_id: string;
      status: string;
      expires_at: number;
    }>();

  if (!claim || claim.status !== 'PENDING_AUTH' || claim.expires_at <= now) {
    return null;
  }

  const updateClaim = await db
    .prepare(
      `UPDATE guest_spin_claims
       SET status = 'CLAIMED', claimed_user_id = ?
       WHERE id = ? AND status = 'PENDING_AUTH' AND expires_at > ?`
    )
    .bind(userId, claim.id, now)
    .run();

  if (!updateClaim.meta.changes) return null;

  await db
    .prepare(
      `UPDATE wheel_prizes
       SET stock_reserved = MAX(0, stock_reserved - 1),
           stock_used = stock_used + 1
       WHERE id = ?`
    )
    .bind(claim.prize_id)
    .run();

  const prize = await db
    .prepare('SELECT * FROM wheel_prizes WHERE id = ?')
    .bind(claim.prize_id)
    .first<WheelPrizeRow>();
  if (!prize) return null;

  const spinId = randomId('spin');
  await db
    .prepare(
      `INSERT INTO wheel_spins (id, user_id, guest_claim_id, prize_id, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(spinId, userId, claim.id, prize.id, `guest_claim:${claim.id}`, now)
    .run();

  return issueRewardForSpin(db, userId, spinId, prize);
}

export async function spinWheelAuthenticated(
  env: Env,
  userId: string,
  idempotencyKey: string
): Promise<{ reward: ClaimedRewardSummary; remainingTickets: number }> {
  const existingSpin = await env.DB.prepare(
    `SELECT s.id as spin_id, s.prize_id, p.*, c.id as coupon_id, c.code as coupon_code, c.title as coupon_title, c.expires_at as coupon_expires_at
     FROM wheel_spins s
     JOIN wheel_prizes p ON p.id = s.prize_id
     LEFT JOIN coupons c ON c.spin_id = s.id
     WHERE s.idempotency_key = ?`
  )
    .bind(idempotencyKey)
    .first<
      WheelPrizeRow & {
        spin_id: string;
        coupon_id: string | null;
        coupon_code: string | null;
        coupon_title: string | null;
        coupon_expires_at: number | null;
      }
    >();

  if (existingSpin) {
    const userRow = await env.DB.prepare('SELECT spin_tickets FROM users WHERE id = ?')
      .bind(userId)
      .first<{ spin_tickets: number }>();
    return {
      reward: {
        spinId: existingSpin.spin_id,
        prize: {
          id: existingSpin.id,
          code: existingSpin.code,
          title: existingSpin.title,
          prizeType: existingSpin.prize_type,
          ticketBonus: existingSpin.ticket_bonus,
        },
        coupon: existingSpin.coupon_id
          ? {
              id: existingSpin.coupon_id,
              code: existingSpin.coupon_code!,
              title: existingSpin.coupon_title!,
              expiresAt: existingSpin.coupon_expires_at!,
            }
          : null,
      },
      remainingTickets: userRow?.spin_tickets ?? 0,
    };
  }

  await reclaimExpiredGuestHolds(env.DB);
  const now = nowSeconds();

  const ticketDeduct = await env.DB.prepare(
    `UPDATE users SET spin_tickets = spin_tickets - 1, updated_at = ?
     WHERE id = ? AND spin_tickets > 0`
  )
    .bind(now, userId)
    .run();
  if (!ticketDeduct.meta.changes) {
    throw new AppError(400, 'NO_SPIN_TICKETS', 'No spin tickets remaining; complete tasks to earn more!');
  }

  const prizes = await listActivePrizes(env.DB);
  let wonPrize: WheelPrizeRow | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const candidate = pickWeightedPrize(prizes);
    const stockUpd = await env.DB.prepare(
      `UPDATE wheel_prizes
       SET stock_used = stock_used + 1
       WHERE id = ? AND is_active = 1
         AND (stock_total IS NULL OR stock_used + stock_reserved < stock_total)`
    )
      .bind(candidate.id)
      .run();
    if (stockUpd.meta.changes) {
      wonPrize = candidate;
      break;
    }
  }

  if (!wonPrize) {
    // Refund ticket cleanly if all stock exhausted concurrently
    await env.DB.prepare('UPDATE users SET spin_tickets = spin_tickets + 1 WHERE id = ?')
      .bind(userId)
      .run();
    throw new AppError(503, 'STOCK_CONTENTION', 'Prize stock unavailable, ticket refunded');
  }

  const spinId = randomId('spin');
  await env.DB.prepare(
    `INSERT INTO wheel_spins (id, user_id, prize_id, idempotency_key, created_at)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(spinId, userId, wonPrize.id, idempotencyKey, now)
    .run();

  const reward = await issueRewardForSpin(env.DB, userId, spinId, wonPrize);
  const userAfter = await env.DB.prepare('SELECT spin_tickets FROM users WHERE id = ?')
    .bind(userId)
    .first<Pick<UserRow, 'spin_tickets'>>();

  return {
    reward,
    remainingTickets: userAfter?.spin_tickets ?? 0,
  };
}

export async function listUserCoupons(db: D1Database, userId: string): Promise<CouponRow[]> {
  const res = await db
    .prepare('SELECT * FROM coupons WHERE user_id = ? ORDER BY created_at DESC LIMIT 30')
    .bind(userId)
    .all<CouponRow>();
  return res.results;
}
