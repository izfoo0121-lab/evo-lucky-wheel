import { AppError } from '../db/helpers.ts';
import { nowSeconds, randomId, sha256Hex, signJwt, timingSafeEqualStr } from '../lib/crypto.ts';
import type { AgentRow, CommissionRuleRow, CouponRow, Env, UserRow } from '../types.ts';

export async function loginAgent(
  env: Env,
  input: { agentCode: string; pin: string }
) {
  const code = input.agentCode.trim().toUpperCase();
  const pin = input.pin.trim();
  if (!code || !pin) {
    throw new AppError(400, 'INVALID_AGENT_CREDENTIALS', 'Agent code and PIN are required');
  }

  const agent = await env.DB.prepare(
    'SELECT * FROM agents WHERE agent_code = ? AND is_active = 1'
  )
    .bind(code)
    .first<AgentRow>();
  if (!agent) {
    throw new AppError(401, 'AGENT_AUTH_FAILED', 'Invalid agent code or PIN');
  }

  const expectedHash = await sha256Hex(`${code}:${pin}`);
  if (!timingSafeEqualStr(expectedHash, agent.pin_hash)) {
    throw new AppError(401, 'AGENT_AUTH_FAILED', 'Invalid agent code or PIN');
  }

  const token = await signJwt(
    { sub: agent.id, role: 'agent', agentCode: agent.agent_code },
    env.JWT_SECRET,
    60 * 60 * 12
  );

  return {
    token,
    agent: {
      id: agent.id,
      agentCode: agent.agent_code,
      name: agent.name,
      storeName: agent.store_name,
    },
  };
}

export async function previewCouponForAgent(db: D1Database, rawCode: string) {
  const code = rawCode.trim().toUpperCase();
  if (!code) throw new AppError(400, 'MISSING_COUPON_CODE', 'Coupon code is required');

  const row = await db
    .prepare(
      `SELECT c.*, u.display_name, u.phone_e164, u.telegram_username, u.referred_by_user_id
       FROM coupons c
       JOIN users u ON u.id = c.user_id
       WHERE c.code = ? AND c.prize_id IN (SELECT id FROM wheel_prizes WHERE pool='LEGACY')`
    )
    .bind(code)
    .first<
      CouponRow & {
        display_name: string;
        phone_e164: string | null;
        telegram_username: string | null;
        referred_by_user_id: string | null;
      }
    >();

  if (!row) {
    throw new AppError(404, 'COUPON_NOT_FOUND', 'Coupon code not found');
  }

  const now = nowSeconds();
  const isExpired = row.expires_at <= now;

  return {
    id: row.id,
    code: row.code,
    title: row.title,
    discountBps: row.discount_bps,
    discountCents: row.discount_cents,
    minSpendCents: row.min_spend_cents,
    status: row.status === 'ISSUED' && isExpired ? 'EXPIRED' : row.status,
    expiresAt: row.expires_at,
    redeemedAt: row.redeemed_at,
    customer: {
      displayName: row.display_name,
      maskedPhone: row.phone_e164 ? `***${row.phone_e164.slice(-4)}` : null,
      telegramUsername: row.telegram_username,
      hasReferrer: Boolean(row.referred_by_user_id),
    },
  };
}

function calculateCommissionCents(rule: CommissionRuleRow, dealAmountCents: number): number {
  if (dealAmountCents < rule.min_deal_cents) return 0;
  let comm =
    rule.calc_mode === 'PERCENT_BPS'
      ? Math.floor((dealAmountCents * rule.rate_bps) / 10000)
      : rule.fixed_cents;
  if (rule.max_commission_cents !== null && comm > rule.max_commission_cents) {
    comm = rule.max_commission_cents;
  }
  return Math.max(0, comm);
}

/**
 * Offline Agent Redemption & Commission Trigger:
 * Only an authenticated Agent verifying a customer's coupon + entering the offline deal amount
 * transitions the coupon to REDEEMED and accrues pending referral commission into the ledger.
 */
