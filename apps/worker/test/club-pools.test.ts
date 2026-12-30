import { wheelPreview } from './d1-test-utils.ts';
import { performDailyCheckin, recordShareClick } from '../src/services/task.service.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';
import { app } from '../src/index.ts';
import { signJwt } from '../src/lib/crypto.ts';
import { controls, readPool, publishPool } from '../src/services/club-pools.ts';
import { nextMalaysiaMidnight, guestTrialSpin, claimGuestSpinIfPresent, spinWheelAuthenticated, listUserCoupons,
  reclaimExpiredGuestHolds } from '../src/services/wheel.service.ts';

const uid = 'user_demo_ref';
const single = (cents:number, limit = 500) => ({
  revision:1, enabled:true, daily:limit, monthly:limit,
  prizes:[{cents, days:14, active:true, weight:100, stock:null}],
});
function setup(t:TestContext) {
  const {sqlite,db} = createD1Shim();
  t.after(() => sqlite.close());
  sqlite.exec('UPDATE users SET purchase_tickets=spin_tickets');
  const env = createTestEnv(db);
  const spin = (key:string) => spinWheelAuthenticated(env,uid,key);
  const guest = (guestFingerprint:string) => guestTrialSpin(env,{guestFingerprint,ip:null});
  return {sqlite,db,env,spin,guest};
}

test('0007 and 0008 upgrade a populated database without rewriting legacy accounts, spins, vouchers or holds', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const dir = new URL('../migrations/',import.meta.url);
  for (const name of readdirSync(dir).filter(n => n.endsWith('.sql') && n < '0007').sort())
    db.exec(readFileSync(new URL(name,dir),'utf8'));
  db.exec(readFileSync(new URL('../seed.sql',import.meta.url),'utf8'));
  db.exec(`INSERT INTO wheel_spins VALUES('old','user_demo_ref',NULL,'prize_cash_5','old-key',1);
    INSERT INTO coupons(id,code,user_id,prize_id,spin_id,title,discount_cents,expires_at,created_at)
      VALUES('c','v','user_demo_ref','prize_cash_5','old','Historical',500,9999999999,1);
    INSERT INTO guest_spin_claims(id,claim_token,guest_fingerprint,prize_id,expires_at,created_at)
      VALUES('g','pending','browser','prize_cash_5',9999999999,1);`);
  const columns = ['users','wheel_spins','coupons','guest_spin_claims'].map(table =>
    'SELECT '+db.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name).join(',')+' FROM '+table);
  const rows = () => columns.map(query => db.prepare(query).all());
  const before = rows();
  db.exec(readFileSync(new URL('0007_club_pools.sql',dir),'utf8'));
  assert.deepEqual(rows(),before);
  db.exec("UPDATE wheel_prizes SET stock_total=4,stock_used=2,stock_reserved=1 WHERE id='club_1_0'");
  db.exec(readFileSync(new URL('0008_campaign.sql',dir),'utf8'));
  assert.deepEqual(rows(),before);
  const migrated=db.prepare("SELECT * FROM club_stock WHERE stock_key='club_1_0'").get()!;
  assert.equal(migrated.used,2);
  assert.equal(migrated.held,1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM club_eligible WHERE pool='LEGACY'").get()!.n,0);
});

test('only the owner can publish a valid pool and competing edits cannot overwrite each other', async t => {
  const {env,db} = setup(t);
  const path = '/api/admin/pools/WELCOME';
  const write = (body:unknown, key=env.ADMIN_API_KEY!) => app.request(path,{
    method:'PUT', headers:{'X-Admin-Key':key}, body:JSON.stringify(body),
  },env);
  assert.equal((await app.request(path,{},env)).status,403);
  assert.equal((await write(single(100),'wrong')).status,403);
  const original = await readPool(db,'WELCOME');
  assert.deepEqual(original.prizes.map(p => p.weight),[50,40,10]);
  assert.deepEqual((await readPool(db,'PURCHASE')).prizes.map(p => p.weight),[45,35,15,4,1]);
  for (const body of [single(201), single(1.5),single(0),single(100,30),
    {...single(100),monthly:1},{...single(100),prizes:[{...single(100).prizes[0],weight:99}]},
    {...original,prizes:original.prizes.map(p => ({...p,cents:100}))}])
    assert.equal((await write(body)).status,400);
  const results = await Promise.all([write(single(100)),write(single(150))]);
  assert.deepEqual(results.map(r => r.status).sort(),[200,409]);
  assert.equal((await readPool(db,'WELCOME')).revision,2);
  assert.equal((await readPool(db,'PURCHASE')).revision,1);
});

