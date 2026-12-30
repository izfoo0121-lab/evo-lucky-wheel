import assert from 'node:assert/strict';
import test from 'node:test';
import { app } from '../src/index.ts';
import { signJwt } from '../src/lib/crypto.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';
import { createSalesmanFlow } from '../../web/public/js/salesman-flow.js';

const password='correct-test-password';
function setup(t:any) {
 const {db,sqlite}=createD1Shim();t.after(()=>sqlite.close());const env=createTestEnv(db);
 const req=(path:string,method='GET',body?:unknown,token='',key='')=>app.request('/api'+path,{method,headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,'X-Admin-Key':path.startsWith('/admin')?'test-admin-key':'','Idempotency-Key':key},body:body===undefined?undefined:JSON.stringify(body)},env);
 const add=async(code='ALICE',dailyLimit=10,totalLimit=20)=>{const r:any=await (await req('/admin/salesmen','POST',{code,name:code})).json();const id=r.salesman.id;assert.equal((await req(`/admin/salesmen/${id}/access`,'PUT',{dailyLimit,totalLimit,password})).status,200);const login:any=await (await req('/salesman/login','POST',{code,password})).json();assert.ok(login.token);return {id,token:login.token};};
 sqlite.prepare("INSERT INTO users(id,phone_e164,display_name,referral_code,spin_tickets,status,created_at,updated_at) VALUES('customer','+14155550123','Customer','MEMBER01',0,'ACTIVE',1,1)").run();
 const body={memberCode:'MEMBER01',saleReference:'INV-001',purchaseQuantity:3};
 return {sqlite,env,req,add,body};
}
test('seller recovers a committed grant after the first receipt reported another invoice',async t=>{
 const s=setup(t);
 const seller=await s.add('ALICE',1,1);
 const keys:string[]=[];
 const flow=createSalesmanFlow({key:()=>'fixture-request-'+keys.length,api:async(path:string,options:any)=>{
   const key=options.headers?.['Idempotency-Key'];
   const result=await s.req(path.slice(4),options.method,options.body,options.token,key);
   assert.equal(result.status,200);
   const data:any=await result.json();
   if(path.endsWith('/grants')){
     keys.push(key);
     if(keys.length===1) return {...data,grant:{...data.grant,saleReference:'INV-OTHER'}};
   }
   return data;
 }});
 await flow.login('ALICE',password);
 await assert.rejects(flow.grant(s.body),/回执/);
 assert.equal(flow.state.receipt,null);
 assert.throws(()=>flow.newPurchase(),/尚未确认/);
 const saved=s.sqlite.prepare('SELECT id FROM ticket_grants').all();
 assert.equal(saved.length,1);
 const confirmed=await flow.grant({...s.body,saleReference:'MUST-NOT-REPLACE'});
 assert.equal(confirmed.replayed,true);
 assert.deepEqual(keys,['fixture-request-0','fixture-request-0']);
 assert.equal(flow.state.receipt.id,saved[0]!.id);
 assert.equal(flow.state.receipt.salesmanId,seller.id);
 assert.equal(flow.state.receipt.saleReference,s.body.saleReference);
 assert.equal(flow.state.pending,null);
 assert.deepEqual(s.sqlite.prepare('SELECT id FROM ticket_grants').all(),saved);
 assert.equal(s.sqlite.prepare("SELECT spin_tickets FROM users WHERE id='customer'").get()!.spin_tickets,1);
 assert.equal(s.sqlite.prepare('SELECT count(*) n FROM salesman_acquisitions').get()!.n,0);
});
test('grants are atomic, masked, replay scoped and do not affect acquisitions',async t=>{
 const s=setup(t),a=await s.add(),b=await s.add('BOB');
 const responses=await Promise.all([s.req('/salesman/grants','POST',s.body,a.token,'request-001'),s.req('/salesman/grants','POST',s.body,a.token,'request-001')]);assert.deepEqual(responses.map(r=>r.status),[200,200]);
 const data:any=await responses[0]!.json();assert.equal(data.grant.tickets,1);assert.ok(!JSON.stringify(data).includes('+14155550123'));
 assert.equal(s.sqlite.prepare("SELECT spin_tickets FROM users WHERE id='customer'").get()!.spin_tickets,1);
 assert.equal(s.sqlite.prepare('SELECT count(*) n FROM salesman_acquisitions').get()!.n,0);
 for(const [body,token,key] of [[{...s.body,purchaseQuantity:4},a.token,'request-001'],[s.body,b.token,'request-001'],[s.body,a.token,'request-002']] as const) assert.equal((await s.req('/salesman/grants','POST',body,token,key)).status,409);
 assert.equal((await (await s.req('/salesman/grants','GET',undefined,b.token)).json() as any).total,0);
 assert.equal((await (await s.req('/admin/ticket-grants?salesmanId='+a.id)).json() as any).total,1);
});
test('concurrent final quota and failed ticket write leave no partial grants',async t=>{
 const s=setup(t),a=await s.add('ALICE',1,1);
 s.sqlite.exec("CREATE TRIGGER fail_ticket BEFORE UPDATE OF spin_tickets ON users BEGIN SELECT RAISE(ABORT,'injected ticket failure'); END");
 assert.equal((await s.req('/salesman/grants','POST',s.body,a.token,'request-001')).status,500);assert.equal(s.sqlite.prepare('SELECT count(*) n FROM ticket_grants').get()!.n,0);
 s.sqlite.exec('DROP TRIGGER fail_ticket');
 const rs=await Promise.all([1,2,3].map(n=>s.req('/salesman/grants','POST',{...s.body,saleReference:'INV-00'+n},a.token,'request-00'+n)));assert.deepEqual(rs.map(r=>r.status).sort(),[200,409,409]);
 assert.equal(s.sqlite.prepare("SELECT spin_tickets FROM users WHERE id='customer'").get()!.spin_tickets,1);
});
test('password reset and disable revoke; roles isolated; zero quotas and invalid customer rejected',async t=>{
 const s=setup(t),a=await s.add('ALICE',0,0);
 assert.equal((await s.req('/salesman/grants','POST',s.body,a.token,'request-001')).status,409);
 for(const role of ['user','agent'] as const) {const token=await signJwt({sub:a.id,role},s.env.JWT_SECRET);assert.equal((await s.req('/salesman/me','GET',undefined,token)).status,401);}
 assert.equal((await s.req('/wheel/spin','POST',{},a.token)).status,401);
 assert.equal((await s.req(`/admin/salesmen/${a.id}/access`,'PUT',{dailyLimit:5,totalLimit:10,password:'replacement-password'})).status,200);
 assert.equal((await s.req('/salesman/me','GET',undefined,a.token)).status,401);
 const login:any=await (await s.req('/salesman/login','POST',{code:'ALICE',password:'replacement-password'})).json();
 s.sqlite.exec("UPDATE users SET status='SUSPENDED' WHERE id='customer'");assert.equal((await s.req('/salesman/grants','POST',s.body,login.token,'request-001')).status,404);
 s.sqlite.exec("UPDATE users SET status='ACTIVE',phone_e164=NULL WHERE id='customer'");assert.equal((await s.req('/salesman/customer','POST',{memberCode:'MEMBER01'},login.token)).status,404);
 await s.req('/admin/salesmen/'+a.id,'PUT',{isActive:false});await s.req('/admin/salesmen/'+a.id,'PUT',{isActive:true});assert.equal((await s.req('/salesman/me','GET',undefined,login.token)).status,401);
 const access:any=await (await s.req(`/admin/salesmen/${a.id}/access`)).json();assert.equal(access.salesman.passwordConfigured,true);for(const field of ['password','password_hash','password_salt','token_version'])assert.ok(!Object.hasOwn(access.salesman,field));
});
test('login rate limit admission is atomic and owner input validated',async t=>{
 const s=setup(t),a=await s.add();s.sqlite.exec('DELETE FROM rate_limits');
 const rs=await Promise.all(Array.from({length:12},()=>s.req('/salesman/login','POST',{code:'ALICE',password:'wrong-password'})));assert.equal(rs.filter(r=>r.status===429).length,7);assert.equal(rs.filter(r=>r.status===401).length,5);
 assert.equal((await s.req(`/admin/salesmen/${a.id}/access`,'PUT',{dailyLimit:-1,totalLimit:1})).status,400);
 assert.equal((await s.req(`/admin/salesmen/${a.id}/access`,'PUT',{dailyLimit:1,totalLimit:1,password:'short'})).status,400);
});

