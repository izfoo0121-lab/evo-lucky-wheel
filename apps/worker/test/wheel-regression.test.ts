import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';
import { spinWheelAuthenticated, guestTrialSpin, claimGuestSpinIfPresent, reclaimExpiredGuestHolds } from '../src/services/wheel.service.ts';

function setup() {
  const context = createD1Shim();
  context.sqlite.exec("UPDATE users SET spin_tickets = 5, purchase_tickets = 5; UPDATE wheel_prizes SET weight = CASE WHEN code IN ('CLUB_0_0','CLUB_1_0') THEN 1 ELSE 0 END");
  return { ...context, env: createTestEnv(context.db) };
}

test('concurrent same-key spins produce one reward, debit and stock use; replay is owner-scoped', async () => {
  const { env, sqlite } = setup();
  try {
    const [a,b] = await Promise.all([spinWheelAuthenticated(env,'user_demo_ref','same'),spinWheelAuthenticated(env,'user_demo_ref','same')]);
    assert.equal(a.reward.spinId,b.reward.spinId);
    assert.equal(sqlite.prepare('SELECT spin_tickets FROM users').get()!.spin_tickets,4);
    assert.equal(sqlite.prepare('SELECT SUM(stock_used) AS n FROM wheel_prizes').get()!.n,1);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM coupons').get()!.n,1);
    await assert.rejects(spinWheelAuthenticated(env,'other-user','same'), /idempotency|another|conflict/i);
  } finally { sqlite.close(); }
});

test('no eligible prize never consumes a ticket', async () => {
  const { env, sqlite } = setup();
  try {
    sqlite.exec('UPDATE wheel_prizes SET club_active = 0');
    await assert.rejects(spinWheelAuthenticated(env,'user_demo_ref','empty'), /No active prizes/);
    assert.equal(sqlite.prepare('SELECT spin_tickets FROM users').get()!.spin_tickets,5);
  } finally { sqlite.close(); }
});

