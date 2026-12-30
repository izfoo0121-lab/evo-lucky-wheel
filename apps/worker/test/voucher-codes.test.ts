import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync,readdirSync } from 'node:fs';
import { createD1Shim,createTestEnv } from './d1-test-utils.ts';
import { signJwt,hmacSha256Hex } from '../src/lib/crypto.ts';
import { app } from '../src/index.ts';
import { publishPool,readPool } from '../src/services/club-pools.ts';
import { spinWheelAuthenticated,listUserCoupons,claimGuestSpinIfPresent } from '../src/services/wheel.service.ts';

const uid='user_demo_ref';
const settings='/admin/voucher-settings';
async function setup(t:TestContext) {
  const {sqlite,db}=createD1Shim();
  t.after(()=>sqlite.close());
  const env=createTestEnv(db);
  const auth=async (sub:string)=>({Authorization:'Bearer '+await signJwt({sub,role:'user'},env.JWT_SECRET)});
  const member=await auth(uid),other=await auth('other'),owner={'X-Admin-Key':env.ADMIN_API_KEY!};
  sqlite.exec(`UPDATE users SET intro_available=1,purchase_tickets=2;
    INSERT INTO users(id,referral_code,phone_e164,created_at,updated_at) VALUES('other','OTHER','+14155550109',1,1);`);
  const request=async(path:string,headers:Record<string,string>=member,method='POST',body?:object)=>{
    const response=await app.request('/api'+path,{method,headers,body:body && JSON.stringify(body)},env);
    return {status:response.status,json:await response.json() as any,cache:response.headers.get('cache-control')};
  };
  const reward=(await spinWheelAuthenticated(env,uid,'initial')).reward;
  const coupon=reward.coupon!.id;
  const endpoint='/wheel/coupons/'+coupon+'/code';
  const active=()=>sqlite.prepare('SELECT * FROM active_voucher_codes').all();
  return {request,env,db,sqlite,member,other,owner,coupon,endpoint,active};
}

function assertCodeLifetime(sqlite:DatabaseSync,pair:{id:string;now:number;expiresAt:number},ttl:number) {
  // Creation and expiry share an INSERT timestamp. The API reads "now" in a later statement.
  const row=sqlite.prepare(`SELECT v.created_at,v.expires_at,c.expires_at AS coupon_expiry,unixepoch() AS checked_at
    FROM voucher_codes v JOIN coupons c ON c.id=v.coupon_id WHERE v.id=?`).get(pair.id);
  assert.ok(row);
  const created=Number(row.created_at);
  assert.equal(row.expires_at,Math.min(created+ttl,Number(row.coupon_expiry)));
  assert.equal(pair.expiresAt,row.expires_at);
  assert.ok(Number.isSafeInteger(pair.now) && created<=pair.now && pair.now<=Number(row.checked_at));
  assert.ok(pair.now<pair.expiresAt);
}

test('a second boundary between issuing and reading a code reduces only the remaining time',async t=>{
  const {sqlite,request,endpoint}=await setup(t);
  let now=Number(sqlite.prepare('SELECT unixepoch() AS now').get()!.now);
  sqlite.function('unixepoch',()=>now);
  sqlite.function('advance_second',()=>++now);
  sqlite.exec(`CREATE TEMP TRIGGER tick_after_issue AFTER INSERT ON voucher_codes
    BEGIN SELECT advance_second(); END;`);
  const {status,json}=await request(endpoint);
  assert.equal(status,200);
  assertCodeLifetime(sqlite,json,120);
  assert.equal(json.expiresAt-json.now,119);
});