export async function redeemCouponAndAccrueCommission(
  env: Env,
  input: {
    agentId: string;
    couponCode: string;
    dealAmountCents: number;
    idempotencyKey: string;
    notes?: string;
  }
) {
  const code = input.couponCode.trim().toUpperCase();
  if (!code) throw new AppError(400, 'MISSING_COUPON_CODE', 'Coupon code is required');
  if (!Number.isInteger(input.dealAmountCents) || input.dealAmountCents <= 0) {
    throw new AppError(400, 'INVALID_DEAL_AMOUNT', 'Deal amount must be a positive integer in cents');
  }

  const notes = input.notes?.trim() || null;
  const lookup = () => env.DB.prepare('SELECT * FROM redemptions WHERE idempotency_key = ?')
    .bind(input.idempotencyKey).first<{
      id: string; agent_id: string; coupon_code: string; notes: string | null;
      deal_amount_cents: number; discount_applied_cents: number; net_amount_cents: number; created_at: number;
    }>();
  const replay = async (existing: NonNullable<Awaited<ReturnType<typeof lookup>>>) => {
    if (existing.agent_id !== input.agentId || existing.coupon_code !== code ||
        existing.deal_amount_cents !== input.dealAmountCents || existing.notes !== notes) {
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to a different request');
    }
    const comms = await env.DB.prepare(
      `SELECT id AS commissionId, beneficiary_user_id AS beneficiaryUserId,
        level, commission_cents AS commissionCents, status FROM commissions WHERE redemption_id = ? ORDER BY level`
    ).bind(existing.id).all();
    return {
      idempotentReplay: true,
      redemption: { id: existing.id, couponCode: existing.coupon_code, dealAmountCents: existing.deal_amount_cents,
        discountAppliedCents: existing.discount_applied_cents, netAmountCents: existing.net_amount_cents, createdAt: existing.created_at },
      commissions: comms.results.map((row) => ({ ...row })),
    };
  };
  const existing = await lookup();
  if (existing) return replay(existing);

  const coupon = await env.DB.prepare("SELECT * FROM coupons WHERE code = ? AND prize_id IN (SELECT id FROM wheel_prizes WHERE pool='LEGACY')")
    .bind(code)
    .first<CouponRow>();
  if (!coupon) {
    throw new AppError(404, 'COUPON_NOT_FOUND', 'Coupon not found');
  }
  if (input.dealAmountCents < coupon.min_spend_cents) {
    throw new AppError(
      400,
      'MIN_SPEND_NOT_MET',
      `Minimum spend is $${(coupon.min_spend_cents / 100).toFixed(2)}`
    );
  }

  const now = nowSeconds();
  const discountAppliedCents =
    coupon.discount_bps > 0
      ? Math.floor((input.dealAmountCents * coupon.discount_bps) / 10000)
      : Math.min(input.dealAmountCents, coupon.discount_cents);
  const netAmountCents = Math.max(0, input.dealAmountCents - discountAppliedCents);

  const redemptionId = randomId('rdm');
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(`INSERT INTO redemptions
      (id, coupon_id, coupon_code, agent_id, customer_user_id, deal_amount_cents, discount_applied_cents, net_amount_cents, notes, idempotency_key, created_at)
      SELECT ?, id, code, ?, user_id, ?, ?, ?, ?, ?, ? FROM coupons
      WHERE id = ? AND status = 'ISSUED' AND expires_at > ? AND min_spend_cents <= ?`)
      .bind(redemptionId, input.agentId, input.dealAmountCents, discountAppliedCents, netAmountCents,
        notes, input.idempotencyKey, now, coupon.id, now, input.dealAmountCents),
    env.DB.prepare(`UPDATE coupons SET status = 'REDEEMED', redeemed_at = ?
      WHERE id = ? AND EXISTS (SELECT 1 FROM redemptions WHERE id = ?)`)
      .bind(now, coupon.id, redemptionId),
  ];

  // Traverse referral chain (Level 1 active; Level 2+ automatically supported when enabled in commission_rules)
  const accruedCommissions: Array<{
    commissionId: string;
    beneficiaryUserId: string;
    level: number;
    commissionCents: number;
    status: string;
  }> = [];

  const activeRules = await env.DB.prepare(
    'SELECT * FROM commission_rules WHERE is_active = 1 ORDER BY level ASC'
  ).all<CommissionRuleRow>();

  let currentSourceUser = await env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(coupon.user_id)
    .first<UserRow>();

  const visitedUsers = new Set<string>([coupon.user_id]);
  const maxLevel = activeRules.results.reduce((m, r) => Math.max(m, r.level), 0);

  for (let level = 1; level <= maxLevel; level++) {
    if (!currentSourceUser?.referred_by_user_id) break;
    const beneficiaryId = currentSourceUser.referred_by_user_id;
    if (visitedUsers.has(beneficiaryId)) break; // cycle guard
    visitedUsers.add(beneficiaryId);

    const rule = activeRules.results.find((r) => r.level === level);
    const beneficiary = await env.DB.prepare('SELECT * FROM users WHERE id = ?')
      .bind(beneficiaryId)
      .first<UserRow>();
    if (!beneficiary || beneficiary.status !== 'ACTIVE') break;

    if (rule) {
      const commissionCents = calculateCommissionCents(rule, input.dealAmountCents);
      if (commissionCents > 0) {
        const delayHours =
          env.COMMISSION_SETTLE_DELAY_HOURS !== undefined
            ? Number(env.COMMISSION_SETTLE_DELAY_HOURS)
            : rule.settle_delay_hours;
        const matureAt = now + Math.max(0, delayHours) * 3600;
        const commissionId = randomId('com');

        statements.push(
          env.DB.prepare(`INSERT INTO commissions
            (id, redemption_id, beneficiary_user_id, source_user_id, level, rule_id, deal_amount_cents, commission_cents, status, mature_at, created_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?
            WHERE EXISTS (SELECT 1 FROM redemptions WHERE id = ?)`)
            .bind(commissionId, redemptionId, beneficiaryId, coupon.user_id, level, rule.id,
              input.dealAmountCents, commissionCents, matureAt, now, redemptionId),
          env.DB.prepare(`INSERT INTO wallet_accounts
            (user_id, currency, pending_cents, available_cents, withdrawn_cents, updated_at)
            SELECT ?, 'USD', 0, 0, 0, ? WHERE EXISTS (SELECT 1 FROM redemptions WHERE id = ?)
            ON CONFLICT(user_id) DO NOTHING`).bind(beneficiaryId, now, redemptionId),
          env.DB.prepare(`UPDATE wallet_accounts SET pending_cents = pending_cents + ?, updated_at = ?
            WHERE user_id = ? AND EXISTS (SELECT 1 FROM redemptions WHERE id = ?)`)
            .bind(commissionCents, now, beneficiaryId, redemptionId),
          env.DB.prepare(`INSERT INTO ledger_entries
            (id, user_id, entry_type, bucket, delta_cents, balance_after_cents, reference_type, reference_id, idempotency_key, meta_json, created_at)
            SELECT ?, user_id, 'COMMISSION_ACCRUED', 'PENDING', ?, pending_cents, 'redemption', ?, ?, ?, ?
            FROM wallet_accounts WHERE user_id = ? AND EXISTS (SELECT 1 FROM redemptions WHERE id = ?)`)
            .bind(randomId('ldg'), commissionCents, redemptionId, `comm_accrue:${redemptionId}:L${level}`,
              JSON.stringify({ level, couponCode: coupon.code, dealAmountCents: input.dealAmountCents, ruleId: rule.id }),
              now, beneficiaryId, redemptionId),
        );
        accruedCommissions.push({ commissionId, beneficiaryUserId: beneficiaryId, level, commissionCents, status: 'PENDING' });
      }
    }

    currentSourceUser = beneficiary;
  }

  // D1 batches are transactions: a failed commission/ledger write rolls back
  // the request claim and coupon transition as well as all earlier accruals.
  let results: D1Result[];
  try {
    results = await env.DB.batch(statements);
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed: redemptions\.idempotency_key/i.test(error.message)) {
      const concurrent = await lookup();
      if (concurrent) return replay(concurrent);
    }
    throw error;
  }
  if (!results[0]?.meta.changes) {
    const concurrent = await lookup();
    if (concurrent) return replay(concurrent);
    throw new AppError(409, 'COUPON_UNAVAILABLE', 'Coupon is already redeemed, void, or expired');
  }

  return {
    idempotentReplay: false,
    redemption: {
      id: redemptionId,
      couponCode: coupon.code,
      dealAmountCents: input.dealAmountCents,
      discountAppliedCents,
      netAmountCents,
      createdAt: now,
    },
    commissions: accruedCommissions,
  };
}

export async function listAgentRecentRedemptions(db: D1Database, agentId: string) {
  const res = await db
    .prepare(
      `SELECT r.*, u.display_name as customer_name
       FROM redemptions r
       JOIN users u ON u.id = r.customer_user_id
       WHERE r.agent_id = ?
       ORDER BY r.created_at DESC
       LIMIT 25`
    )
    .bind(agentId)
    .all();
  return res.results;
}
