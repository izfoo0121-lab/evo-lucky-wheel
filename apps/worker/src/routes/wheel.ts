import { issueVoucherCode, cancelCode, checkRedeemed, readCode, unavailable } from '../services/voucher-codes.ts';
import { Hono } from 'hono';
import { AppError } from '../db/helpers.ts';
import { sanitizeUser } from '../services/auth.service.ts';
import type { UserRow } from '../types.ts';
import { randomId } from '../lib/crypto.ts';
import { requireUserAuth, type AppContextEnv } from '../middleware/auth.ts';
import {
  claimGuestSpinIfPresent,
  guestTrialSpin,
  listActivePrizes,
  reclaimExpiredGuestHolds,
  listUserCoupons,
  spinWheelAuthenticated,
} from '../services/wheel.service.ts';

export const wheelRoutes = new Hono<AppContextEnv>();

wheelRoutes.get('/prizes', async (c) => {
  c.header('Cache-Control', 'no-store');
  const [initial, purchase, legacy] = await Promise.all([
    listActivePrizes(c.env.DB), listActivePrizes(c.env.DB, 'PURCHASE'), listActivePrizes(c.env.DB, 'LEGACY'),
  ]);
  // Without cron a full pool of abandoned holds would otherwise disable the spin button forever.
  const welcome = !initial.length && await reclaimExpiredGuestHolds(c.env.DB)
    ? await listActivePrizes(c.env.DB) : initial;
  const describe = (prizes: typeof welcome) => prizes.map((p) => ({
    id: p.id,
    pool: p.pool,
    code: p.code,
    title: p.title,
    description: p.description,
    prizeType: p.prize_type,
    discountBps: p.discount_bps,
    discountCents: p.discount_cents,
    minSpendCents: p.min_spend_cents,
    ticketBonus: p.ticket_bonus,
    remainingStock:p.available, preview:p.preview, purchaseFirst:Boolean(p.purchase_first),
  }));
  return c.json({ prizes: describe(welcome), purchasePrizes: describe(purchase), legacyPrizes: describe(legacy) });
});

wheelRoutes.post('/guest-status', async (c) => {
  const { claimToken } = await c.req.json<{ claimToken?: string }>();
  const row = typeof claimToken === 'string' && claimToken
    ? await c.env.DB.prepare(`SELECT g.status, g.expires_at, s.code AS sales_code FROM guest_spin_claims g
        LEFT JOIN salesmen s ON s.id = g.salesman_id
        WHERE g.claim_token = ? AND g.status IN ('PENDING_AUTH', 'CLAIMED')`)
      .bind(claimToken).first<{ status: string; expires_at: number; sales_code: string | null }>() : null;
  // The public status check must not disclose the owner or the issued reward.
  if (row?.status === 'CLAIMED') return c.json({ claimed: true });
  return c.json({ expiresAt: row?.expires_at ?? null, salesCode: row?.sales_code ?? null });
});

wheelRoutes.post('/guest-spin', async (c) => {
  const body = await c.req.json<{
    preview?: string;
    guestFingerprint: string;
    salesCode?: string;
    refCode?: string;
    utmSource?: string;
  }>();
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || null;
  const result = await guestTrialSpin(c.env, {
    preview: typeof body.preview==='string' ? body.preview : '',
    guestFingerprint: body.guestFingerprint || '',
    salesCode: body.salesCode,
    refCode: body.refCode,
    utmSource: body.utmSource,
    ip,
  });
  return c.json(result);
});

// Only a verified session can retry its own reserved result. The client cannot select a claim.
wheelRoutes.post('/recover-guest', requireUserAuth, async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const claim = await db.prepare(`SELECT g.claim_token FROM guest_spin_claims g
    JOIN users u ON u.id = ? AND (g.id = u.pending_guest_id OR g.claimed_user_id = u.id)
    ORDER BY g.id = u.pending_guest_id DESC, g.created_at DESC LIMIT 1`)
    .bind(userId).first<{ claim_token: string }>();
  if (!claim) throw new AppError(404, 'NO_GUEST_REWARD', 'No guest reward');
  const claimedReward = await claimGuestSpinIfPresent(db, userId, claim.claim_token, true);
  if (!claimedReward) throw new AppError(409, 'GUEST_REWARD_PENDING', 'Retry reward delivery');
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<UserRow>();
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
  return c.json({ user: await sanitizeUser(user), claimedReward });
});

wheelRoutes.post('/spin', requireUserAuth, async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{ idempotencyKey?: string; preview?: string }>().catch(() => ({} as { idempotencyKey?: string; preview?: string }));
  const idempotencyKey =
    c.req.header('idempotency-key') || body.idempotencyKey || randomId('spinreq');
  const result = await spinWheelAuthenticated(c.env, userId, idempotencyKey, typeof body.preview==='string' ? body.preview : '');
  return c.json(result);
});

wheelRoutes.get('/coupons', requireUserAuth, async (c) => {
  const userId = c.get('userId');
  const cursor = c.req.query('cursor') ?? null;
  if (c.req.query('offset') !== undefined || (cursor !== null && (!cursor || cursor.length > 256))) throw new AppError(400,'INVALID_PAGINATION','Invalid cursor');
  c.header('Cache-Control','private, no-store');
  return c.json(await listUserCoupons(c.env.DB, userId, cursor));
});

wheelRoutes.post('/coupons/:couponId/code',requireUserAuth,async c=>{
  c.header('Cache-Control','private, no-store');
  return c.json(await issueVoucherCode(c.env,c.get('userId'),c.req.param('couponId')));
});
wheelRoutes.get('/codes/:id',requireUserAuth,async c=>{
  c.header('Cache-Control','private, no-store');
  const code=await readCode(c.env.DB,c.get('userId'),c.req.param('id'));
  if(!code) {
    await checkRedeemed(c.env.DB,c.get('userId'),c.req.param('id'));
    throw unavailable();
  }
  return c.json(code);
});
wheelRoutes.post('/codes/:id/cancel',requireUserAuth,async c=>{
  await cancelCode(c.env.DB,c.get('userId'),c.req.param('id'));
  return c.json({ok:true});
});