test('reward insertion failure rolls back ticket, inventory and spin; retry succeeds', async () => {
  const { env, sqlite } = setup();
  try {
    sqlite.exec("CREATE TRIGGER fail_coupon BEFORE INSERT ON coupons BEGIN SELECT RAISE(ABORT, 'injected coupon failure'); END");
    await assert.rejects(spinWheelAuthenticated(env,'user_demo_ref','fault'), /injected/);
    assert.equal(sqlite.prepare('SELECT spin_tickets FROM users').get()!.spin_tickets,5);
    assert.equal(sqlite.prepare('SELECT SUM(stock_used) AS n FROM wheel_prizes').get()!.n,0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM wheel_spins').get()!.n,0);
    sqlite.exec('DROP TRIGGER fail_coupon');
    await spinWheelAuthenticated(env,'user_demo_ref','fault');
  } finally { sqlite.close(); }
});

test('different-key concurrent spins cannot oversell final unit', async () => {
  const { env, sqlite } = setup();
  try {
    sqlite.exec("UPDATE wheel_prizes SET stock_total=1 WHERE code='CLUB_1_0'");
    const results=await Promise.allSettled(['a','b'].map(key=>spinWheelAuthenticated(env,'user_demo_ref',key)));
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(sqlite.prepare('SELECT spin_tickets FROM users').get()!.spin_tickets,4);
    assert.equal(sqlite.prepare('SELECT SUM(stock_used) AS n FROM wheel_prizes').get()!.n,1);
  } finally { sqlite.close(); }
});

test('same guest fingerprint reserves and claims only once under concurrency', async () => {
  const { env, db, sqlite } = setup();
  try {
    sqlite.exec("UPDATE users SET intro_available = 1, spin_tickets = spin_tickets + 1 WHERE id='user_demo_ref'");
    const input={guestFingerprint:'guest-test-123',ip:null};
    const [a,b]=await Promise.all([guestTrialSpin(env,input),guestTrialSpin(env,input)]);
    assert.equal(a.claimToken,b.claimToken);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM guest_spin_claims').get()!.n,1);
    assert.equal(sqlite.prepare('SELECT SUM(stock_reserved) AS n FROM wheel_prizes').get()!.n,1);
    await Promise.all([claimGuestSpinIfPresent(db,'user_demo_ref',a.claimToken),claimGuestSpinIfPresent(db,'user_demo_ref',a.claimToken)]);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM coupons').get()!.n,1);
    assert.equal(sqlite.prepare('SELECT SUM(stock_reserved) AS n FROM wheel_prizes').get()!.n,0);
    assert.equal(sqlite.prepare('SELECT SUM(stock_used) AS n FROM wheel_prizes').get()!.n,1);
    await assert.rejects(guestTrialSpin(env,input), /already claimed/i);
  } finally { sqlite.close(); }
});

test('guest claim reward failure rolls back hold and can be retried', async () => {
  const { env, db, sqlite } = setup();
  try {
    sqlite.exec("UPDATE users SET intro_available = 1, spin_tickets = spin_tickets + 1 WHERE id='user_demo_ref'");
    const g=await guestTrialSpin(env,{guestFingerprint:'guest-failure',ip:null});
    sqlite.exec("CREATE TRIGGER fail_coupon BEFORE INSERT ON coupons BEGIN SELECT RAISE(ABORT, 'injected coupon failure'); END");
    await assert.rejects(claimGuestSpinIfPresent(db,'user_demo_ref',g.claimToken), /injected/);
    assert.equal(sqlite.prepare('SELECT status FROM guest_spin_claims').get()!.status,'PENDING_AUTH');
    assert.equal(sqlite.prepare('SELECT SUM(stock_reserved) AS n FROM wheel_prizes').get()!.n,1);
    sqlite.exec('DROP TRIGGER fail_coupon');
    assert.ok(await claimGuestSpinIfPresent(db,'user_demo_ref',g.claimToken));
  } finally { sqlite.close(); }
});

test('concurrent hold expiry releases stock once and permits a fresh trial', async () => {
  const { env, db, sqlite } = setup();
  try {
    const input={guestFingerprint:'guest-expiry-1',ip:null};
    const old=await guestTrialSpin(env,input);
    sqlite.exec('UPDATE guest_spin_claims SET expires_at=1');
    await Promise.all([reclaimExpiredGuestHolds(db),reclaimExpiredGuestHolds(db)]);
    assert.equal(sqlite.prepare('SELECT SUM(stock_reserved) AS n FROM wheel_prizes').get()!.n,0);
    assert.notEqual((await guestTrialSpin(env,input)).claimToken,old.claimToken);
  } finally { sqlite.close(); }
});

test('one remaining ticket still permits concurrent replay without a second debit', async () => {
  const { env, sqlite } = setup();
  try {
    sqlite.exec('UPDATE users SET spin_tickets=1,purchase_tickets=1');
    const results = await Promise.all(Array.from({length: 6}, () => spinWheelAuthenticated(env, 'user_demo_ref', 'last-ticket')));
    assert.equal(new Set(results.map(r => r.reward.spinId)).size, 1);
    assert.equal(sqlite.prepare('SELECT spin_tickets FROM users').get()!.spin_tickets, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM wheel_spins').get()!.n, 1);
  } finally { sqlite.close(); }
});

test('ticket bonus reward is issued exactly once with concurrent replay', async () => {
  const { env, sqlite } = setup();
  try {
    sqlite.exec("UPDATE users SET spin_tickets=1,purchase_tickets=1; UPDATE wheel_prizes SET prize_type='TICKET_BONUS', ticket_bonus=3 WHERE code='CLUB_1_0'");
    const [a,b] = await Promise.all([spinWheelAuthenticated(env,'user_demo_ref','bonus'),spinWheelAuthenticated(env,'user_demo_ref','bonus')]);
    assert.equal(a.reward.spinId,b.reward.spinId);
    assert.equal(sqlite.prepare('SELECT spin_tickets FROM users').get()!.spin_tickets,3);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM coupons').get()!.n,0);
  } finally { sqlite.close(); }
});

test('stock update failure rolls back admitted spin and ticket debit', async () => {
  const { env, sqlite } = setup();
  try {
    sqlite.exec("CREATE TRIGGER fail_stock BEFORE UPDATE OF stock_used ON wheel_prizes BEGIN SELECT RAISE(ABORT, 'injected stock failure'); END");
    await assert.rejects(spinWheelAuthenticated(env,'user_demo_ref','stock-fault'), /injected/);
    assert.equal(sqlite.prepare('SELECT spin_tickets FROM users').get()!.spin_tickets,5);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM wheel_spins').get()!.n,0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM coupons').get()!.n,0);
    sqlite.exec('DROP TRIGGER fail_stock');
    await spinWheelAuthenticated(env,'user_demo_ref','stock-fault');
  } finally { sqlite.close(); }
});

