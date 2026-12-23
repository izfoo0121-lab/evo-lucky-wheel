import { normalizeSalesCode } from './salesman.service.ts';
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
       WHERE status = 'PENDING_AUTH' AND expires_at <= ? AND NOT EXISTS (SELECT 1 FROM users WHERE pending_guest_id = guest_spin_claims.id)
       LIMIT 50`
    )
    .bind(now)
    .all<{ id: string; prize_id: string }>();

  let reclaimed = 0;
  for (const row of expired.results) {
    const results = await db.batch([
      db.prepare(`UPDATE wheel_prizes SET stock_reserved = MAX(0, stock_reserved - 1)
        WHERE id = ? AND EXISTS (SELECT 1 FROM guest_spin_claims
          WHERE id = ? AND status = 'PENDING_AUTH' AND expires_at <= ? AND NOT EXISTS (SELECT 1 FROM users WHERE pending_guest_id = guest_spin_claims.id))`)
        .bind(row.prize_id, row.id, now),
      db.prepare(`UPDATE guest_spin_claims SET status = 'EXPIRED'
        WHERE id = ? AND status = 'PENDING_AUTH' AND expires_at <= ? AND NOT EXISTS (SELECT 1 FROM users WHERE pending_guest_id = guest_spin_claims.id)`).bind(row.id, now),
    ]);
    reclaimed += results[1]!.meta.changes;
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

async function prepareRewardForSpin(
  db: D1Database,
  userId: string,
  spinId: string,
  prize: WheelPrizeRow
): Promise<{ reward: ClaimedRewardSummary; statements: D1PreparedStatement[] }> {
  const now = nowSeconds();
  let couponSummary: ClaimedRewardSummary['coupon'] = null;
  const statements: D1PreparedStatement[] = [];

  if (prize.prize_type === 'COUPON_PERCENT' || prize.prize_type === 'COUPON_FIXED') {
    const couponId = randomId('cpn');
    const code = await generateUniqueCouponCode(db);
    const expiresAt = now + prize.valid_days * 86400;

    statements.push(db
      .prepare(
        `INSERT INTO coupons (id, code, user_id, prize_id, spin_id, title, discount_bps, discount_cents, min_spend_cents, status, expires_at, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ISSUED', ?, ?
         WHERE EXISTS (SELECT 1 FROM wheel_spins WHERE id = ?)`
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
        now,
        spinId
      ));

    couponSummary = {
      id: couponId,
      code,
      title: prize.title,
      expiresAt,
    };
  } else if (prize.prize_type === 'TICKET_BONUS' && prize.ticket_bonus > 0) {
    statements.push(db
      .prepare(`UPDATE users SET spin_tickets = spin_tickets + ?, updated_at = ?
        WHERE id = ? AND EXISTS (SELECT 1 FROM wheel_spins WHERE id = ?)`)
      .bind(prize.ticket_bonus, now, userId, spinId));
  }

  return { statements, reward: {
    spinId,
    prize: prizeSummary(prize),
    coupon: couponSummary,
  } };
}

function prizeSummary(prize: WheelPrizeRow): ClaimedRewardSummary['prize'] {
  return { id: prize.id, code: prize.code, title: prize.title,
    prizeType: prize.prize_type, ticketBonus: prize.ticket_bonus };
}

async function readSpin(db: D1Database, key: string, userId: string, guestClaimId: string | null = null) {
  const row = await db.prepare(`SELECT p.*, s.id AS spin_id, s.user_id AS spin_user_id,
    s.guest_claim_id, c.id AS coupon_id, c.code AS coupon_code,
    c.title AS coupon_title, c.expires_at AS coupon_expires_at
    FROM wheel_spins s JOIN wheel_prizes p ON p.id = s.prize_id
    LEFT JOIN coupons c ON c.spin_id = s.id WHERE s.idempotency_key = ?`).bind(key)
    .first<WheelPrizeRow & { spin_id: string; spin_user_id: string; guest_claim_id: string | null;
      coupon_id: string | null; coupon_code: string; coupon_title: string; coupon_expires_at: number }>();
  if (!row) return null;
  if (row.spin_user_id !== userId || row.guest_claim_id !== guestClaimId) {
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another actor or operation');
  }
  return { spinId: row.spin_id, prize: prizeSummary(row), coupon: row.coupon_id ? {
    id: row.coupon_id, code: row.coupon_code, title: row.coupon_title, expiresAt: row.coupon_expires_at,
  } : null } satisfies ClaimedRewardSummary;
}

// Read only after phone verification. The guest deadline no longer applies to delivered rewards.
export async function previousGuestReward(db: D1Database, userId: string) {
  const claim = await db.prepare(`SELECT id FROM guest_spin_claims
    WHERE claimed_user_id = ? AND status = 'CLAIMED' ORDER BY created_at DESC LIMIT 1`)
    .bind(userId).first<{ id: string }>();
  return claim ? readSpin(db, `guest_claim:${claim.id}`, userId, claim.id) : null;
}

async function remainingTickets(db: D1Database, userId: string): Promise<number> {
  const user = await db.prepare('SELECT spin_tickets FROM users WHERE id = ?').bind(userId)
    .first<Pick<UserRow, 'spin_tickets'>>();
  return user?.spin_tickets ?? 0;
}

/**
 * Guest trial spin ("先试玩转盘，领奖再验证"):
 * Atomically reserves prize stock for 30 minutes until the guest completes phone verification.
 */
export async function guestTrialSpin(
  env: Env,
  input: {
    guestFingerprint: string;
    salesCode?: string;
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

  const readExisting = async () => {
    const existing = await env.DB.prepare(`SELECT g.claim_token, g.status, g.expires_at, p.*,
      (SELECT code FROM salesmen WHERE id = g.salesman_id) AS sales_code
      FROM guest_spin_claims g JOIN wheel_prizes p ON p.id = g.prize_id
      WHERE g.guest_fingerprint = ? AND (g.status = 'CLAIMED'
        OR (g.status = 'PENDING_AUTH' AND g.expires_at > ?))
      ORDER BY g.created_at DESC LIMIT 1`).bind(fp, nowSeconds())
      .first<WheelPrizeRow & { claim_token: string; status: string; expires_at: number; sales_code: string | null }>();
    if (existing?.status === 'CLAIMED') {
      throw new AppError(409, 'GUEST_ALREADY_CLAIMED', 'Trial spin already claimed; please sign in to spin more');
    }
    return existing ? { claimToken: existing.claim_token, expiresAt: existing.expires_at,
      alreadySpun: true, salesCode: existing.sales_code, prize: prizeSummary(existing) } : null;
  };
  const existing = await readExisting();
  if (existing) return existing;
  // Only persist a real seller, including a disabled one whose attribution cannot be transferred.
  const seller = input.salesCode ? await env.DB.prepare('SELECT id, code FROM salesmen WHERE code = ?')
    .bind(normalizeSalesCode(input.salesCode)).first<{ id: string; code: string }>() : null;
  const salesCode = seller?.code ?? null;
  await reclaimExpiredGuestHolds(env.DB);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const candidate = pickWeightedPrize(await listActivePrizes(env.DB));
      const now = nowSeconds();
      const claimId = randomId('gclm');
      const claimToken = randomId('claim');
      const expiresAt = now + 1800;
      const results = await env.DB.batch([
        env.DB.prepare(`INSERT INTO guest_spin_claims
          (id, claim_token, guest_fingerprint, prize_id, referrer_code, utm_source, status, expires_at, created_at, salesman_id)
          SELECT ?, ?, ?, id, ?, ?, 'PENDING_AUTH', ?, ?, ?
          FROM wheel_prizes
          WHERE id = ? AND is_active = 1 AND weight > 0
            AND (stock_total IS NULL OR stock_used + stock_reserved < stock_total)
            AND NOT EXISTS (SELECT 1 FROM guest_spin_claims WHERE guest_fingerprint = ?
              AND (status = 'CLAIMED' OR (status = 'PENDING_AUTH' AND expires_at > ?)))`)
          .bind(claimId, claimToken, fp, input.refCode?.trim().toUpperCase() || null,
            input.utmSource || null, expiresAt, now, seller?.id ?? null, candidate.id, fp, now),
        env.DB.prepare(`UPDATE wheel_prizes SET stock_reserved = stock_reserved + 1
          WHERE id = ? AND EXISTS (SELECT 1 FROM guest_spin_claims WHERE id = ?)`)
          .bind(candidate.id, claimId),
      ]);
      if (results[0]!.meta.changes) {
        return { claimToken, expiresAt, alreadySpun: false, salesCode, prize: prizeSummary(candidate) };
      }
    } catch (error) {
      const replay = await readExisting();
      if (replay) return replay;
      throw error;
    }
    const replay = await readExisting();
    if (replay) return replay;
  }
  throw new AppError(503, 'STOCK_CONTENTION', 'Please retry spin');
}

export async function claimGuestSpinIfPresent(
  db: D1Database,
  userId: string,
  claimToken?: string,
  requireReservation = false
): Promise<ClaimedRewardSummary | null> {
  if (!claimToken) return null;
  const claim = await db.prepare('SELECT * FROM guest_spin_claims WHERE claim_token = ?')
    .bind(claimToken.trim()).first<{ id: string; prize_id: string; status: string;
      expires_at: number; claimed_user_id: string | null }>();
  if (!claim) return null;
  const key = `guest_claim:${claim.id}`;
  if (claim.status === 'CLAIMED') {
    return claim.claimed_user_id === userId ? readSpin(db, key, userId, claim.id) : null;
  }
  if (claim.status !== 'PENDING_AUTH') return null;
  const prize = await db.prepare('SELECT * FROM wheel_prizes WHERE id = ?')
    .bind(claim.prize_id).first<WheelPrizeRow>();
  if (!prize) return null;
  const spinId = randomId('spin');
  const prepared = await prepareRewardForSpin(db, userId, spinId, prize);
  const now = nowSeconds();
  const results = await db.batch([
    db.prepare(`INSERT INTO wheel_spins (id, user_id, guest_claim_id, prize_id, idempotency_key, created_at)
      SELECT ?, ?, id, prize_id, ?, ? FROM guest_spin_claims
      WHERE id = ? AND status = 'PENDING_AUTH'
        AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.phone_e164 IS NOT NULL
          AND u.status = 'ACTIVE' AND u.intro_available = 1 AND (
            u.pending_guest_id = guest_spin_claims.id OR
            (? = 0 AND u.pending_guest_id IS NULL AND expires_at > ? AND NOT EXISTS (
              SELECT 1 FROM users owner WHERE owner.pending_guest_id = guest_spin_claims.id
            ))
          ))
        AND NOT EXISTS (SELECT 1 FROM guest_spin_claims WHERE claimed_user_id = ? AND status = 'CLAIMED')`)
      .bind(spinId, userId, key, now, claim.id, userId, Number(requireReservation), now, userId),
    db.prepare(`UPDATE users SET spin_tickets = spin_tickets - 1, intro_available = 0, pending_guest_id = NULL, updated_at = ?
      WHERE id = ? AND EXISTS (SELECT 1 FROM wheel_spins WHERE id = ?)`)
      .bind(now, userId, spinId),
    db.prepare(`UPDATE guest_spin_claims SET status = 'CLAIMED', claimed_user_id = ?
      WHERE id = ? AND EXISTS (SELECT 1 FROM wheel_spins WHERE id = ?)`)
      .bind(userId, claim.id, spinId),
    db.prepare(`UPDATE wheel_prizes SET stock_reserved = MAX(0, stock_reserved - 1), stock_used = stock_used + 1
      WHERE id = ? AND EXISTS (SELECT 1 FROM wheel_spins WHERE id = ?)`)
      .bind(prize.id, spinId),
    ...prepared.statements,
  ]);
  if (results[0]!.meta.changes) return prepared.reward;
  const updated = await db.prepare('SELECT claimed_user_id FROM guest_spin_claims WHERE id = ?')
    .bind(claim.id).first<{ claimed_user_id: string | null }>();
  return updated?.claimed_user_id === userId ? readSpin(db, key, userId, claim.id) : null;
}

export async function spinWheelAuthenticated(
  env: Env,
  userId: string,
  idempotencyKey: string
): Promise<{ reward: ClaimedRewardSummary; remainingTickets: number }> {
  const db = env.DB;
  const replay = async () => {
    const reward = await readSpin(db, idempotencyKey, userId);
    return reward ? { reward, remainingTickets: await remainingTickets(db, userId) } : null;
  };
  const existing = await replay();
  if (existing) return existing;
  const owner = await db.prepare('SELECT pending_guest_id FROM users WHERE id = ?')
    .bind(userId).first<{ pending_guest_id: string | null }>();
  if (owner?.pending_guest_id) throw new AppError(409, 'GUEST_REWARD_PENDING', 'Claim pending reward first');
  await reclaimExpiredGuestHolds(db);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const prize = pickWeightedPrize(await listActivePrizes(db));
      const spinId = randomId('spin');
      const prepared = await prepareRewardForSpin(db, userId, spinId, prize);
      const now = nowSeconds();
      // Admission and all dependent mutations share one D1 transaction. A fresh
      // random ID gates later statements so retries cannot debit or issue twice.
      const results = await db.batch([
        db.prepare(`INSERT INTO wheel_spins (id, user_id, prize_id, idempotency_key, created_at)
          SELECT ?, ?, id, ?, ? FROM wheel_prizes WHERE id = ? AND is_active = 1 AND weight > 0
            AND (stock_total IS NULL OR stock_used + stock_reserved < stock_total)
            AND EXISTS (SELECT 1 FROM users WHERE id = ? AND spin_tickets > 0 AND pending_guest_id IS NULL)`)
          .bind(spinId, userId, idempotencyKey, now, prize.id, userId),
        db.prepare(`UPDATE users SET spin_tickets = spin_tickets - 1, intro_available = 0, updated_at = ?
          WHERE id = ? AND EXISTS (SELECT 1 FROM wheel_spins WHERE id = ?)`)
          .bind(now, userId, spinId),
        db.prepare(`UPDATE wheel_prizes SET stock_used = stock_used + 1
          WHERE id = ? AND EXISTS (SELECT 1 FROM wheel_spins WHERE id = ?)`)
          .bind(prize.id, spinId),
        ...prepared.statements,
      ]);
      if (results[0]!.meta.changes) {
        return { reward: prepared.reward, remainingTickets: await remainingTickets(db, userId) };
      }
    } catch (error) {
      const existing = await replay();
      if (existing) return existing;
      throw error;
    }
    const existing = await replay();
    if (existing) return existing;
    if (await remainingTickets(db, userId) <= 0) {
      throw new AppError(400, 'NO_SPIN_TICKETS', 'No spin tickets remaining; complete tasks to earn more!');
    }
  }
  throw new AppError(503, 'STOCK_CONTENTION', 'Please retry spin');
}

export async function listUserCoupons(db: D1Database, userId: string): Promise<CouponRow[]> {
  const res = await db
    .prepare('SELECT * FROM coupons WHERE user_id = ? ORDER BY created_at DESC LIMIT 30')
    .bind(userId)
    .all<CouponRow>();
  return res.results;
}