test('member welcome ticket precedes purchase even during concurrent draws and cannot be selected by the client', async t => {
  const {db,sqlite,spin} = setup(t);
  sqlite.exec('UPDATE users SET intro_available=1,spin_tickets=2,purchase_tickets=1');
  await publishPool(db,'WELCOME',single(100));
  await publishPool(db,'PURCHASE',single(300));
  const results = await Promise.all([spin('first'),spin('next')]);
  assert.deepEqual(results.map(r => r.reward.prize.discountCents).sort(),[100,300]);
  const {coupons} = await listUserCoupons(db,uid);
  const next = coupons.find(c => c.pool === 'PURCHASE')!;
  assert.equal(next.status,'UPCOMING');
  assert.equal((next.startsAt+28800)%86400,0);
  assert.equal(coupons.find(c => c.pool === 'WELCOME')?.status,'ISSUED');
  assert.equal((await spin('first')).remainingTickets,0);
  assert.equal((await readPool(db,'WELCOME')).today,100);
  assert.equal((await readPool(db,'PURCHASE')).today,300);
});

test('budget admission is atomic, survives a new revision and never charges a failed draw', async t => {
  const {db,sqlite,spin} = setup(t);
  await publishPool(db,'PURCHASE',single(300,500));
  const attempts = await Promise.allSettled([spin('one'),spin('two')]);
  assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
  await publishPool(db,'PURCHASE',{...single(400,500),revision:2});
  await assert.rejects(spin('three'),/No active prizes/);
  sqlite.exec("UPDATE club_allocations SET day=date('now','+8 hours','start of month')");
  assert.equal((await readPool(db,'PURCHASE')).month,300);
  await assert.rejects(spin('four'),/No active prizes/);
  assert.equal(sqlite.prepare('SELECT spin_tickets n FROM users').get()!.n,2);
  assert.equal((await listUserCoupons(db,uid)).coupons[0].discount_cents,300);
});

test('guest hold survives a paused replacement pool, claims once and expired holds return the budget', async t => {
  const {db,sqlite,guest} = setup(t);
  sqlite.exec('UPDATE users SET intro_available=1,purchase_tickets=2');
  await publishPool(db,'WELCOME',single(150,300));
  const pending = await guest('trial-first');
  await guest('trial-second');
  await assert.rejects(guest('trial-third'),/No active prizes/);
  sqlite.exec("UPDATE guest_spin_claims SET expires_at=1 WHERE guest_fingerprint='trial-second'");
  await reclaimExpiredGuestHolds(db);
  assert.equal((await readPool(db,'WELCOME')).today,150);
  await publishPool(db,'WELCOME',{...single(50),revision:2,enabled:false});
  await assert.rejects(guest('trial-fourth'),/No active prizes/);
  const claim = () => claimGuestSpinIfPresent(db,uid,pending.claimToken);
  assert.equal((await claim())?.prize.discountCents,150);
  assert.equal((await claim())?.prize.discountCents,150);
  assert.equal((await readPool(db,'WELCOME')).today,150);
  assert.equal((await listUserCoupons(db,uid)).coupons.length,1);
});