test('a new pair replaces both previous credentials and cancellation never spends a voucher',async t=>{
  const {request,env,sqlite,db,endpoint,active,other}=await setup(t);
  const before=await readPool(db,'WELCOME');
  const first=await request(endpoint);
  assert.equal(first.status,200);
  assert.match(first.cache!,/no-store/);
  assert.match(first.json.pin,/^\d{6}$/);
  assert.match(first.json.qr,/^EVO1:[0-9a-f]{32}$/);
  assertCodeLifetime(sqlite,first.json,120);
  assert.equal(active()[0]!.pin_digest,await hmacSha256Hex(env.JWT_SECRET,'voucher-pin:'+first.json.pin));
  assert.equal(active()[0]!.qr_digest,await hmacSha256Hex(env.JWT_SECRET,'voucher-qr:'+first.json.qr));
  const second=(await request(endpoint)).json;
  assert.notEqual(second.pin,first.json.pin);
  assert.notEqual(second.qr,first.json.qr);
  assert.equal(active().length,1);
  const path='/wheel/codes/'+second.id;
  assert.equal((await request('/wheel/codes/'+first.json.id,undefined,'GET')).status,409);
  assert.equal((await request(path,other,'GET')).status,409);
  await request(path+'/cancel',other);
  await request('/wheel/codes/'+first.json.id+'/cancel');
  assert.equal((await request(path,undefined,'GET')).status,200);
  await request(path+'/cancel');
  assert.equal(active().length,0);
  assert.equal(sqlite.prepare('SELECT status FROM coupons').get()!.status,'ISSUED');
  assert.deepEqual(await readPool(db,'WELCOME'),before);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM redemptions').get()!.n,0);
});

test('owner-only settings, stale edits, pause, resume and expiry invalidate codes',async t=>{
  const {request,owner,member,endpoint,active,sqlite,coupon}=await setup(t);
  const update=(body:object)=>request(settings,owner,'PUT',body);
  assert.equal((await request(settings,member,'GET')).status,403);
  assert.equal((await request(settings,member,'PUT',{})).status,403);
  for(const ttl of [29,301,60.5,'120']) assert.equal((await update({revision:1,ttl,enabled:true})).status,400);
  assert.equal((await update({revision:1,ttl:90,enabled:true})).status,200);
  const pair=(await request(endpoint)).json;
  assertCodeLifetime(sqlite,pair,90);
  assert.equal((await update({revision:1,ttl:100,enabled:true})).status,409);
  await update({revision:2,ttl:90,enabled:false});
  assert.equal(active().length,0);
  assert.equal((await request(endpoint)).status,409);
  await update({revision:3,ttl:90,enabled:true});
  assert.equal(active().length,0);
  sqlite.exec('UPDATE coupons SET expires_at=unixepoch()+20');
  const short=(await request(endpoint)).json;
  assertCodeLifetime(sqlite,short,90);
  assert.equal(short.expiresAt,sqlite.prepare('SELECT expires_at FROM coupons WHERE id=?').get(coupon)!.expires_at);
  sqlite.exec('UPDATE voucher_codes SET expires_at=unixepoch()');
  assert.equal(active().length,0);
});

test('only owner of an eligible active Club voucher may present it',async t=>{
  const {request,other,owner,endpoint,sqlite}=await setup(t);
  assert.equal((await request(endpoint,{})).status,401);
  assert.equal((await request(endpoint,owner)).status,401);
  assert.equal((await request(endpoint,other)).status,409);
  for(const change of ["status='VOID'","status='REDEEMED'","status='EXPIRED'",
    "status='ISSUED',starts_at=unixepoch()+500","starts_at=1,expires_at=unixepoch()",
    "expires_at=unixepoch()+300,prize_id='prize_cash_5'"]) {
    sqlite.exec('UPDATE coupons SET '+change);
    assert.equal((await request(endpoint)).status,409);
  }
});

test('parallel code requests leave one valid pair and are rate limited',async t=>{
  const {request,endpoint,active}=await setup(t);
  const results=await Promise.all(Array.from({length:12},()=>request(endpoint)));
  assert.equal(active().length,1);
  assert.ok(results.some(r=>r.status===200 && r.json.id===active()[0]!.id));
  assert.equal(results.filter(r=>r.status===429).length,2);
});

test('pool revision snapshots terms at issuance and restore does not change existing terms',async t=>{
  const {db,env}=await setup(t);
  const source=await readPool(db,'PURCHASE');
  const body={...source,prizes:source.prizes.map(p=>({...p,minUnits:3,stackable:true}))};
  for (const bad of [{minUnits:0},{minUnits:1.5},{minUnits:1000},{stackable:1}])
    await assert.rejects(publishPool(db,'PURCHASE',{...body,prizes:body.prizes.map(p=>({...p,...bad}))}),{code:'INVALID_POOL'});
  const edited=await publishPool(db,'PURCHASE',body);
  const id=(await spinWheelAuthenticated(env,uid,'paid')).reward.coupon!.id;
  await publishPool(db,'PURCHASE',{revision:edited.revision,from:1},'restore');
  const voucher=(await listUserCoupons(db,uid)).coupons.find(c=>c.id===id)!;
  assert.deepEqual([voucher.minUnits,voucher.stackable,voucher.status],[3,1,'UPCOMING']);
  assert.equal((await readPool(db,'PURCHASE')).prizes[0]!.minUnits,1);
});

