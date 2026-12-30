import { fixedLabel, type Pool } from './club-pools.ts';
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
    label?: string;
    prizeType: WheelPrizeRow['prize_type'];
    ticketBonus: number;
    pool: WheelPrizeRow['pool'];
    discountCents: number;
    discountBps: number;
  };
  coupon: {
    id: string;
    code: string;
    title: string;
    expiresAt: number;
  } | null;
}

type DisplayPrize = WheelPrizeRow & {preview:string; purchase_first:number; available:number|null};
function checkPreview(options:DisplayPrize[],preview?:string) {
  if (preview !== undefined && options[0]?.preview !== preview)
    throw new AppError(409,'WHEEL_CHANGED','Refresh wheel before drawing');
}

export async function listActivePrizes(db: D1Database, pool: Pool | 'LEGACY' = 'WELCOME'): Promise<DisplayPrize[]> {
  const res = await db
    .prepare(
      `SELECT d.*,v.preview,(SELECT purchase_first FROM club_policy) AS purchase_first,
       d.stock_total-coalesce(s.used,d.stock_used)-coalesce(s.held,d.stock_reserved) AS available
       FROM club_drawable d JOIN club_preview v USING(pool) LEFT JOIN club_stock s USING(stock_key)
       WHERE d.pool = ? ORDER BY d.sort_order ASC`
    ).bind(pool)
    .all<DisplayPrize>();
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

export function nextMalaysiaMidnight(seconds: number): number {
  const offset = 8 * 3600;
  return (Math.floor((seconds + offset) / 86400) + 1) * 86400 - offset;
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
    const startsAt = prize.delay_days ? nextMalaysiaMidnight(now) + (prize.delay_days-1)*86400 : now;
    const expiresAt = startsAt + prize.valid_days * 86400;

    statements.push(db
      .prepare(
        `INSERT INTO coupons (id, code, user_id, prize_id, spin_id, title, discount_bps, discount_cents, min_spend_cents, status, expires_at, created_at, starts_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ISSUED', ?, ?, ?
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
        startsAt,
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
  const label = prize.pool !== 'LEGACY' && fixedLabel(prize.title, prize.discount_cents);
  return { ...(label ? {label} : {}), pool: prize.pool, discountCents: prize.discount_cents, discountBps: prize.discount_bps, id: prize.id, code: prize.code, title: prize.title,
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

type TicketAccount = Pick<UserRow, 'spin_tickets'|'intro_available'|'purchase_tickets'|'pending_guest_id'>;

async function ticketState(db: D1Database, userId: string) {
  const account = await db.prepare(`SELECT spin_tickets,intro_available,purchase_tickets,pending_guest_id
    FROM users WHERE id=?`).bind(userId).first<TicketAccount>();
  if (!account) throw new AppError(404, 'USER_NOT_FOUND', 'Member not found');
  return {
    remainingTickets: account.spin_tickets - Number(Boolean(account.pending_guest_id)),
    introAvailable: Boolean(account.intro_available),
    purchaseTickets: account.purchase_tickets,
    legacyTickets: account.spin_tickets - account.intro_available - account.purchase_tickets,
  };
}

export async function readGuestGate(db: D1Database) {
  const row = await db.prepare('SELECT revision, paused FROM guest_trial_gate WHERE id=1')
    .first<{revision:number; paused:number}>();
  return { guestRevision: row?.revision ?? null, guestPaused: row?.paused !== 0 };
}

async function checkGuestGate(db: D1Database, expected?: number) {
  const gate = await readGuestGate(db);
  if (gate.guestPaused || !gate.guestRevision) {
    throw new AppError(503, 'GUEST_TRIAL_PAUSED', 'New guest trials are temporarily paused');
  }
  if (expected !== undefined && gate.guestRevision !== expected) {
    throw new AppError(409, 'WHEEL_CHANGED', 'Refresh wheel before drawing');
  }
  return gate.guestRevision;
}

/**
 * Guest trial spin ("先试玩转盘，领奖再验证"):
 * Atomically reserves prize stock for 30 minutes until the guest completes phone verification.
 */
export async function guestTrialSpin(
  env: Env,
  input: {
    preview?: string;
    guestFingerprint: string;
    previousClaimToken?: string;
    // Internal service callers may take a fresh snapshot. The HTTP v2 route
    // requires the displayed revision, and v1 callers can only read an old hold.
    guestRevision?: number;
    existingOnly?: boolean;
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

  // An H5 retry may precede a delayed verification batch. Only EXPIRED is
  // irreversible: the original OTP can no longer reserve or deliver this hold.
  // Check before both existing-result reads and new admissions. Do not extend
  // the restriction to other trials sharing a browser fingerprint.
  const previous = input.previousClaimToken;
  if (previous !== undefined) {
    const token = typeof previous === 'string' ? previous.trim() : '';
    if (token) await reclaimExpiredGuestHolds(env.DB);
    const closed = token && await env.DB.prepare(`SELECT 1 FROM guest_spin_claims g
      WHERE g.claim_token = ? AND g.status = 'EXPIRED'
        AND NOT EXISTS (SELECT 1 FROM users WHERE pending_guest_id = g.id)`)
      .bind(token).first();
    if (!closed) throw new AppError(409, 'GUEST_STATUS_CHANGED', 'Check the previous trial before trying again');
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
  if (input.existingOnly) {
    throw new AppError(409, 'GUEST_CLIENT_UPDATE_REQUIRED', 'Open the latest EVO Club to start a new trial');
  }
  const gateRevision = await checkGuestGate(env.DB, input.guestRevision);
  // Only persist a real seller, including a disabled one whose attribution cannot be transferred.
  const seller = input.salesCode ? await env.DB.prepare('SELECT id, code FROM salesmen WHERE code = ?')
    .bind(normalizeSalesCode(input.salesCode)).first<{ id: string; code: string }>() : null;
  const salesCode = seller?.code ?? null;
  if (previous === undefined) await reclaimExpiredGuestHolds(env.DB);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const options = await listActivePrizes(env.DB);
      checkPreview(options,input.preview);
      const candidate = pickWeightedPrize(options);
      const now = nowSeconds();
      const claimId = randomId('gclm');
      const claimToken = randomId('claim');
      const expiresAt = now + 1800;
      const results = await env.DB.batch([
        env.DB.prepare(`INSERT INTO guest_spin_claims
          (id, claim_token, guest_fingerprint, prize_id, referrer_code, utm_source, status, expires_at, created_at, salesman_id, gate_revision)
          SELECT ?, ?, ?, id, ?, ?, 'PENDING_AUTH', ?, ?, ?, ?
          FROM club_eligible WHERE id = ? AND pool = 'WELCOME'
            AND EXISTS (SELECT 1 FROM guest_trial_gate WHERE id=1 AND paused=0 AND revision=?)
            AND EXISTS (SELECT 1 FROM club_preview WHERE pool='WELCOME' AND preview=?)
            AND NOT EXISTS (SELECT 1 FROM guest_spin_claims WHERE guest_fingerprint = ?
              AND (status = 'CLAIMED' OR (status = 'PENDING_AUTH' AND expires_at > ?)))`)
          .bind(claimId, claimToken, fp, input.refCode?.trim().toUpperCase() || null,
            input.utmSource || null, expiresAt, now, seller?.id ?? null, gateRevision, candidate.id,
            gateRevision, options[0]!.preview, fp, now),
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
    // No insert: a pause, even a complete pause/resume cycle, invalidates
    // the old preview. Never silently upgrade the revision on a retry.
    await checkGuestGate(env.DB, gateRevision);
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
    db.prepare(`INSERT INTO wheel_spins (id, user_id, guest_claim_id, prize_id, idempotency_key, created_at, ticket_source)
      SELECT ?, ?, id, prize_id, ?, ?, 'WELCOME' FROM guest_spin_claims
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
  idempotencyKey: string,
  preview?: string,
  purchaseTelegramId?: string
): Promise<{ reward: ClaimedRewardSummary } & Awaited<ReturnType<typeof ticketState>>> {
  const db = env.DB;
  const replay = async () => {
    const reward = await readSpin(db, idempotencyKey, userId);
    return reward ? { reward, ...await ticketState(db, userId) } : null;
  };
  const existing = await replay();
  if (existing) return existing;
  await reclaimExpiredGuestHolds(db);
  // Recheck the verified binding at admission if it changes while we prepare a draw.
  const entryGate = "(? IS NULL OR (telegram_id=? AND status='ACTIVE' AND phone_e164 IS NOT NULL))";
  const entryId = purchaseTelegramId ?? null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const account = await db.prepare(`SELECT intro_available,purchase_tickets,spin_tickets,pending_guest_id
        FROM users WHERE id=? AND ${entryGate}`).bind(userId,entryId,entryId).first<TicketAccount>();
      if (purchaseTelegramId && !account) throw new AppError(401, 'INVALID_TOKEN', 'Telegram membership changed');
      if (account?.pending_guest_id) throw new AppError(409, 'GUEST_REWARD_PENDING', 'Claim pending reward first');
      if (!account?.spin_tickets) throw new AppError(400, 'NO_SPIN_TICKETS', 'No spin tickets');

      // A signed purchase entry changes the order only, never eligibility or preview checks.
      const policy=await db.prepare('SELECT * FROM club_policy').first<{purchase_first:number;revision:number}>();
      const order:WheelPrizeRow['pool'][] = purchaseTelegramId || policy?.purchase_first
        ? ['PURCHASE','WELCOME','LEGACY'] : ['WELCOME','PURCHASE','LEGACY'];
      const credits = {WELCOME:account.intro_available, PURCHASE:account.purchase_tickets,
        LEGACY:account.spin_tickets-account.intro_available-account.purchase_tickets};
      let options:DisplayPrize[]=[];
      for (const source of order) {
        if (!credits[source]) continue;
        options=await listActivePrizes(db,source);
        if (options.length) break;
      }
      checkPreview(options,preview);
      const pool=options[0]?.pool ?? 'WELCOME';
      const prize = pickWeightedPrize(options);
      const spinId = randomId('spin');
      const prepared = await prepareRewardForSpin(db, userId, spinId, prize);
      const now = nowSeconds();
      // Gate all mutations on one fresh ID. A racing debit retries pool selection.
      const results = await db.batch([
        db.prepare(`INSERT INTO wheel_spins (id,user_id,prize_id,idempotency_key,created_at,ticket_source)
          SELECT ?,?,id,?,?,pool FROM club_drawable WHERE id=? AND pool=?
          AND EXISTS (SELECT 1 FROM club_preview WHERE pool=? AND preview=?)
          AND (SELECT revision FROM club_policy)=?
          AND EXISTS (SELECT 1 FROM users WHERE id=? AND pending_guest_id IS NULL
            AND ${entryGate}
            AND spin_tickets=? AND intro_available=? AND purchase_tickets=?)`)
          .bind(spinId,userId,idempotencyKey,now,prize.id,pool,pool,options[0]!.preview,policy!.revision,userId,
            entryId,entryId,
            account.spin_tickets,account.intro_available,account.purchase_tickets),
        db.prepare(`UPDATE users SET spin_tickets=spin_tickets-1,
          intro_available=intro_available-?, purchase_tickets=purchase_tickets-?, updated_at=?
          WHERE id=? AND EXISTS (SELECT 1 FROM wheel_spins WHERE id=?)`)
          .bind(Number(pool==='WELCOME'),Number(pool==='PURCHASE'),now,userId,spinId),
        db.prepare(`UPDATE wheel_prizes SET stock_used = stock_used + 1
          WHERE id = ? AND EXISTS (SELECT 1 FROM wheel_spins WHERE id = ?)`)
          .bind(prize.id, spinId),
        ...prepared.statements,
      ]);
      if (results[0]!.meta.changes) {
        return { reward: prepared.reward, ...await ticketState(db, userId) };
      }
    } catch (error) {
      const existing = await replay();
      if (existing) return existing;
      throw error;
    }
    const existing = await replay();
    if (existing) return existing;
    if ((await ticketState(db, userId)).remainingTickets <= 0) {
      throw new AppError(400, 'NO_SPIN_TICKETS', 'No spin tickets remaining; complete tasks to earn more!');
    }
  }
  throw new AppError(503, 'STOCK_CONTENTION', 'Please retry spin');
}

export async function listUserCoupons(db: D1Database, userId: string, cursor: string | null = null) {
  // The list never contains permanent or temporary credentials.
  const result = await db.prepare(`SELECT c.id, c.title, c.discount_cents, c.discount_bps, c.created_at,
    c.expires_at, c.status, p.pool, c.min_spend_cents,
    t.min_units AS minUnits,t.stackable,(SELECT enabled FROM voucher_settings WHERE id=1) AS codesEnabled, COALESCE(c.starts_at,c.created_at) AS startsAt,
    CASE WHEN p.pool='LEGACY' THEN c.title END AS legacyTitle,
    CASE WHEN p.pool='LEGACY' THEN p.description END AS legacyTerms
    FROM coupons c JOIN wheel_prizes p ON p.id=c.prize_id
    LEFT JOIN coupon_terms t ON t.coupon_id=c.id
    WHERE c.user_id=? AND (? IS NULL OR (c.created_at,c.id) <
      (SELECT created_at,id FROM coupons WHERE user_id=? AND id=?))
    ORDER BY c.created_at DESC,c.id DESC LIMIT 31`)
    .bind(userId,cursor,userId,cursor).all<Pick<CouponRow,'id'|'title'|'discount_cents'|'discount_bps'|'created_at'|
      'expires_at'|'status'|'min_spend_cents'> & {pool:WheelPrizeRow['pool']; startsAt:number; legacyTitle:string|null; legacyTerms:string|null; minUnits:number|null;stackable:number|null;codesEnabled:number}>();
  const now = nowSeconds();
  const coupons = result.results.slice(0,30).map(row => {
    const status = row.status !== 'ISSUED' ? row.status :
      row.expires_at <= now ? 'EXPIRED' : now < row.startsAt ? 'UPCOMING' : 'ISSUED';
    const {title,...fields} = row;
    const label = row.pool !== 'LEGACY' && fixedLabel(title, row.discount_cents);
    return { ...fields, ...(label ? {label} : {}), status };
  });
  return { coupons, nextCursor: result.results.length > 30 ? coupons[29]!.id : null, hasMore: result.results.length > 30, now };
}
