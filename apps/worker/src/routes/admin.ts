import { reviewReceipt, history } from '../services/club-redemptions.ts';
import { voucherSettings } from '../services/voucher-codes.ts';
import { controls, readPool, publishPool } from '../services/club-pools.ts';
import { readPrizeDrafts, savePrizeDrafts } from '../services/prize-drafts.ts';
import { latestOwnerCode, ownerOtp } from '../lib/staging-otp.ts';
import { getAdminAccess, updateAccess, listGrants, reverseGrant } from '../services/ticket-grants.service.ts';
import { AppError } from '../db/helpers.ts';
import { bindSalesmanTelegram, createSalesman, listAcquisitions, listSalesmen, updateSalesman } from '../services/salesman.service.ts';
import { Hono } from 'hono';
import { requireAdminKey, type AppContextEnv } from '../middleware/auth.ts';
import { telegramStaffLogin } from '../services/telegram-staff.ts';
import { settleMatureCommissions } from '../services/wallet.service.ts';
import { reclaimExpiredGuestHolds } from '../services/wheel.service.ts';

export const adminRoutes = new Hono<AppContextEnv>();

adminRoutes.use('/ticket-grants/*', async (c,next) => {
  c.header('Cache-Control','private, no-store');
  await next();
});
adminRoutes.post('/telegram-login', telegramStaffLogin('telegram-owner'));
adminRoutes.use('*', requireAdminKey);

// Separate from campaign history. A global policy restore must never reopen
// guest admission during a mixed-version cutover.
type GuestGate = {revision:number; paused:number};
adminRoutes.get('/guest-gate', async c => {
  c.header('Cache-Control','private, no-store');
  const row = await c.env.DB.prepare('SELECT revision, paused FROM guest_trial_gate WHERE id=1').first<GuestGate>();
  if (!row || !Number.isSafeInteger(row.revision) || row.revision < 1 || ![0,1].includes(row.paused))
    throw new AppError(503,'GUEST_GATE_UNAVAILABLE','Guest trial gate unavailable');
  return c.json({revision:row.revision, paused:row.paused===1});
});
adminRoutes.put('/guest-gate', async c => {
  c.header('Cache-Control','private, no-store');
  const body = await readObject(c.req);
  const { revision, paused } = body;
  if (Object.keys(body).length!==2 || typeof revision!=='number' || !Number.isSafeInteger(revision) ||
      revision < 1 || revision >= Number.MAX_SAFE_INTEGER || typeof paused!=='boolean')
    throw new AppError(400,'INVALID_GUEST_GATE','Expected a revision and a boolean pause state');
  const row = await c.env.DB.prepare(`UPDATE guest_trial_gate SET paused=?,revision=revision+1
    WHERE id=1 AND revision=? AND paused=? AND (paused=0 OR NOT EXISTS (
      SELECT 1 FROM guest_spin_claims WHERE gate_revision IS NULL AND status='PENDING_AUTH'
    )) RETURNING revision, paused`)
    .bind(Number(paused),revision,Number(!paused)).first<GuestGate>();
  if (!row && !paused && await c.env.DB.prepare(`SELECT 1 FROM guest_trial_gate
    WHERE id=1 AND revision=? AND paused=1 AND EXISTS (
      SELECT 1 FROM guest_spin_claims WHERE gate_revision IS NULL AND status='PENDING_AUTH'
    )`).bind(revision).first()) {
    throw new AppError(409,'GUEST_LEGACY_PENDING','Resolve pending legacy trials before reopening');
  }
  if (!row) throw new AppError(409,'GUEST_GATE_CHANGED','Read the latest guest trial gate before changing it');
  return c.json({revision:row.revision, paused:row.paused===1});
});

adminRoutes.get('/prize-drafts', async c => {
  c.header('Cache-Control', 'private, no-store');
  return c.json(await readPrizeDrafts(c.env.DB));
});
adminRoutes.put('/prize-drafts', async c => {
  c.header('Cache-Control', 'private, no-store');
  return c.json(await savePrizeDrafts(c.env.DB, await c.req.json().catch(() => null)));
});

adminRoutes.get('/club-control', async c => {
  c.header('Cache-Control','no-store');
  return c.json(await controls(c.env.DB));
});
adminRoutes.put('/club-control', async c => c.json(await controls(c.env.DB,await readObject(c.req))));
// A pre-label Worker cannot handle these v2 writes, including restore and stock
// edits that also create a new prize revision. Keep v1 for existing clients.
for (const path of ['/pools/:pool','/pools-v2/:pool'] as const) {
  adminRoutes.put(path, async c =>
    c.json(await publishPool(c.env.DB, c.req.param('pool')!, await readObject(c.req))));
  for (const action of ['restore','stock'] as const) {
    adminRoutes.post(path+'/'+action, async c =>
      c.json(await publishPool(c.env.DB,c.req.param('pool')!,await readObject(c.req),action)));
  }
}
adminRoutes.get('/pools/:pool', async c => {
  c.header('Cache-Control', 'no-store');
  return c.json(await readPool(c.env.DB, c.req.param('pool')));
});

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
adminRoutes.put('/salesmen/:id/telegram', async c => {
  const body = await c.req.json<{telegramUserId?:unknown}>().catch(() => null);
  return c.json(await bindSalesmanTelegram(c.env,c.req.param('id'),body?.telegramUserId));
});
adminRoutes.get('/salesmen/:id/acquisitions', async (c) => c.json(await listAcquisitions(c.env, c.req.param('id'), c.req.query('limit'), c.req.query('offset'))));

async function readObject(req: { json: () => Promise<unknown> }): Promise<Record<string, unknown>> {
  let body: unknown;
  try { body = await req.json(); } catch { throw new AppError(400, 'INVALID_BODY', 'A JSON object is required'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError(400, 'INVALID_BODY', 'A JSON object is required');
  return body as Record<string, unknown>;
}

adminRoutes.get('/salesmen/:id/access', async c => c.json(await getAdminAccess(c.env,c.req.param('id'))));
adminRoutes.put('/salesmen/:id/access', async c => c.json(await updateAccess(c.env,c.req.param('id'),await readObject(c.req))));
adminRoutes.get('/ticket-grants', async c => c.json(await listGrants(c.env,c.req.query('salesmanId'),c.req.query('limit'),c.req.query('offset'),'admin')));
adminRoutes.post('/ticket-grants/:id/reverse', async c =>
  c.json(await reverseGrant(c.env.DB,c.req.param('id'),await readObject(c.req))));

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
