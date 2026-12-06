import { Hono } from 'hono';
import { requireAdminKey, type AppContextEnv } from '../middleware/auth.ts';
import { settleMatureCommissions } from '../services/wallet.service.ts';
import { reclaimExpiredGuestHolds } from '../services/wheel.service.ts';

export const adminRoutes = new Hono<AppContextEnv>();

adminRoutes.use('*', requireAdminKey);

adminRoutes.post('/settle-commissions', async (c) => {
  const result = await settleMatureCommissions(c.env.DB);
  return c.json(result);
});

adminRoutes.post('/reclaim-guest-holds', async (c) => {
  const reclaimed = await reclaimExpiredGuestHolds(c.env.DB);
  return c.json({ reclaimed });
});
