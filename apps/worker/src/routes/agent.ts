import { Hono } from 'hono';
import { AppError } from '../db/helpers.ts';
import { randomId } from '../lib/crypto.ts';
import { requireAgentAuth, type AppContextEnv } from '../middleware/auth.ts';
import {
  listAgentRecentRedemptions,
  loginAgent,
  previewCouponForAgent,
  redeemCouponAndAccrueCommission,
} from '../services/agent.service.ts';

export const agentRoutes = new Hono<AppContextEnv>();

agentRoutes.post('/login', async (c) => {
  const body = await c.req.json<{ agentCode: string; pin: string }>();
  const result = await loginAgent(c.env, {
    agentCode: body.agentCode || '',
    pin: body.pin || '',
  });
  return c.json(result);
});

agentRoutes.get('/me', requireAgentAuth, async (c) => {
  const agentId = c.get('agentId');
  const agent = await c.env.DB.prepare(
    'SELECT id, agent_code, name, store_name FROM agents WHERE id = ?'
  )
    .bind(agentId)
    .first();
  if (!agent) throw new AppError(404, 'AGENT_NOT_FOUND', 'Agent not found');
  return c.json({ agent });
});

agentRoutes.get('/coupons/:code', requireAgentAuth, async (c) => {
  const code = c.req.param('code');
  const coupon = await previewCouponForAgent(c.env.DB, code);
  return c.json({ coupon });
});

agentRoutes.post('/redeem', requireAgentAuth, async (c) => {
  const agentId = c.get('agentId');
  const body = await c.req.json<{
    couponCode: string;
    dealAmountCents: number;
    idempotencyKey?: string;
    notes?: string;
  }>();
  const idempotencyKey =
    c.req.header('idempotency-key') || body.idempotencyKey || randomId('rdmreq');

  const result = await redeemCouponAndAccrueCommission(c.env, {
    agentId,
    couponCode: body.couponCode || '',
    dealAmountCents: Number(body.dealAmountCents),
    idempotencyKey,
    notes: body.notes,
  });
  return c.json(result);
});

agentRoutes.get('/redemptions', requireAgentAuth, async (c) => {
  const agentId = c.get('agentId');
  const redemptions = await listAgentRecentRedemptions(c.env.DB, agentId);
  return c.json({ redemptions });
});
