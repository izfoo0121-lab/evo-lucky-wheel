import { Hono } from 'hono';
import { randomId } from '../lib/crypto.ts';
import { requireUserAuth, type AppContextEnv } from '../middleware/auth.ts';
import { getWalletSummary, requestWithdrawal } from '../services/wallet.service.ts';

export const walletRoutes = new Hono<AppContextEnv>();

walletRoutes.get('/', requireUserAuth, async (c) => {
  const userId = c.get('userId');
  const summary = await getWalletSummary(c.env.DB, userId);
  return c.json(summary);
});

walletRoutes.post('/withdraw', requireUserAuth, async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{
    amountCents: number;
    payoutChannel: string;
    payoutAccount: string;
    idempotencyKey?: string;
  }>();
  const idempotencyKey =
    c.req.header('idempotency-key') || body.idempotencyKey || randomId('wdlreq');
  const result = await requestWithdrawal(c.env.DB, userId, {
    amountCents: Number(body.amountCents),
    payoutChannel: body.payoutChannel || '',
    payoutAccount: body.payoutAccount || '',
    idempotencyKey,
  });
  return c.json(result);
});