test('no default access, separate daily/lifetime limits, Singapore rollover and immutable records',async t=>{
 const s=setup(t);const initial:any=await (await s.req('/admin/salesmen','POST',{code:'UNSET',name:'Unset'})).json();
 const access:any=await (await s.req('/admin/salesmen/'+initial.salesman.id+'/access')).json();assert.equal(access.salesman.dailyLimit,0);assert.equal(access.salesman.totalLimit,0);assert.equal(access.salesman.loginEnabled,false);
 assert.equal((await s.req('/salesman/login','POST',{code:'UNSET',password})).status,401);
 const a=await s.add('ALICE',1,2);
 const {singaporeDay}=await import('../src/services/ticket-grants.service.ts');assert.equal(singaporeDay(Date.parse('2026-12-06T15:59:59Z')/1000),'2026-12-06');assert.equal(singaporeDay(Date.parse('2026-12-06T16:00:00Z')/1000),'2026-12-07');
 const yesterday=Math.floor(Date.now()/1000)-86400;
 s.sqlite.prepare("INSERT INTO ticket_grants(id,request_key,salesman_id,token_version,user_id,member_code,masked_phone,sale_reference,purchase_quantity,created_at,singapore_day) VALUES('historic','historic-request',?,1,'customer','MEMBER01','*******0123','HISTORIC',1,?,?)").run(a.id,yesterday,singaporeDay(yesterday));
 assert.equal((await s.req('/salesman/grants','POST',s.body,a.token,'request-001')).status,200);
 assert.equal((await s.req('/salesman/grants','POST',s.body,a.token,'request-001')).status,200);
 await s.req('/admin/salesmen/'+a.id+'/access','PUT',{dailyLimit:50,totalLimit:2});
 assert.equal((await s.req('/salesman/grants','POST',{...s.body,saleReference:'NEXT-ONE'},a.token,'request-002')).status,409);
 const me:any=await (await s.req('/salesman/me','GET',undefined,a.token)).json();assert.equal(me.salesman.dailyUsed,1);assert.equal(me.salesman.totalUsed,2);assert.equal(me.salesman.remainingTotal,0);
 assert.throws(()=>s.sqlite.prepare("DELETE FROM ticket_grants WHERE id='historic'").run(),/GRANT_IMMUTABLE/);
 assert.throws(()=>s.sqlite.prepare("UPDATE ticket_grants SET purchase_quantity=2 WHERE id='historic'").run(),/GRANT_IMMUTABLE/);
});
test('customer lookup throttles, owner endpoints reject salesman/user/agent tokens and input errors',async t=>{
 const s=setup(t),a=await s.add();
 const lookup=await s.req('/salesman/customer','POST',{memberCode:' member01 '},a.token);assert.deepEqual(await lookup.json(),{customer:{memberCode:'MEMBER01',maskedPhone:'*******0123'}});
 const rs=await Promise.all(Array.from({length:31},()=>s.req('/salesman/customer','POST',{memberCode:'MEMBER01'},a.token)));assert.equal(rs.filter(r=>r.status===429).length,2);
 for(const role of ['salesman','user','agent'] as const){const token=await signJwt({sub:a.id,role,salesmanVersion:1},s.env.JWT_SECRET);for(const path of ['/api/admin/ticket-grants','/api/admin/salesmen/'+a.id+'/access'])assert.equal((await app.request(path,{headers:{Authorization:'Bearer '+token}},s.env)).status,403);}
 for(const body of [{...s.body,purchaseQuantity:1.5},{...s.body,saleReference:''},{...s.body,memberCode:''}])assert.equal((await s.req('/salesman/grants','POST',body,a.token,'request-001')).status,400);
 assert.equal((await s.req('/salesman/grants?limit=0','GET',undefined,a.token)).status,400);
 const row=s.sqlite.prepare('SELECT password_hash,password_salt FROM salesman_access WHERE salesman_id=?').get(a.id)!;assert.notEqual(row.password_hash,password);assert.ok(row.password_salt);
});
test('stale grant session cannot write after owner reset even if middleware already admitted it',async t=>{
 const s=setup(t),a=await s.add();const {createGrant}=await import('../src/services/ticket-grants.service.ts');
 await s.req('/admin/salesmen/'+a.id+'/access','PUT',{dailyLimit:10,totalLimit:20,password:'another-good-password'});
 await assert.rejects(createGrant(s.env,a.id,1,s.body,'request-001'),{code:'INVALID_SALESMAN_TOKEN'});
 assert.equal(s.sqlite.prepare('SELECT count(*) n FROM ticket_grants').get()!.n,0);
});

