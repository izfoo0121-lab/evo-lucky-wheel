import assert from 'node:assert/strict';
import test from 'node:test';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';
import { requestWithdrawal, settleMatureCommissions } from '../src/services/wallet.service.ts';
import { redeemCouponAndAccrueCommission } from '../src/services/agent.service.ts';

function setup() {
  const { db, sqlite } = createD1Shim();
  sqlite.exec(`INSERT INTO users(id, referral_code, referred_by_user_id, created_at, updated_at) VALUES ('customer','CUSTOMER','user_demo_ref',1,1),('other','OTHER',NULL,1,1);
    UPDATE wallet_accounts SET available_cents=2000 WHERE user_id='user_demo_ref';
    INSERT INTO coupons(id,code,user_id,prize_id,title,expires_at,created_at) VALUES ('c1','C1','customer','prize_cash_5','Test',9999999999,1),('c2','C2','customer','prize_cash_5','Test',9999999999,1);`);
  const env = createTestEnv(db);
  const count = (table: string) => Number(sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
  return {db, sqlite, env, count};
}
const withdrawal = { amountCents: 500, payoutChannel: ' bank ', payoutAccount: ' account ', idempotencyKey: 'withdraw-key' };
const redemption = { agentId: 'agent_demo_01', couponCode: ' c1 ', dealAmountCents: 5000, idempotencyKey: 'redeem-key', notes: ' note ' };
const conflict = (e: any) => e.status === 409 && e.code === 'IDEMPOTENCY_CONFLICT';

test('withdrawal concurrent retry debits once and preserves response shape', async () => {
 const s=setup(); try {
 const results=await Promise.all([requestWithdrawal(s.db,'user_demo_ref',withdrawal), requestWithdrawal(s.db,'user_demo_ref',withdrawal)]);
 assert.deepEqual(results[0].withdrawal, results[1].withdrawal);
 assert.equal(s.count('withdrawals'),1); assert.equal(s.count('ledger_entries'),1);
 assert.equal(s.sqlite.prepare('SELECT available_cents FROM wallet_accounts').get()!.available_cents,1500);
 } finally {s.sqlite.close();}
});
test('withdrawal rejects cross-user and changed parameter replays', async () => {
 const s=setup(); try {
 await requestWithdrawal(s.db,'user_demo_ref',withdrawal);
 for(const [user, patch] of [['other',{}],['user_demo_ref',{amountCents:600}],['user_demo_ref',{payoutAccount:'else'}],['user_demo_ref',{payoutChannel:'cash'}]] as const) {
 await assert.rejects(requestWithdrawal(s.db,user,{...withdrawal,...patch}), conflict);
 }
 } finally {s.sqlite.close();}
});
test('withdrawal ledger failure rolls back request and debit', async () => {
 const s=setup(); try {
 s.sqlite.exec(`CREATE TRIGGER fail_ledger BEFORE INSERT ON ledger_entries BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
 await assert.rejects(requestWithdrawal(s.db,'user_demo_ref',withdrawal), /injected failure/);
 assert.equal(s.count('withdrawals'),0);
 assert.equal(s.sqlite.prepare('SELECT available_cents FROM wallet_accounts').get()!.available_cents,2000);
 } finally {s.sqlite.close();}
});
test('different withdrawal keys cannot overdraw balance',async()=>{
 const s=setup();try {
 const r=await Promise.allSettled(Array.from({length:5},(_,i)=>requestWithdrawal(s.db,'user_demo_ref',{...withdrawal,idempotencyKey:`w${i}`})));
 assert.equal(r.filter(v=>v.status==='fulfilled').length,4);assert.equal(s.count('withdrawals'),4);
 assert.equal(s.sqlite.prepare('SELECT available_cents FROM wallet_accounts').get()!.available_cents,0);
 }finally{s.sqlite.close();}
});
test('redemption concurrent retry creates one commission and consistent replay',async()=>{
 const s=setup();try{
 const r=await Promise.all([redeemCouponAndAccrueCommission(s.env,redemption),redeemCouponAndAccrueCommission(s.env,redemption)]);
 assert.deepEqual(r[0].redemption,r[1].redemption); assert.deepEqual(r[0].commissions,r[1].commissions);
 assert.equal(s.count('redemptions'),1);assert.equal(s.count('commissions'),1);assert.equal(s.count('ledger_entries'),1);
 assert.equal(s.sqlite.prepare('SELECT pending_cents FROM wallet_accounts').get()!.pending_cents,400);
 }finally{s.sqlite.close();}
});
test('redemption rejects cross-agent or changed normalized inputs',async()=>{
 const s=setup();try{
 await redeemCouponAndAccrueCommission(s.env,redemption);
 for(const patch of [{agentId:'other-agent'},{couponCode:'C2'},{dealAmountCents:6000},{notes:'else'}]){
 await assert.rejects(redeemCouponAndAccrueCommission(s.env,{...redemption,...patch}),conflict);
 }
 }finally{s.sqlite.close();}
});
test('one redemption key cannot consume two coupons concurrently',async()=>{
 const s=setup();try{
 const r=await Promise.allSettled([redeemCouponAndAccrueCommission(s.env,redemption),redeemCouponAndAccrueCommission(s.env,{...redemption,couponCode:'C2'})]);
 assert.equal(r.filter(v=>v.status==='fulfilled').length,1);
 const rejected=r.find(v=>v.status==='rejected') as PromiseRejectedResult; assert.ok(conflict(rejected.reason));
 assert.equal(s.sqlite.prepare("SELECT count(*) AS n FROM coupons WHERE status='REDEEMED'").get()!.n,1);
 }finally{s.sqlite.close();}
});
for(const table of ['redemptions','commissions','ledger_entries']) test(`redemption ${table} failure rolls back all writes`,async()=>{
 const s=setup();try{
 s.sqlite.exec(`CREATE TRIGGER fail_write BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
 await assert.rejects(redeemCouponAndAccrueCommission(s.env,redemption),/injected failure/);
 assert.equal(s.count('redemptions'),0); assert.equal(s.count('commissions'),0); assert.equal(s.count('ledger_entries'),0);
 assert.equal(s.sqlite.prepare("SELECT status FROM coupons WHERE id='c1'").get()!.status,'ISSUED');
 assert.equal(s.sqlite.prepare('SELECT pending_cents FROM wallet_accounts').get()!.pending_cents,0);
 }finally{s.sqlite.close();}
});

test('concurrent settlement moves commission once with balanced ledger',async()=>{
 const s=setup();try{
 await redeemCouponAndAccrueCommission(s.env,redemption);
 const r=await Promise.all([settleMatureCommissions(s.db,9999999999),settleMatureCommissions(s.db,9999999999)]);
 assert.equal(r.reduce((n,v)=>n+v.settledCount,0),1);
 assert.equal(s.sqlite.prepare('SELECT pending_cents FROM wallet_accounts').get()!.pending_cents,0);
 assert.equal(s.sqlite.prepare('SELECT available_cents FROM wallet_accounts').get()!.available_cents,2400);
 assert.equal(s.count('ledger_entries'),3);
 }finally{s.sqlite.close();}
});
test('settlement ledger failure rolls back commission and wallet',async()=>{
 const s=setup();try{
 await redeemCouponAndAccrueCommission(s.env,redemption);
 s.sqlite.exec(`CREATE TRIGGER fail_settle BEFORE INSERT ON ledger_entries WHEN NEW.entry_type='COMMISSION_SETTLED' AND NEW.bucket='AVAILABLE' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
 await assert.rejects(settleMatureCommissions(s.db,9999999999),/injected failure/);
 assert.equal(s.sqlite.prepare('SELECT status FROM commissions').get()!.status,'PENDING');
 assert.equal(s.sqlite.prepare('SELECT pending_cents FROM wallet_accounts').get()!.pending_cents,400);
 assert.equal(s.sqlite.prepare('SELECT available_cents FROM wallet_accounts').get()!.available_cents,2000);
 assert.equal(s.count('ledger_entries'),1);
 }finally{s.sqlite.close();}
});
test('retry still succeeds when first withdrawal exhausts balance',async()=>{
 const s=setup();try{
 s.sqlite.exec('UPDATE wallet_accounts SET available_cents=500');
 const r=await Promise.all([requestWithdrawal(s.db,'user_demo_ref',withdrawal),requestWithdrawal(s.db,'user_demo_ref',withdrawal)]);
 assert.deepEqual(r[0].withdrawal,r[1].withdrawal);assert.equal(s.count('withdrawals'),1);
 }finally{s.sqlite.close();}
});
test('different redemption keys consume one coupon only',async()=>{
 const s=setup();try{
 const r=await Promise.allSettled([redeemCouponAndAccrueCommission(s.env,redemption),redeemCouponAndAccrueCommission(s.env,{...redemption,idempotencyKey:'other'})]);
 assert.equal(r.filter(v=>v.status==='fulfilled').length,1); assert.equal(s.count('commissions'),1);
 assert.equal(s.sqlite.prepare('SELECT pending_cents FROM wallet_accounts').get()!.pending_cents,400);
 }finally{s.sqlite.close();}
});
test('independent concurrent redemptions record exact balance snapshots',async()=>{
 const s=setup();try{
 await Promise.all([redeemCouponAndAccrueCommission(s.env,redemption),redeemCouponAndAccrueCommission(s.env,{...redemption,couponCode:'C2',idempotencyKey:'other'})]);
 assert.deepEqual(s.sqlite.prepare('SELECT balance_after_cents FROM ledger_entries ORDER BY balance_after_cents').all().map(r=>r.balance_after_cents),[400,800]);
 assert.equal(s.sqlite.prepare('SELECT pending_cents FROM wallet_accounts').get()!.pending_cents,800);
 }finally{s.sqlite.close();}
});
test('later referral level failure rolls back earlier commission and new wallet',async()=>{
 const s=setup();try{
 s.sqlite.exec(`UPDATE users SET referred_by_user_id='other' WHERE id='user_demo_ref';
 UPDATE commission_rules SET is_active=1 WHERE level=2;
 CREATE TRIGGER fail_l2 BEFORE INSERT ON ledger_entries WHEN NEW.user_id='other' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
 await assert.rejects(redeemCouponAndAccrueCommission(s.env,redemption),/injected failure/);
 assert.equal(s.count('redemptions'),0);assert.equal(s.count('commissions'),0);assert.equal(s.count('ledger_entries'),0);
 assert.equal(s.count('wallet_accounts'),1);
 assert.equal(s.sqlite.prepare('SELECT pending_cents FROM wallet_accounts').get()!.pending_cents,0);
 }finally{s.sqlite.close();}
});