test('voucher history is private, paginated, status-aware and not redeemable via the old agent API', async t => {
  const {env,sqlite,spin} = setup(t);
  const path = '/api/wheel/coupons';
  const member = await signJwt({sub:uid,role:'user'},env.JWT_SECRET);
  const agent = await signJwt({sub:'agent_demo_01',role:'agent'},env.JWT_SECRET);
  const get = (url:string,token:string) => app.request(url,{headers:{Authorization:'Bearer '+token}},env);
  assert.equal((await get(path,agent)).status,401);
  const grant = (await spin('purchase')).reward.coupon!;
  assert.equal((await get('/api/agent/coupons/'+grant.code,agent)).status,404);
  const redeem = await app.request('/api/agent/redeem',{method:'POST',headers:{
    Authorization:'Bearer '+agent,'Idempotency-Key':'reject-new-voucher'},
    body:JSON.stringify({couponCode:grant.code,dealAmountCents:10000})},env);
  assert.equal(redeem.status,404);
  sqlite.exec(`INSERT INTO users(id,referral_code,phone_e164,created_at,updated_at) VALUES ('other','OTHER','+60000000000',1,1);
    INSERT INTO coupons(id,code,user_id,prize_id,title,expires_at,created_at)
      VALUES('other','private','other','prize_cash_5','private',9999999999,1);`);
  for (let i=0;i<31;i++) sqlite.prepare(`INSERT INTO coupons(id,code,user_id,prize_id,title,status,expires_at,created_at)
    VALUES(?,?,'user_demo_ref','prize_cash_5','History',?,1,?)`).run('old'+i,'code'+i,i===30?'REDEEMED':i===29?'VOID':'ISSUED',i);
  const response = await get(path+'?userId=other',member);
  assert.match(response.headers.get('cache-control')!,/no-store/);
  const data = await response.json() as any;
  assert.equal(data.coupons.length,30);
  assert.equal(data.hasMore,true);
  assert.deepEqual(data.coupons.slice(0,4).map((c:any)=>c.status),['UPCOMING','REDEEMED','VOID','EXPIRED']);
  assert.ok(data.coupons.every((c:any)=>!('code' in c) && !('user_id' in c)));
  sqlite.exec(`INSERT INTO coupons(id,code,user_id,prize_id,title,expires_at,created_at)
    VALUES('new','new','user_demo_ref','prize_cash_5','Later',9999999999,9999999998)`);
  const rest = await (await get(path+'?cursor='+data.nextCursor,member)).json() as any;
  assert.equal(new Set([...data.coupons,...rest.coupons].map(c=>c.id)).size,32);
  assert.equal(rest.coupons.length,2);
  assert.equal(rest.hasMore,false);
  assert.equal((await get(path+'?offset=-1',member)).status,400);
});

test('legacy demo tasks cannot mint paid draws in staging or production', async t => {
  const { env, sqlite, spin } = setup(t);
  sqlite.exec('UPDATE users SET spin_tickets=0,purchase_tickets=0');
  for (const mode of ['staging','production']) {
    env.APP_ENV = mode;
    sqlite.exec('DELETE FROM checkins; DELETE FROM share_clicks');
    assert.equal((await performDailyCheckin(env,uid)).rewardTickets,0);
    for (const visitorFingerprint of ['one','two']) {
      const result = await recordShareClick(env,{refCode:'DEMO888',visitorFingerprint,ip:null});
      assert.equal(result.rewardGranted,false);
    }
    await assert.rejects(spin('without-purchase'),/No spin tickets/);
  }
});

test('expired guest holds cannot leave preview permanently empty without a scheduled worker', async t => {
  const {db,env,sqlite,guest} = setup(t);
  await publishPool(db,'WELCOME',single(100,100));
  await guest('guest-preview');
  sqlite.exec('UPDATE guest_spin_claims SET expires_at=1');
  const data = await (await app.request('/api/wheel/prizes',{},env)).json() as any;
  assert.equal(data.prizes.length,1);
  assert.equal(data.purchasePrizes.length,5);
  assert.equal((await readPool(db,'WELCOME')).today,0);
});

