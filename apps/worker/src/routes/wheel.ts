import { Hono } from 'hono';
import { randomId } from '../lib/crypto.ts';
import { requireUserAuth, type AppContextEnv } from '../middleware/auth.ts';
import {
  guestTrialSpin,
  listActivePrizes,
  listUserCoupons,
  spinWheelAuthenticated,
} from '../services/wheel.service.ts';

export const wheelRoutes = new Hono<AppContextEnv>();

wheelRoutes.get('/prizes', async (c) => {
  const prizes = await listActivePrizes(c.env.DB);
  return c.json({
    prizes: prizes.map((p) => ({
      id: p.id,
      code: p.code,
      title: p.title,
      description: p.description,
      prizeType: p.prize_type,
      discountBps: p.discount_bps,
      discountCents: p.discount_cents,
      minSpendCents: p.min_spend_cents,
      ticketBonus: p.ticket_bonus,
      remainingStock:
        p.stock_total === null ? null : Math.max(0, p.stock_total - p.stock_used - p.stock_reserved),
    })),
  });
});

wheelRoutes.post('/guest-spin', async (c) => {
  const body = await c.req.json<{
    guestFingerprint: string;
    refCode?: string;
    utmSource?: string;
  }>();
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || null;
  const result = await guestTrialSpin(c.env, {
    guestFingerprint: body.guestFingerprint || '',
    refCode: body.refCode,
    utmSource: body.utmSource,
    ip,
  });
  return c.json(result);
});

wheelRoutes.post('/spin', requireUserAuth, async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{ idempotencyKey?: string }>().catch(() => ({} as { idempotencyKey?: string }));
  const idempotencyKey =
    c.req.header('idempotency-key') || body.idempotencyKey || randomId('spinreq');
  const result = await spinWheelAuthenticated(c.env, userId, idempotencyKey);
  return c.json(result);
});

wheelRoutes.get('/coupons', requireUserAuth, async (c) => {
  const userId = c.get('userId');
  const coupons = await listUserCoupons(c.env.DB, userId);
  return c.json({ coupons });
});