test('0009 keeps existing users, balances, grants, spins and voucher terms intact',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const dir=new URL('../migrations/',import.meta.url);
  for(const name of readdirSync(dir).filter(n=>n.endsWith('.sql') && n<'0009').sort())
    db.exec(readFileSync(new URL(name,dir),'utf8'));
  db.exec(readFileSync(new URL('../seed.sql',import.meta.url),'utf8'));
  db.exec(`INSERT INTO coupons(id,code,prize_id,title,user_id,expires_at,created_at)
    VALUES('old','OLD','prize_cash_5','Legacy','user_demo_ref',9999999999,1),
    ('current','CURRENT','club_1_1','Club','user_demo_ref',9999999999,1)`);
  const snapshot=()=>['users','coupons','ticket_grants','wheel_spins','club_allocations'].map(name=>db.prepare('SELECT * FROM '+name).all());
  const before=snapshot();
  db.exec(readFileSync(new URL('0009_voucher_codes.sql',dir),'utf8'));
  assert.deepEqual(snapshot(),before);
  assert.equal(db.prepare('SELECT coupon_id FROM presentable_coupons').get()!.coupon_id,'current');
  assert.equal(db.prepare('SELECT count(*) n FROM coupon_terms').get()!.n,0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('a failed replacement keeps the prior pair, while voiding a coupon disables it immediately',async t=>{
  const {request,endpoint,sqlite,active}=await setup(t);
  const first=await request(endpoint);
  sqlite.exec(`CREATE TRIGGER reject_rotation AFTER INSERT ON voucher_codes
    BEGIN SELECT RAISE(ABORT,'test rollback'); END;`);
  assert.equal((await request(endpoint)).status,500);
  assert.equal(active()[0]!.id,first.json.id);
  sqlite.exec("UPDATE coupons SET status='VOID'");
  assert.equal(active().length,0);
  assert.equal((await request('/wheel/codes/'+first.json.id,undefined,'GET')).status,409);
});

test('member suspension or phone changes permanently revoke only their outstanding codes',async t=>{
  const {request,sqlite,endpoint,active}=await setup(t);
  const phone=sqlite.prepare('SELECT phone_e164 FROM users WHERE id=?').get(uid)!.phone_e164 as string;
  const change=sqlite.prepare('UPDATE users SET status=?,phone_e164=? WHERE id=?');
  for(const [status,number] of [['SUSPENDED',phone],['ACTIVE',null],['ACTIVE','+14155550108']] as const){
    const pair=await request(endpoint);
    assert.equal(pair.status,200);
    change.run('SUSPENDED',null,'other');
    change.run('ACTIVE',phone,uid);
    assert.equal(active().length,1);
    change.run(status,number,uid);
    change.run('ACTIVE',phone,uid);
    assert.equal(active().length,0);
    assert.equal((await request('/wheel/codes/'+pair.json.id,undefined,'GET')).status,409);
    assert.equal(sqlite.prepare('SELECT revoked FROM voucher_codes WHERE id=?').get(pair.json.id)!.revoked,1);
  }
});

for(const before of [true,false]) test('guest terms follow draw time '+(before?'before':'after')+' 0009',async t=>{
  const {sqlite,db}=createD1Shim('0009');
  t.after(()=>sqlite.close());
  const migrate=()=>sqlite.exec(readFileSync(new URL('../migrations/0009_voucher_codes.sql',import.meta.url),'utf8'));
  if(!before) migrate();
  sqlite.exec(`INSERT INTO guest_spin_claims(id,claim_token,guest_fingerprint,prize_id,status,expires_at,created_at)
    VALUES ('hold','pending','guest','club_0_0','PENDING_AUTH',unixepoch()+1600,unixepoch());
    UPDATE wheel_prizes SET stock_reserved=1 WHERE id='club_0_0';
    UPDATE users SET intro_available=1,pending_guest_id='hold' WHERE id='user_demo_ref';`);

  if(before) migrate();
  await claimGuestSpinIfPresent(db,uid,'pending',true);
  const rows=(await listUserCoupons(db,uid)).coupons;
  assert.equal(rows.length,1);
  assert.deepEqual([rows[0]!.minUnits,rows[0]!.stackable],before?[null,null]:[1,0]);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
});