test('pool publication rolls back partial writes and cannot change an existing prize by ID', async t => {
  const {db,sqlite} = setup(t);
  const original = await readPool(db,'PURCHASE');
  sqlite.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON wheel_prizes WHEN NEW.sort_order=1
    BEGIN SELECT RAISE(ABORT,'test publication failure'); END`);
  await assert.rejects(publishPool(db,'PURCHASE',{...original}),/test publication failure/);
  assert.deepEqual(await readPool(db,'PURCHASE'),original);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM wheel_prizes WHERE revision=2').get()!.n,0);
});

test('paused welcome permits a purchase without losing the welcome entitlement', async t => {
  const {db,sqlite,spin} = setup(t);
  await publishPool(db,'PURCHASE',{...single(300),enabled:false});
  await assert.rejects(spin('not-welcome'),/No active prizes/);
  await publishPool(db,'PURCHASE',{...single(300),revision:2});
  await publishPool(db,'WELCOME',{...single(50),enabled:false});
  sqlite.exec('UPDATE users SET intro_available=1,purchase_tickets=2');
  const paid = await spin('paid-with-welcome-paused');
  assert.equal(paid.reward.prize.pool,'PURCHASE');
  assert.equal(paid.remainingTickets,2);
  assert.equal(paid.introAvailable,true);
  assert.equal(paid.purchaseTickets,1);
  await publishPool(db,'WELCOME',{...single(50),revision:2});
  const welcome = await spin('restored');
  assert.equal(welcome.reward.prize.pool,'WELCOME');
  assert.equal(welcome.purchaseTickets,1);
});

test('EVO Club welcome → verified acquisition → purchase grant → one new voucher, even on replay', async t => {
  const {db,env,sqlite} = setup(t);
  const code = 'EVO01';
  const owner = { 'X-Admin-Key':env.ADMIN_API_KEY! };
  const post = async (path:string,body:unknown,headers:Record<string,string>={},method='POST') => {
    const res = await app.request('/api/'+path,{method,headers,body:JSON.stringify(body)},env);
    assert.ok(res.ok,path+' '+res.status);
    return await res.json() as any;
  };
  const {salesman} = await post('admin/salesmen',{code,name:'Demo'},owner);
  const password = crypto.randomUUID();
  await post('admin/salesmen/'+salesman.id+'/access',{dailyLimit:5,totalLimit:5,password},owner,'PUT');
  const seller = await post('salesman/login',{code,password});
  const sellerAuth = { Authorization:'Bearer '+seller.token, 'Idempotency-Key':'sale-example-0001' };
  assert.equal((await app.request('/api/admin/pools/WELCOME',{headers:sellerAuth},env)).status,403);
  const trial = await post('wheel/v2/guest-spin',{guestRevision:1,preview:await wheelPreview(env), guestFingerprint:'trial-club-flow',salesCode:code,pool:'PURCHASE'});
  const phone = '+14155550106';
  const challenge = await post('auth/otp/send',{phone,salesCode:code,turnstileToken:'mock-pass'});
  const login = await post('auth/otp/verify',{phone,challengeId:challenge.challengeId,code:env.MOCK_OTP_CODE,guestClaimToken:trial.claimToken});
  const memberCode = login.user.referralCode;
  const grant = {memberCode,saleReference:'INV-CLUB-01',purchaseQuantity:1};
  await post('salesman/grants',grant,sellerAuth);
  const spin = async () => post('wheel/spin',{preview:await wheelPreview(env,'PURCHASE'),pool:'WELCOME'},{Authorization:'Bearer '+login.token,'Idempotency-Key':'sale-draw-0001'});
  const paid = await spin();
  assert.equal(paid.remainingTickets,0);
  assert.equal((await spin()).reward.spinId,paid.reward.spinId);
  const history = await listUserCoupons(db,login.user.id);
  assert.deepEqual(history.coupons.map(c=>c.pool).sort(),['PURCHASE','WELCOME']);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM salesman_acquisitions WHERE salesman_id=?').get(salesman.id)!.n,1);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM ticket_grants').get()!.n,1);
});

test('migration separates proven grants from mixed balances without counting earlier spins or guessing timestamp ties', t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const dir = new URL('../migrations/',import.meta.url);
  for (const name of readdirSync(dir).filter(n=>n.endsWith('.sql') && n<'0007').sort()) {
    sql.exec(readFileSync(new URL(name,dir),'utf8'));
  }
  sql.exec(readFileSync(new URL('../seed.sql',import.meta.url),'utf8'));
  sql.exec(`INSERT INTO salesmen(id,code,name,created_at) VALUES('s','EVO01','Test',1);
    INSERT INTO salesman_access(salesman_id,password_hash,daily_limit,total_limit) VALUES('s','fixture',20,20);
    INSERT INTO users(id,phone_e164,referral_code,spin_tickets,intro_available,created_at,updated_at)
    VALUES('new','+14155550107','MEMBER02',1,1,1,1),('free','+14155550108','FREE',3,0,1,1);`);
  const grant = (id:string,who:string,when:number) => sql.prepare(`INSERT INTO ticket_grants
    (id,request_key,salesman_id,token_version,user_id,member_code,masked_phone,sale_reference,
      purchase_quantity,tickets,created_at,singapore_day)
    SELECT ?,?,'s',1,id,referral_code,'masked',?,1,1,?,date(?,'unixepoch','+8 hours') FROM users WHERE id=?`)
    .run(id,id,id,when,when,who);
  const draw = (id:string,when:number) => {
    sql.prepare("INSERT INTO wheel_spins VALUES(?, ?, NULL,'prize_cash_5',?,?)").run(id,uid,id,when);
    sql.prepare('UPDATE users SET spin_tickets=spin_tickets-1 WHERE id=?').run(uid);
  };
  draw('earlier',10);
  grant('ambiguous',uid,15);
  draw('same-second',15);
  grant('after',uid,20);
  grant('invoice','new',30);
  const snapshot = () => sql.prepare('SELECT id,spin_tickets,intro_available FROM users ORDER BY id').all();
  const before = snapshot();
  sql.exec(readFileSync(new URL('0007_club_pools.sql',dir),'utf8'));
  assert.deepEqual(snapshot(),before);
  const paid = (who:string) => sql.prepare('SELECT purchase_tickets FROM users WHERE id=?').get(who)!.purchase_tickets;
  assert.equal(paid(uid),1);
  assert.equal(paid('new'),1);
  assert.equal(paid('free'),0);
  grant('after-upgrade',uid,40);
  assert.equal(paid(uid),2);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('old Worker cannot allocate or spend through its old active prize queries, even on rollback', async t => {
  const {sqlite,db,spin} = setup(t);
  await publishPool(db,'PURCHASE',single(500));
  assert.equal(sqlite.prepare("SELECT count(*) n FROM wheel_prizes WHERE is_active=1 AND pool!='LEGACY'").get()!.n,0);
  assert.throws(()=>sqlite.exec(`INSERT INTO wheel_spins(id,user_id,prize_id,idempotency_key,created_at)
    VALUES('legacy-request','user_demo_ref','prize_cash_5','old-call',1)`),/CLUB_DRAW_DENIED/);
  // Exercise the original pool guard independently of the protocol guard.
  assert.throws(()=>sqlite.exec(`INSERT INTO guest_spin_claims(id,claim_token,guest_fingerprint,prize_id,expires_at,created_at,gate_revision)
    VALUES('hold','key','browser','prize_cash_5',9999999999,1,1)`),/CLUB_HOLD_DENIED/);
  assert.equal((await readPool(db,'PURCHASE')).today,0);
  const earned = await spin('new');
  assert.equal(earned.remainingTickets,2);
  assert.throws(()=>sqlite.prepare(`INSERT INTO wheel_spins(id,user_id,prize_id,idempotency_key,created_at,ticket_source)
    VALUES('over','user_demo_ref',?,'over-budget',1,'PURCHASE')`).run(earned.reward.prize.id),/CLUB_DRAW_DENIED/);
  assert.equal((await readPool(db,'PURCHASE')).today,500);
  assert.throws(()=>sqlite.prepare(`INSERT INTO redemptions
    (id,coupon_id,coupon_code,agent_id,customer_user_id,deal_amount_cents,idempotency_key,created_at)
    VALUES('old',?,?,'agent_demo_01','user_demo_ref',1000,'old-redeem',1)`)
    .run(earned.reward.coupon!.id,earned.reward.coupon!.code),/CLUB_COUPON_READ_ONLY/);
});

test('non-purchase tickets only use historical inventory; no fresh legacy prizes for paid-only accounts', async t => {
  const {sqlite,db,spin} = setup(t);
  sqlite.exec("UPDATE users SET purchase_tickets=0,spin_tickets=1; UPDATE wheel_prizes SET weight=0 WHERE pool='LEGACY' AND code!='OFF5'");
  const old = await spin('old-credit');
  assert.equal(old.reward.prize.pool,'LEGACY');
  assert.equal(old.remainingTickets,0);
  assert.equal((await readPool(db,'PURCHASE')).today,0);
  assert.equal((await readPool(db,'WELCOME')).today,0);
  const c = (await listUserCoupons(db,uid)).coupons[0];
  assert.equal(c.min_spend_cents,2000);
  assert.equal(c.legacyTitle,'$5 Instant Discount');
  assert.match(c.legacyTerms!,/\$20/);
  assert.equal(c.startsAt,c.created_at);
  assert.equal(c.expires_at-c.startsAt,14*86400);
  sqlite.exec("UPDATE users SET purchase_tickets=1,spin_tickets=1");
  await publishPool(db,'PURCHASE',{...single(100),enabled:false});
  await assert.rejects(spin('no-legacy'),/No active prizes/);
});

test('purchase days start at the next Malaysian midnight and persist independently of later revisions', async t => {
  const {db,spin,sqlite} = setup(t);
  const config = single(150);
  config.prizes[0].days=1;
  await publishPool(db,'PURCHASE',config);
  const midnight = Date.parse('2026-12-24T16:00:00Z') / 1000;
  for (const seconds of [0,1,86399]) {
    assert.equal(nextMalaysiaMidnight(midnight+seconds),midnight+86400);
  }
  await spin('one-day');
  const first = (await listUserCoupons(db,uid)).coupons[0];
  assert.equal(first.startsAt,nextMalaysiaMidnight(first.created_at));
  assert.equal(first.expires_at-first.startsAt,86400);
  assert.equal(sqlite.prepare('SELECT starts_at FROM coupons').get()!.starts_at,first.startsAt);
  await publishPool(db,'PURCHASE',{...single(200),revision:2});
  assert.deepEqual((await listUserCoupons(db,uid)).coupons[0],first);
});

test('exhausted welcome budget preserves intro during concurrent purchase retries and only consumes one grant',async t=>{
  const {db,sqlite,guest,spin}=setup(t);
  await publishPool(db,'WELCOME',single(100,100));
  await guest('budget-reservation');
  sqlite.exec('UPDATE users SET intro_available=1,purchase_tickets=1,spin_tickets=2');
  const [a,b]=await Promise.all([spin('retry'),spin('retry')]);
  assert.equal(a.reward.spinId,b.reward.spinId);
  assert.equal(a.reward.prize.pool,'PURCHASE');
  assert.equal(a.introAvailable,true);
  assert.equal(a.purchaseTickets,0);
  assert.equal(a.remainingTickets,1);
  await assert.rejects(spin('no-paid-left'),/No active prizes/);
  sqlite.exec("UPDATE guest_spin_claims SET expires_at=1");
  const trial=await spin('intro');
  assert.equal(trial.reward.prize.pool,'WELCOME');
  assert.equal(trial.remainingTickets,0);
  assert.equal((await readPool(db,'WELCOME')).today,100);
});

test('a spent cap survives budget edits and restoration, only explicit stock changes reopen it',async t=>{
  const {db,spin,sqlite}=setup(t);
  const initial=await readPool(db,'PURCHASE');
  const key=initial.prizes[0]!.stockKey;
  const capped=await publishPool(db,'PURCHASE',{revision:1,stockKey:key,stock:1},'stock');
  const offer=await publishPool(db,'PURCHASE',{...capped,prizes:[{...capped.prizes[0],weight:100}]});
  await spin('spend-last');
  const saved=await publishPool(db,'PURCHASE',{...offer,monthly:200000});
  assert.equal(saved.prizes[0]!.used,1);
  assert.equal(saved.month,50);
  await assert.rejects(spin('empty'),{code:'NO_PRIZES_AVAILABLE'});
  await assert.rejects(publishPool(db,'PURCHASE',{...saved,prizes:[{...saved.prizes[0],stock:null}]}),{code:'INVALID_POOL'});
  await assert.rejects(publishPool(db,'PURCHASE',{revision:4,stockKey:key,stock:0},'stock'),{code:'POOL_CHANGED'});
  const restored=await publishPool(db,'PURCHASE',{revision:4,from:3},'restore');
  assert.equal(restored.revision,5);
  assert.equal(restored.month,50);
  await assert.rejects(spin('still-empty'),{code:'NO_PRIZES_AVAILABLE'});
  const edit=()=>publishPool(db,'PURCHASE',{revision:5,stockKey:key,stock:2},'stock');
  const writes=await Promise.allSettled([edit(),edit()]);
  assert.equal(writes.filter(w=>w.status==='fulfilled').length,1);
  await spin('new-stock');
  assert.equal(sqlite.prepare("SELECT sum(stock_used) n FROM wheel_prizes WHERE pool='PURCHASE'").get()!.n,2);
  const rollback=await publishPool(db,'PURCHASE',{revision:6,from:3},'restore');
  assert.equal(rollback.prizes[0]!.stock,2);
  assert.equal(rollback.prizes[0]!.used,2);
});

test('held prizes survive edits and global pause, pending claims keep original delay and amount',async t=>{
  const {env,db,sqlite,guest}=setup(t);
  await publishPool(db,'WELCOME',{...single(150),prizes:[{...single(150).prizes[0],stock:1,delay:2}]});
  const claim=await guest('guest-held-across-versions');
  const before=await readPool(db,'WELCOME');
  assert.equal(before.prizes[0]!.held,1);
  await publishPool(db,'WELCOME',{...before,prizes:[{...before.prizes[0],cents:125,delay:0}]});
  assert.equal(sqlite.prepare("SELECT count(*) n FROM club_eligible WHERE pool='WELCOME'").get()!.n,0);
  await controls(db,{revision:1,paused:true,legacy_enabled:true,purchase_first:false});
  assert.equal(sqlite.prepare("SELECT count(*) n FROM club_drawable").get()!.n,0);
  const replay=await guestTrialSpin(env,{guestFingerprint:'guest-held-across-versions',ip:null,preview:''});
  assert.equal(replay.claimToken,claim.claimToken);
  sqlite.exec("UPDATE users SET purchase_tickets=0,intro_available=1");
  await claimGuestSpinIfPresent(db,uid,claim.claimToken);
  const coupon=(await listUserCoupons(db,uid)).coupons[0]!;
  assert.equal(coupon.discount_cents,150);
  assert.equal(coupon.startsAt,nextMalaysiaMidnight(coupon.created_at)+86400);
  const after=await readPool(db,'WELCOME');
  assert.equal(after.prizes[0]!.held,0);
  assert.equal(after.prizes[0]!.used,1);
  assert.equal(after.month,150);
});

test('stale and missing wheel snapshots never spend a different credit, replay survives pause',async t=>{
  const {env,db,sqlite}=setup(t);
  sqlite.exec("UPDATE users SET purchase_tickets=1,intro_available=1,spin_tickets=2");
  const token=await signJwt({sub:uid,role:'user'},env.JWT_SECRET);
  const request=(preview?:string)=>app.request('/api/wheel/spin',{method:'POST',
    headers:{Authorization:'Bearer '+token,'Idempotency-Key':'snapshot-test-123'},body:JSON.stringify({preview})},env);
  const seen=await wheelPreview(env);
  await publishPool(db,'WELCOME',{...single(75),enabled:false});
  for (const preview of [seen,undefined]) {
    const res=await request(preview);
    assert.equal(res.status,409);
    assert.equal((await res.json() as any).error.code,'WHEEL_CHANGED');
  }
  const paid=await wheelPreview(env,'PURCHASE');
  sqlite.exec("UPDATE wheel_prizes SET stock_total=0 WHERE id='club_1_0'");
  assert.equal((await request(paid)).status,409);
  assert.equal(sqlite.prepare('SELECT spin_tickets FROM users WHERE id=?').get(uid)!.spin_tickets,2);
  const result=await request(await wheelPreview(env,'PURCHASE'));
  assert.equal(result.status,200);
  await controls(db,{revision:1,paused:true,legacy_enabled:true,purchase_first:false});
  assert.equal((await request()).status,200);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM wheel_spins').get()!.n,1);
  assert.equal(sqlite.prepare('SELECT intro_available FROM users WHERE id=?').get(uid)!.intro_available,1);
  const stale=await app.request('/api/wheel/v2/guest-spin',{method:'POST',
    body:JSON.stringify({guestRevision:1,preview:seen,guestFingerprint:'stale-snapshot'})},env);
  assert.equal(stale.status,409);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM guest_spin_claims').get()!.n,0);
});

test('inclusive Malaysia dates, fractional probabilities, custom caps and disabled schedules',async t=>{
  const {db,sqlite}=setup(t);
  const today=sqlite.prepare("SELECT date('now','+8 hours') d").get()!.d;
  const config={...single(700,1000),maxCents:700,start:today,end:today,
    prizes:[{...single(700).prizes[0],weight:0.01},{...single(80).prizes[0],weight:99.99}]};
  for(const patch of [{start:'2026-02-30'},{end:'2000-01-01'},{maxCents:699},
    {prizes:[{...config.prizes[0],weight:0.011},config.prizes[1]]}])
    await assert.rejects(publishPool(db,'WELCOME',{...config,...patch}),{code:'INVALID_POOL'});
  const active=await publishPool(db,'WELCOME',config);
  const count=()=>sqlite.prepare("SELECT count(*) n FROM club_eligible WHERE pool='WELCOME'").get()!.n;
  assert.equal(count(),2);
  assert.deepEqual(active.prizes.map(p=>p.weight),[0.01,99.99]);
  await publishPool(db,'WELCOME',{...active,start:'2099-01-01',end:null});
  assert.equal(count(),0);
  await publishPool(db,'WELCOME',{...active,revision:3,start:null,end:'2000-01-01'});
  assert.equal(count(),0);
});

test('only owner can change or restore policy and inventory, priority is authoritative',async t=>{
  const {db,env,sqlite,spin}=setup(t);
  const put=(path:string,body:object,owner=true)=>app.request('/api/admin/'+path,{
    method:path==='club-control'?'PUT':'POST',body:JSON.stringify(body),
    headers:owner?{'X-Admin-Key':env.ADMIN_API_KEY!}:{}},env);
  for (const path of ['club-control','pools/WELCOME/restore','pools/PURCHASE/stock'])
    assert.equal((await put(path,{},false)).status,403);
  const policy={revision:1,paused:false,legacy_enabled:false,purchase_first:true};
  assert.equal((await put('club-control',policy)).status,200);
  assert.equal((await put('club-control',policy)).status,409);
  assert.equal(sqlite.prepare("SELECT count(*) n FROM club_drawable WHERE pool='LEGACY'").get()!.n,0);
  sqlite.exec("UPDATE users SET purchase_tickets=1,intro_available=1,spin_tickets=3");
  assert.equal((await spin('priority')).reward.prize.pool,'PURCHASE');
  assert.equal((await put('club-control',{revision:2,from:1})).status,200);
  assert.equal((await controls(db)).current!.revision,3);
  assert.equal((await spin('intro')).reward.prize.pool,'WELCOME');
  assert.equal((await spin('old')).reward.prize.pool,'LEGACY');
});

test('one publish can move a stocked prize and reuse its former amount in either row order',async t=>{
  const {db,spin}=setup(t);
  const initial=await publishPool(db,'PURCHASE',{...single(125),prizes:[{...single(125).prizes[0],stock:2}]});
  await spin('before-edit');
  const old=initial.prizes[0]!;
  const moved={...old,cents:175,weight:70};
  const added={...single(125).prizes[0],stock:7,weight:30};
  for (const prizes of [[added,moved],[moved,added]]) {
    const current=await readPool(db,'PURCHASE');
    const saved=await publishPool(db,'PURCHASE',{...current,prizes});
    const existing=saved.prizes.find(p=>p.cents===175)!;
    const fresh=saved.prizes.find(p=>p.cents===125)!;
    assert.equal(existing.stockKey,old.stockKey);
    assert.deepEqual([existing.stock,existing.used,existing.held],[2,1,0]);
    assert.notEqual(fresh.stockKey,old.stockKey);
    assert.deepEqual([fresh.stock,fresh.used,fresh.held],[7,0,0]);
    assert.deepEqual([saved.today,saved.month,saved.daily,saved.monthly],[125,125,500,500]);
    const restored=await publishPool(db,'PURCHASE',{revision:saved.revision,from:initial.revision},'restore');
    assert.equal(restored.prizes[0]!.used,1);
    assert.equal(restored.month,125);
    await assert.rejects(publishPool(db,'PURCHASE',{...restored,prizes:[{...added,weight:100}]}),{code:'INVALID_POOL'});
  }
});
