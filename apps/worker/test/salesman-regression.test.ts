import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.ts';
import { sendOtpChallenge, verifyOtpAndLogin, loginWithTelegramMiniApp } from '../src/services/auth.service.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

function setup(t: any) {
 const {db,sqlite}=createD1Shim(); t.after(()=>sqlite.close()); const env=createTestEnv(db);
 const request=(path:string, method='GET', body?:unknown, key='test-admin-key')=>app.request('/api/admin'+path,{method,headers:{'Content-Type':'application/json','X-Admin-Key':key},body:body===undefined?undefined:JSON.stringify(body)},env);
 const add=async(code='ALICE')=>{ const r=await request('/salesmen','POST',{name:code,code}); assert.equal(r.status,201); return (await r.json() as any).salesman; };
 const send=async(phone:string,salesCode?:string)=>{sqlite.exec('DELETE FROM rate_limits'); return sendOtpChallenge(env,{phone,salesCode,ip:null,turnstileToken:'mock-pass'});};
 const verify=(challenge:any,extra={})=>verifyOtpAndLogin(env,{challengeId:challenge.challengeId,phone:challenge.phoneE164,code:'123456',...extra});
 const count=()=>sqlite.prepare('SELECT count(*) AS n FROM salesman_acquisitions').get()!.n;
 return {sqlite,env,request,add,send,verify,count};
}

test('owner creates stable links, lists zero counts and protects all endpoints',async t=>{
 const s=setup(t); const a=await s.add(); assert.equal(a.inviteUrl,'http://127.0.0.1:8788/?sales=ALICE'); assert.equal(a.verifiedCount,0);
 assert.equal((await s.request('/salesmen','GET',undefined,'wrong')).status,403);
 assert.equal((await s.request('/salesmen','POST',{name:'x',code:'ALICE'})).status,409);
 assert.equal((await s.request('/salesmen','POST',{name:'',code:'x'})).status,400);
 assert.equal((await s.request('/salesmen/'+a.id,'PUT',{isActive:'false'})).status,400);
 assert.equal((await s.request('/salesmen/'+a.id+'/acquisitions?limit=-1')).status,400);
 assert.equal((await s.request('/salesmen/missing/acquisitions')).status,404);
 const list=await (await s.request('/salesmen')).json() as any; assert.equal(list.salesmen.length,1); assert.equal(list.totalVerified,0);
});

test('new verified phone counts once; verify code tampering and repeat logins cannot reassign',async t=>{
 const s=setup(t); const a=await s.add(); await s.add('BOB'); const ch=await s.send('+14155550111','ALICE');
 await assert.rejects(s.verify(ch,{code:'000000'}),{code:'OTP_INVALID'}); assert.equal(s.count(),0);
 const result=await s.verify(ch,{salesCode:'BOB'}); assert.ok(result.token); assert.equal(s.count(),1);
 await s.verify(await s.send(ch.phoneE164,'BOB')); assert.equal(s.count(),1);
 const data=await (await s.request('/salesmen/'+a.id+'/acquisitions')).json() as any;
 assert.equal(data.total,1); assert.equal(data.acquisitions[0].userId,result.user.id); assert.equal(data.acquisitions[0].maskedPhone,'*******0111'); assert.ok(!JSON.stringify(data).includes(ch.phoneE164));
 const list=await (await s.request('/salesmen')).json() as any; assert.equal(list.totalVerified,1);
 assert.equal(s.sqlite.prepare('SELECT count(*) AS n FROM ledger_entries').get()!.n,0);
});

for(const different of [false,true]) test('concurrent same phone challenges allocate one user and acquisition '+different,async t=>{
 const s=setup(t);await s.add();await s.add('BOB');const first=await s.send('+14155550222','ALICE');const second=await s.send(first.phoneE164,different?'BOB':'ALICE');
 const results=await Promise.all([s.verify(first),s.verify(second)]); assert.equal(results[0].user.id,results[1].user.id); assert.equal(s.count(),1);
 assert.equal(s.sqlite.prepare('SELECT count(*) AS n FROM wallet_accounts WHERE user_id IN (SELECT id FROM users WHERE phone_e164 = ?)').get(first.phoneE164)!.n,1);
});