test('disabled salesman quota-only edits preserve password and revocation while exposing configuration separately', async t => {
 const s=setup(t),a=await s.add();
 const unset:any=await (await s.req('/admin/salesmen','POST',{code:'UNCONFIGURED',name:'Unset'})).json();
 const unsetAccess:any=await (await s.req('/admin/salesmen/'+unset.salesman.id+'/access')).json();
 assert.equal(unsetAccess.salesman.passwordConfigured,false);
 await s.req('/admin/salesmen/'+a.id,'PUT',{isActive:false});
 const before=s.sqlite.prepare('SELECT password_hash,password_salt,token_version FROM salesman_access WHERE salesman_id=?').get(a.id)!;
 const response=await s.req('/admin/salesmen/'+a.id+'/access','PUT',{dailyLimit:4,totalLimit:30});
 assert.equal(response.status,200);
 const result:any=await response.json();
 assert.equal(result.salesman.passwordConfigured,true);assert.equal(result.salesman.loginEnabled,false);
 assert.equal(result.salesman.dailyLimit,4);assert.equal(result.salesman.totalLimit,30);
 assert.deepEqual(s.sqlite.prepare('SELECT password_hash,password_salt,token_version FROM salesman_access WHERE salesman_id=?').get(a.id),before);
 assert.equal((await s.req('/salesman/me','GET',undefined,a.token)).status,401);
 assert.equal((await s.req('/salesman/login','POST',{code:'ALICE',password})).status,401);
 assert.ok(!JSON.stringify(result).includes(String(before.password_hash)));assert.ok(!JSON.stringify(result).includes(String(before.password_salt)));
 await s.req('/admin/salesmen/'+a.id,'PUT',{isActive:true});
 assert.equal((await s.req('/salesman/me','GET',undefined,a.token)).status,401);
 assert.equal((await s.req('/salesman/login','POST',{code:'ALICE',password})).status,200);
});