test('guest reservation stock failure rolls back claim admission and retry succeeds', async () => {
  const { env, sqlite } = setup();
  try {
    const input={guestFingerprint:'guest-stock-failure',ip:null};
    sqlite.exec("CREATE TRIGGER fail_stock BEFORE UPDATE OF stock_reserved ON wheel_prizes BEGIN SELECT RAISE(ABORT, 'injected stock failure'); END");
    await assert.rejects(guestTrialSpin(env,input), /injected/);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM guest_spin_claims').get()!.n,0);
    sqlite.exec('DROP TRIGGER fail_stock');
    assert.ok(await guestTrialSpin(env,input));
  } finally { sqlite.close(); }
});

test('expiry status failure rolls back inventory release and retries exactly once', async () => {
  const { env, db, sqlite } = setup();
  try {
    await guestTrialSpin(env,{guestFingerprint:'guest-expiry-failure',ip:null});
    sqlite.exec("UPDATE guest_spin_claims SET expires_at=1; CREATE TRIGGER fail_expiry BEFORE UPDATE OF status ON guest_spin_claims BEGIN SELECT RAISE(ABORT, 'injected expiry failure'); END");
    await assert.rejects(reclaimExpiredGuestHolds(db), /injected/);
    assert.equal(sqlite.prepare('SELECT SUM(stock_reserved) AS n FROM wheel_prizes').get()!.n,1);
    assert.equal(sqlite.prepare('SELECT status FROM guest_spin_claims').get()!.status,'PENDING_AUTH');
    sqlite.exec('DROP TRIGGER fail_expiry');
    const results=await Promise.all([reclaimExpiredGuestHolds(db),reclaimExpiredGuestHolds(db)]);
    assert.equal(results.reduce((a,b)=>a+b,0),1);
  } finally { sqlite.close(); }
});

test('guest reward replay is actor-scoped and cannot replay as an authenticated spin', async () => {
  const { env, db, sqlite } = setup();
  try {
    sqlite.exec("UPDATE users SET intro_available = 1, spin_tickets = spin_tickets + 1 WHERE id='user_demo_ref'");
    const guest=await guestTrialSpin(env,{guestFingerprint:'guest-replay-owner',ip:null});
    const original=await claimGuestSpinIfPresent(db,'user_demo_ref',guest.claimToken);
    assert.deepEqual(await claimGuestSpinIfPresent(db,'user_demo_ref',guest.claimToken), original);
    assert.equal(await claimGuestSpinIfPresent(db,'other-user',guest.claimToken),null);
    const key=sqlite.prepare('SELECT idempotency_key FROM wheel_spins').get()!.idempotency_key as string;
    await assert.rejects(spinWheelAuthenticated(env,'user_demo_ref',key), /another actor or operation/);
    assert.equal(sqlite.prepare('SELECT spin_tickets FROM users').get()!.spin_tickets,5);
  } finally { sqlite.close(); }
});
