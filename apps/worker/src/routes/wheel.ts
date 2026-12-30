import { issueVoucherCode, cancelCode, checkRedeemed, readCode, unavailable } from '../services/voucher-codes.ts';
import { Hono, type Context } from 'hono';
import { AppError } from '../db/helpers.ts';
import { sanitizeUser } from '../services/auth.service.ts';
import type { UserRow } from '../types.ts';
import { randomId } from '../lib/crypto.ts';
import { requireUserAuth, type AppContextEnv } from '../middleware/auth.ts';
import {
  claimGuestSpinIfPresent,
  guestTrialSpin,
  listActivePrizes,
  readGuestGate,
  reclaimExpiredGuestHolds,
  listUserCoupons,
  spinWheelAuthenticated,
} from '../services/wheel.service.ts';

export const wheelRoutes = new Hono<AppContextEnv>();

wheelRoutes.get('/prizes', async (c) => {
  c.header('Cache-Control', 'no-store');
  const [initial, purchase, legacy, gate] = await Promise.all([
    listActivePrizes(c.env.DB), listActivePrizes(c.env.DB, 'PURCHASE'), listActivePrizes(c.env.DB, 'LEGACY'),
    // Missing guest controls must not disable the authenticated wheel.
    readGuestGate(c.env.DB).catch(() => ({ guestRevision: null, guestPaused: true })),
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
  return c.json({ ...gate, prizes: describe(welcome), purchasePrizes: describe(purchase), legacyPrizes: describe(legacy) });
});

// Separate URLs fail closed on older Workers, including a rollback between
// a status check and admission. Never infer the client version from a token.
wheelRoutes.post('/guest-status', c => guestStatus(c, true));
wheelRoutes.post('/v2/guest-status', c => guestStatus(c, false));
async function guestStatus(c: Context<AppContextEnv>, legacy: boolean) {
  c.header('Cache-Control', 'no-store');
  const { claimToken } = await c.req.json<{ claimToken?: string }>();
  const row = typeof claimToken === 'string' && claimToken
    ? await c.env.DB.prepare(`SELECT g.status, g.expires_at, s.code AS sales_code,
        EXISTS (SELECT 1 FROM users WHERE pending_guest_id = g.id) AS reserved,
        g.expires_at <= unixepoch() AS past_deadline
        FROM guest_spin_claims g
        LEFT JOIN salesmen s ON s.id = g.salesman_id
        WHERE g.claim_token = ?`)
      .bind(claimToken).first<{ status: string; expires_at: number; sales_code: string | null;
        reserved: number; past_deadline: number }>() : null;
  // The public status check must not disclose the owner or the issued reward.
  if (row?.status === 'CLAIMED') return c.json({ claimed: true });
  // Match reclaimExpiredGuestHolds in one read, even before the next cleanup.
  if (row?.status === 'PENDING_AUTH') {
    // An old tab interprets null or a past timestamp as permission to
    // delete the shared reference. Only send it a known-safe deadline.
    if (legacy && (row.reserved || row.past_deadline)) {
      throw new AppError(409, 'GUEST_STATUS_CHANGED', 'Keep the existing trial and sign in with the original phone');
    }
    if (row.reserved) return c.json({ reserved: true, expiresAt: row.expires_at, salesCode: null });
    if (!row.past_deadline) return c.json({ expiresAt: row.expires_at, salesCode: row.sales_code });
    // A verification started before cutoff can still be waiting for its batch.
    // The deadline has passed, but the hold is not irreversibly EXPIRED yet.
    return c.json({ elapsed: true, expiresAt: null, salesCode: null });
  } else if (row?.status !== 'EXPIRED') {
    return c.json({ uncertain: true });
  }
  return c.json({ expiresAt: null, salesCode: null });
}

wheelRoutes.post('/guest-spin', c => guestSpin(c, true));
wheelRoutes.post('/v2/guest-spin', c => guestSpin(c, false));
async function guestSpin(c: Context<AppContextEnv>, existingOnly: boolean) {
  c.header('Cache-Control', 'no-store');
  const body = await c.req.json<{
    preview?: string;
    guestFingerprint: string;
    guestRevision?: number;
    previousClaimToken?: string;
    salesCode?: string;
    refCode?: string;
    utmSource?: string;
  }>();
  if (!existingOnly && (!Number.isSafeInteger(body?.guestRevision) || !(body.guestRevision! > 0))) {
    throw new AppError(409, 'GUEST_CLIENT_UPDATE_REQUIRED', 'Open the latest EVO Club to start a new trial');
  }
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || null;
  const result = await guestTrialSpin(c.env, {
    existingOnly, guestRevision: existingOnly ? undefined : body.guestRevision,
    preview: typeof body.preview==='string' ? body.preview : '',
    guestFingerprint: typeof body.guestFingerprint === 'string' ? body.guestFingerprint : '',
    previousClaimToken: body.previousClaimToken,
    salesCode: body.salesCode,
    refCode: body.refCode,
    utmSource: body.utmSource,
    ip,
  });
  return c.json(result);
}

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
  const result = await spinWheelAuthenticated(c.env, userId, idempotencyKey,
    typeof body.preview==='string' ? body.preview : '', c.get('purchaseTelegramId'));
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