async function checkout(t:Parameters<typeof setup>[0]){
 const s=setup(t),a=await s.add(),b=await s.add('BOB');
 const token=await signJwt({sub:'customer',role:'user'},s.env.JWT_SECRET);
 s.sqlite.exec(`INSERT INTO coupons(id,code,prize_id,title,user_id,discount_cents,expires_at,created_at)
   VALUES('first','TEST1','club_0_0','Club','customer',200,unixepoch()+900,unixepoch()),
   ('next','TEST2','club_0_0','Club','customer',100,unixepoch()+900,unixepoch());
   UPDATE coupon_terms SET min_units=2 WHERE coupon_id='first';`);
 const issue=async(id='first')=>await (await s.req('/wheel/coupons/'+id+'/code','POST',{},token)).json() as any;
 const pair=await issue();
 assert.ok(pair.qr);
 const base='/salesman/redemptions';
 const lock=(code=pair.qr,seller=a.token,memberCode='MEMBER01')=>s.req(base+'/lock','POST',{code,memberCode},seller);
 const input={...s.body,quantity:3,amountCents:5100,stacked:false,confirmed:true};
 const confirm=(id:string,body:object=input,seller=a.token)=>s.req(base+'/'+id+'/confirm','POST',body,seller);
 const count=()=>s.sqlite.prepare('SELECT count(*) n FROM club_redemptions').get()!.n;
 return {...s,token,a,b,pair,base,issue,lock,input,confirm,count};
}

