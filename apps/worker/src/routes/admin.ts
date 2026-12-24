import { reviewReceipt, history } from '../services/club-redemptions.ts';
import { voucherSettings } from '../services/voucher-codes.ts';
import { controls, readPool, publishPool } from '../services/club-pools.ts';
import { latestOwnerCode, ownerOtp } from '../lib/staging-otp.ts';
import { getAccess, presentAccess, updateAccess, listGrants } from '../services/ticket-grants.service.ts';
import { AppError } from '../db/helpers.ts';
import { createSalesman, listAcquisitions, listSalesmen, updateSalesman } from '../services/salesman.service.ts';
import { Hono } from 'hono';
import { requireAdminKey, type AppContextEnv } from '../middleware/auth.ts';
import { settleMatureCommissions } from '../services/wallet.service.ts';
import { reclaimExpiredGuestHolds } from '../services/wheel.service.ts';

export const adminRoutes = new Hono<AppContextEnv>();

adminRoutes.use('*', requireAdminKey);

adminRoutes.get('/club-control', async c => {
  c.header('Cache-Control','no-store');
  return c.json(await controls(c.env.DB));
});
adminRoutes.put('/club-control', async c => c.json(await controls(c.env.DB,await readObject(c.req))));
for (const action of ['restore','stock'] as const) {
  adminRoutes.post('/pools/:pool/'+action, async c =>
    c.json(await publishPool(c.env.DB,c.req.param('pool')!,await readObject(c.req),action)));
}
adminRoutes.get('/pools/:pool', async c => {
  c.header('Cache-Control', 'no-store');
  return c.json(await readPool(c.env.DB, c.req.param('pool')));
});
adminRoutes.put('/pools/:pool', async c =>
  c.json(await publishPool(c.env.DB, c.req.param('pool'), await readObject(c.req))));

adminRoutes.post('/staging-otp', async c => {
  c.header('Cache-Control', 'no-store');
  if (c.env.APP_ENV !== 'staging' || c.env.SMS_PROVIDER !== ownerOtp) {
    throw new AppError(404, 'NOT_FOUND', 'Not found');
  }
  return c.json(await latestOwnerCode(c.env, (await readObject(c.req)).phone));
});

adminRoutes.post('/settle-commissions', async (c) => {
  const result = await settleMatureCommissions(c.env.DB);
  return c.json(result);
});

adminRoutes.post('/reclaim-guest-holds', async (c) => {
  const reclaimed = await reclaimExpiredGuestHolds(c.env.DB);
  return c.json({ reclaimed });
});

// Owner-only acquisition reporting; salesmen are separate from redemption agents.
adminRoutes.get('/salesmen', async (c) => c.json(await listSalesmen(c.env)));
adminRoutes.post('/salesmen', async (c) => c.json(await createSalesman(c.env, await readObject(c.req)), 201));
adminRoutes.put('/salesmen/:id', async (c) => c.json(await updateSalesman(c.env, c.req.param('id'), await readObject(c.req))));
adminRoutes.get('/salesmen/:id/acquisitions', async (c) => c.json(await listAcquisitions(c.env, c.req.param('id'), c.req.query('limit'), c.req.query('offset'))));

async function readObject(req: { json: () => Promise<unknown> }): Promise<Record<string, unknown>> {
  let body: unknown;
  try { body = await req.json(); } catch { throw new AppError(400, 'INVALID_BODY', 'A JSON object is required'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError(400, 'INVALID_BODY', 'A JSON object is required');
  return body as Record<string, unknown>;
}

adminRoutes.get('/salesmen/:id/access', async c => c.json({salesman:presentAccess(await getAccess(c.env,c.req.param('id')))}));
adminRoutes.put('/salesmen/:id/access', async c => c.json(await updateAccess(c.env,c.req.param('id'),await readObject(c.req))));
adminRoutes.get('/ticket-grants', async c => c.json(await listGrants(c.env,c.req.query('salesmanId'),c.req.query('limit'),c.req.query('offset'))));

adminRoutes.get('/voucher-settings', async c => {
  c.header('Cache-Control','private, no-store');
  return c.json(await voucherSettings(c.env.DB));
});
adminRoutes.put('/voucher-settings', async c =>
  c.json(await voucherSettings(c.env.DB,await readObject(c.req))));

adminRoutes.get('/club-redemptions',async c=>{
  c.header('Cache-Control','private, no-store');
  return c.json(await history(c.env.DB,c.req.query('salesmanId'),c.req.query()));
});
adminRoutes.put('/club-redemptions/:id',async c=>
  c.json(await reviewReceipt(c.env.DB,c.req.param('id'),await readObject(c.req))));
