import { lockVoucher, confirmVoucher, history } from '../services/club-redemptions.ts';
import { Hono } from 'hono';
import { AppError } from '../db/helpers.ts';
import { verifyJwt } from '../lib/crypto.ts';
import type { AppContextEnv } from '../middleware/auth.ts';
import { telegramStaffLogin } from '../services/telegram-staff.ts';
import { admitRate, createGrant, findCustomer, getAccess, listGrants, loginSalesman, presentAccess } from '../services/ticket-grants.service.ts';

export const salesmanRoutes=new Hono<AppContextEnv>();
async function readObject(req:{json:()=>Promise<unknown>}) {
 let value:unknown;try{value=await req.json();}catch{throw new AppError(400,'INVALID_BODY','A JSON object is required');}
 if(!value||typeof value!=='object'||Array.isArray(value))throw new AppError(400,'INVALID_BODY','A JSON object is required');return value as Record<string,unknown>;
}
salesmanRoutes.post('/login',async c=>c.json(await loginSalesman(c.env,await readObject(c.req),c.req.header('CF-Connecting-IP')||'unknown')));
salesmanRoutes.post('/telegram-login', telegramStaffLogin('telegram-salesman'));
salesmanRoutes.use('*',async(c,next)=>{
 c.header('Cache-Control','private, no-store');
 const token=c.req.header('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
 const claims=token?await verifyJwt(token,c.env.JWT_SECRET):null;
 const telegram=claims?.role==='telegram-salesman';
 if(!claims||(!telegram&&claims.role!=='salesman')||!Number.isSafeInteger(claims.salesmanVersion))throw new AppError(401,'INVALID_SALESMAN_TOKEN','Salesman session required');
 const row=await getAccess(c.env,claims.sub,telegram?'admin':'salesman');
 const authorized=telegram ? !!claims.staffTelegramId && row.telegram_user_id===claims.staffTelegramId : !!row.password_hash;
 if(row.is_active!==1||!authorized||row.token_version!==claims.salesmanVersion)throw new AppError(401,'INVALID_SALESMAN_TOKEN','Session expired or invalid');
 c.set('salesmanId',row.id);c.set('salesmanVersion',claims.salesmanVersion!);await next();
});
salesmanRoutes.get('/me',async c=>c.json({salesman:presentAccess(await getAccess(c.env,c.get('salesmanId')))}));
salesmanRoutes.post('/customer',async c=>{
 await admitRate(c.env,'sales-customer:'+c.get('salesmanId'),30,60);
 const user=await findCustomer(c.env,(await readObject(c.req)).memberCode);return c.json({customer:{memberCode:user.memberCode,maskedPhone:user.maskedPhone}});
});
salesmanRoutes.post('/grants',async c=>c.json(await createGrant(c.env,c.get('salesmanId'),c.get('salesmanVersion'),await readObject(c.req),c.req.header('Idempotency-Key'))));
salesmanRoutes.get('/grants',async c=>c.json(await listGrants(c.env,c.get('salesmanId'),c.req.query('limit'),c.req.query('offset'))));

salesmanRoutes.post('/redemptions/lock',async c=>{
  c.header('Cache-Control','private, no-store');
  return c.json(await lockVoucher(c.env,c.get('salesmanId'),c.get('salesmanVersion'),await readObject(c.req)));
});
salesmanRoutes.post('/redemptions/:id/release',async c=>{
  await c.env.DB.prepare('DELETE FROM club_locks WHERE id=? AND salesman_id=? AND token_version=?')
    .bind(c.req.param('id'),c.get('salesmanId'),c.get('salesmanVersion')).run();
  return c.json({ok:true});
});
salesmanRoutes.post('/redemptions/:id/confirm',async c=>
  c.json(await confirmVoucher(c.env,c.get('salesmanId'),c.get('salesmanVersion'),c.req.param('id'),await readObject(c.req))));
salesmanRoutes.get('/redemptions',async c=>{
  c.header('Cache-Control','private, no-store');
  return c.json(await history(c.env.DB,c.get('salesmanId'),c.req.query()));
});