test('invalid links rejected, disabled challenges login without credit, existing and TG users do not count',async t=>{
 const s=setup(t);const a=await s.add(); await assert.rejects(s.send('+14155550333','UNKNOWN'),{code:'SALESMAN_LINK_INVALID'});
 const ch=await s.send('+14155550333','ALICE'); await s.request('/salesmen/'+a.id,'PUT',{isActive:false});
 const inactive=await s.send('+14155550444','ALICE');
 assert.equal(inactive.salesInactive,true); await s.verify(inactive); await s.verify(ch); assert.equal(s.count(),0);
 await s.request('/salesmen/'+a.id,'PUT',{isActive:true}); await s.verify(await s.send(ch.phoneE164,'ALICE')); assert.equal(s.count(),0);
 await assert.rejects(loginWithTelegramMiniApp(s.env,{mockUserId:'123'}), {code:'TG_PHONE_REQUIRED'}); assert.equal(s.count(),0);
});

test('acquisition failure rolls back account wallet and challenge consumption, retry succeeds',async t=>{
 const s=setup(t);await s.add();const ch=await s.send('+14155550555','ALICE');
 s.sqlite.exec("CREATE TRIGGER fail_acquisition BEFORE INSERT ON salesman_acquisitions BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
 await assert.rejects(s.verify(ch),/injected failure/);assert.equal(s.count(),0);
 assert.equal(s.sqlite.prepare('SELECT count(*) AS n FROM users WHERE phone_e164 = ?').get(ch.phoneE164)!.n,0); assert.equal(s.sqlite.prepare('SELECT count(*) AS n FROM wallet_accounts WHERE user_id IN (SELECT id FROM users WHERE phone_e164 = ?)').get(ch.phoneE164)!.n,0);
 assert.equal(s.sqlite.prepare('SELECT status FROM otp_challenges WHERE id=?').get(ch.challengeId)!.status,'PENDING');
 s.sqlite.exec('DROP TRIGGER fail_acquisition');await s.verify(ch);assert.equal(s.count(),1);
});

test('concurrent successes on one challenge issue only one session and credit',async t=>{
 const s=setup(t);await s.add();const ch=await s.send('+14155550666','ALICE');
 const results=await Promise.allSettled([s.verify(ch),s.verify(ch)]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(s.count(),1);
});

test('HTTP verify ignores injected salesCode and all owner methods require admin key',async t=>{
 const s=setup(t);const a=await s.add();await s.add('BOB');
 for(const [path,method,body] of [['/salesmen','POST',{name:'intruder'}],['/salesmen/'+a.id,'PUT',{isActive:false}],['/salesmen/'+a.id+'/acquisitions','GET',undefined]] as const) {
  assert.equal((await s.request(path,method,body,'')).status,403);
 }
 const send=await app.request('/api/auth/otp/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone:'+14155550777',turnstileToken:'mock-pass',salesCode:'ALICE'})},s.env);
 assert.equal(send.status,200);const ch=await send.json() as any;
 const verify=await app.request('/api/auth/otp/verify',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({challengeId:ch.challengeId,phone:ch.phoneE164,code:'123456',salesCode:'BOB'})},s.env);
 assert.equal(verify.status,200);assert.equal(s.sqlite.prepare('SELECT salesman_id FROM salesman_acquisitions').get()!.salesman_id,a.id);
});

test('autogenerated codes and invalid URL configuration',async t=>{
 const s=setup(t);const response=await s.request('/salesmen','POST',{name:'Automatic'});assert.equal(response.status,201);assert.match((await response.json() as any).salesman.code,/^[A-Z0-9_-]{3,32}$/);
 s.env.WEBAPP_PUBLIC_URL='javascript:alert(1)';assert.equal((await s.request('/salesmen','POST',{name:'Bad URL'})).status,500);
 assert.equal(s.sqlite.prepare('SELECT count(*) AS n FROM salesmen').get()!.n,1);
});

test('a phone acquisition survives optional Telegram login and later scans for another salesman', async t => {
 const s = setup(t);
 const seller = await s.add('DAVID');
 await s.add('JASON');
 const phone = '+60123456001';
 const member = await s.verify(await s.send(phone, 'DAVID'));
 const bind = await app.request('/api/auth/telegram/bind', {
   method: 'POST', headers: { Authorization: 'Bearer ' + member.token },
   body: JSON.stringify({ mockUserId: '99001' }),
 }, s.env);
 assert.equal(bind.status, 200);
 const tg = await loginWithTelegramMiniApp(s.env, { mockUserId: '99001' });
 assert.equal(tg.user.id, member.user.id);
 assert.equal(tg.user.spinTickets, member.user.spinTickets);
 await s.verify(await s.send(phone, 'JASON'));
 assert.equal(s.count(), 1);
 assert.equal(s.sqlite.prepare('SELECT salesman_id FROM salesman_acquisitions').get()!.salesman_id, seller.id);
});