test('QR and PIN compete for one lock, one atomic redemption and a scoped replay',async t=>{
 const s=await checkout(t);
 assert.equal((await s.lock(s.pair.pin,s.a.token,'OTHER')).status,409);
 assert.equal((await s.lock(s.pair.pin,s.a.token,'')).status,400);
 assert.equal((await s.lock(s.pair.qr,s.token)).status,401);
 const results=await Promise.all([s.lock(),s.lock(s.pair.pin,s.b.token)]);
 assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 const winner=results[0]!.ok?s.a:s.b,other=winner===s.a?s.b:s.a;
 const {lock}=await results.find(r=>r.ok)!.json() as any;
 assert.equal(lock.min_units,2);
 assert.equal(lock.phone_tail,'0123');
 assert.equal((await (await s.lock(s.pair.pin,winner.token)).json() as any).lock.id,lock.id);
 await s.req(s.base+'/'+lock.id+'/release','POST',{},other.token);
 assert.equal((await s.confirm(lock.id,s.input,other.token)).status,409);
 for(const changes of [{quantity:1},{stacked:true},{amountCents:199},{confirmed:false},{quantity:1.2},{memberCode:'OTHER'}])
   assert.equal((await s.confirm(lock.id,{...s.input,...changes},winner.token)).status,400);
 assert.equal(s.count(),0);
 const receipts=await Promise.all([1,2].map(async()=>await (await s.confirm(lock.id,s.input,winner.token)).json() as any));
 assert.deepEqual(receipts.map(r=>r.replayed).sort(),[false,true]);
 assert.equal(receipts[0].receipt.discount_cents,200);
 assert.equal((await s.confirm(lock.id,{...s.input,quantity:4},winner.token)).status,409);
 assert.equal((await s.lock()).status,409);
 const path='/wheel/codes/'+s.pair.id;
 for(const r of [await s.req(path,'GET',undefined,s.token),await s.req(path+'/cancel','POST',{},s.token)]){
   assert.equal(r.status,409);
   assert.equal((await r.json() as any).error.code,'VOUCHER_REDEEMED');
 }
 const stranger=await signJwt({sub:'user_demo_ref',role:'user'},s.env.JWT_SECRET);
 assert.equal((await (await s.req(path,'GET',undefined,stranger)).json() as any).error.code,'VOUCHER_UNAVAILABLE');
 assert.equal(s.count(),1);
 assert.equal(s.sqlite.prepare("SELECT status FROM coupons WHERE id='first'").get()!.status,'REDEEMED');
 assert.equal((await (await s.req(s.base,'GET',undefined,other.token)).json() as any).total,0);
 assert.equal(s.sqlite.prepare('SELECT count(*) n FROM ticket_grants').get()!.n,0);
 assert.equal(s.sqlite.prepare('SELECT count(*) n FROM salesman_acquisitions').get()!.n,0);
});

test('expired, released, rotated, cancelled and paused locks cannot spend',async t=>{
 const s=await checkout(t);
 for(const kind of ['expiry','release','rotation','cancel','pause']){
   const code=await s.issue();
   const {lock}=await (await s.lock(code.qr)).json() as any;
   if(kind==='expiry')s.sqlite.exec('UPDATE club_locks SET expires_at=unixepoch()');
   if(kind==='release')await s.req(s.base+'/'+lock.id+'/release','POST',{},s.a.token);
   if(kind==='rotation')await s.issue();
   if(kind==='cancel')await s.req('/wheel/codes/'+code.id+'/cancel','POST',{},s.token);
   if(kind==='pause')await s.req('/admin/voucher-settings','PUT',{enabled:false,revision:1,ttl:100});
   assert.equal((await s.confirm(lock.id)).status,409);
 }
 assert.equal(s.count(),0);
});

test('invoice identity agrees with grants in both directions, one voucher per invoice, review is admin-only',async t=>{
 const s=await checkout(t);
 const grant=(q:number,ref:string,key:string)=>s.req('/salesman/grants','POST',{...s.body,purchaseQuantity:q,saleReference:ref},s.a.token,key);
 const {lock}=await (await s.lock()).json() as any;
 assert.equal((await s.confirm(lock.id)).status,200);
 assert.equal((await grant(4,'INV-001','grant-wrong')).status,409);
 assert.equal((await grant(3,'INV-001','grant-right')).status,200);
 const other=await s.issue('next');
 const second=(await (await s.lock(other.pin)).json() as any).lock;
 assert.equal((await s.confirm(second.id,{...s.input,saleReference:' inv-001 '})).status,409);
 assert.equal((await grant(4,'INV-002','grant-next')).status,200);
 assert.equal((await s.confirm(second.id,{...s.input,saleReference:'INV-002'})).status,409);
 assert.equal((await s.confirm(second.id,{...s.input,saleReference:'INV-002',quantity:4})).status,200);
 const path='/admin/club-redemptions';
 const body={previous:'PENDING',decision:'MATCHED',revision:0};
 for(const method of ['GET','PUT']){
   const r=await app.request('/api'+path+(method==='PUT'?'/'+lock.id:''),{method,headers:{Authorization:'Bearer '+s.a.token}},s.env);
   assert.equal(r.status,403);
 }
 assert.equal((await s.req(path+'/'+lock.id,'PUT',body)).status,200);
 assert.equal((await s.req(path+'/'+lock.id,'PUT',{...body,decision:'FLAGGED'})).status,409);
 const data=await (await s.req(path+'?review=MATCHED&invoice=inv-001')).json() as any;
 assert.equal(data.total,1);assert.equal(data.discount,200);
 assert.equal(s.sqlite.prepare('SELECT count(*) n FROM club_review_log').get()!.n,1);
 assert.equal((await s.req(path+'/'+lock.id,'PUT',{previous:'MATCHED',decision:'PENDING',revision:1})).status,200);
 assert.equal((await s.req(path+'/'+lock.id,'PUT',body)).status,409);
 assert.equal(s.count(),2);
});

test('failed settlement rolls back and disabled salesman loses the lock',async t=>{
 const s=await checkout(t);
 const {lock}=await (await s.lock()).json() as any;
 s.sqlite.exec("CREATE TRIGGER rollback_club BEFORE UPDATE OF status ON coupons BEGIN SELECT RAISE(ABORT,'test rollback'); END");
 assert.equal((await s.confirm(lock.id)).status,500);
 assert.equal(s.count(),0);
 s.sqlite.exec("DROP TRIGGER rollback_club; UPDATE salesmen SET is_active=0 WHERE code='ALICE'");
 assert.equal((await s.confirm(lock.id)).status,401);
 assert.equal((await s.lock(s.pair.pin,s.b.token)).status,200);
});

test('different vouchers racing on one invoice spend only one, and a second invoice can use the other',async t=>{
 const s=await checkout(t);
 const pair=await s.issue('next');
 const ids=await Promise.all([s.pair,pair].map(async p=>(await (await s.lock(p.qr)).json() as any).lock.id));
 const results=await Promise.all(ids.map(id=>s.confirm(id)));
 assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 assert.equal(s.count(),1);
 const loser=ids[results.findIndex(r=>!r.ok)];
 assert.equal((await s.confirm(loser,{...s.input,saleReference:'INV-OTHER'})).status,200);
 assert.equal(s.count(),2);
 assert.deepEqual(s.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('historical Club terms, minimum spend, temporary invoice guard and lock rate limit',async t=>{
 const s=await checkout(t);
 s.sqlite.exec("DELETE FROM coupon_terms WHERE coupon_id='first'; UPDATE coupons SET min_spend_cents=2000 WHERE id='first'");
 const {lock}=await (await s.lock()).json() as any;
 assert.equal(lock.min_units,null);
 assert.equal((await s.confirm(lock.id,{...s.input,saleReference:'tmp-'+crypto.randomUUID()})).status,400);
 assert.equal((await s.confirm(lock.id,{...s.input,amountCents:1999})).status,400);
 for(let i=0;i<11;i++)assert.equal((await s.lock()).status,200);
 assert.equal((await s.lock()).status,429);
 assert.equal((await s.confirm(lock.id,{...s.input,stacked:true,amountCents:2000})).status,200);
 assert.equal(s.count(),1);
});
