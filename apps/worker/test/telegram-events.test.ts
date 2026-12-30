import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { bindTelegramToUser } from '../src/services/auth.service.ts';
import { confirmVoucher, lockVoucher } from '../src/services/club-redemptions.ts';
import { createSalesman } from '../src/services/salesman.service.ts';
import { dispatchTelegramAlerts, setTelegramAlerts } from '../src/services/telegram-alerts.ts';
import { createGrant, updateAccess } from '../src/services/ticket-grants.service.ts';
import { issueVoucherCode } from '../src/services/voucher-codes.ts';
import { spinWheelAuthenticated } from '../src/services/wheel.service.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

const member = 'member-alert';
const memberCode = 'ALERT01';
const chat = '100000101';
const migration = '0011_telegram_alerts.sql';

async function setup(t: TestContext, beforeMigration?: string) {
  const { db, sqlite } = createD1Shim(beforeMigration);
  t.after(() => sqlite.close());
  const env = createTestEnv(db);
  sqlite.prepare(`INSERT INTO users (id,phone_e164,referral_code,spin_tickets,intro_available,created_at,updated_at)
    VALUES (?, '+14155550101', ?, 1, 1, unixepoch(), unixepoch())`).run(member, memberCode);
  const { salesman } = await createSalesman(env, { name: 'EVO', code: 'EVO01' });
  await updateAccess(env, salesman.id, { password: crypto.randomUUID(), dailyLimit: 10, totalLimit: 10 });
  const bind = () => bindTelegramToUser(env, member, { mockUserId: chat });
  const clock = Math.floor(Date.now()/1000);
  // Issuance uses Date.now(), while voucher eligibility uses SQLite's unixepoch().
  // Keep both on the same second even when a test spans a real clock tick.
  t.mock.method(Date, 'now', () => clock * 1000);
  sqlite.function('unixepoch',()=>clock);
  const subscribe = (enabled = true, update = 1, offset = 100) => setTelegramAlerts(db, chat, enabled, update, clock+offset);
  const enable = async () => {
    await bind();
    assert.equal(await subscribe(), 'enabled');
  };
  const grant = (invoice = 'INV-001', key = 'grant-001') =>
    createGrant(env, salesman.id, 1, { memberCode, saleReference: invoice, purchaseQuantity: 1 }, key);
  const spin = (key = 'spin-001') => spinWheelAuthenticated(env, member, key);
  const events = () => sqlite.prepare('SELECT * FROM telegram_alerts ORDER BY kind,source_id').all();
  const tickets = () => sqlite.prepare('SELECT spin_tickets FROM users WHERE id=?').get(member)!.spin_tickets;
  return { env, sqlite, seller: salesman.id, bind, subscribe, enable, grant, spin, events, tickets };
}

test('private opt-in requires a linked phone member and never backfills earlier activity', async t => {
  const s = await setup(t);
  assert.equal(await s.subscribe(), 'unlinked');
  await s.bind();
  await s.grant();
  await s.spin();
  assert.deepEqual(s.events(), []);
  assert.equal(await s.subscribe(true, 2), 'enabled');
  assert.deepEqual(s.events(), []);
  const [a, b] = await Promise.all([s.grant('INV-002', 'grant-002'), s.grant('INV-002', 'grant-002')]);
  assert.equal(a.grant.id, b.grant.id);
  assert.notEqual(a.replayed, b.replayed);
  await assert.rejects(s.grant('INV-002', 'grant-003'), { code: 'SALE_REFERENCE_EXISTS' });
  const rows = s.events();
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.kind, 'GRANT');
  assert.equal(row.source_id, a.grant.id);
  assert.equal(row.chat_id, chat);
  assert.equal(row.user_id, member);
  assert.equal(row.state, 'pending');
  assert.equal(Number(row.deadline) - Number(row.due_at), 3600);
  assert.equal(s.tickets(), 2);
});

test('binding alone never enables alerts and legacy coupons do not trigger Club reminders', async t => {
  const s = await setup(t);
  await s.bind();
  await s.spin();
  await s.grant();
  assert.deepEqual(s.events(), []);
  assert.equal(await s.subscribe(), 'enabled');
  const legacyId = 'user_demo_ref';
  const legacyChat = String(s.sqlite.prepare('SELECT telegram_id FROM users WHERE id=?').get(legacyId)!.telegram_id);
  assert.equal(await setTelegramAlerts(s.env.DB, legacyChat, true, 10, Math.floor(Date.now()/1000)+1), 'enabled');
  s.sqlite.exec("UPDATE wheel_prizes SET weight=0 WHERE pool='LEGACY' AND code!='OFF5'");
  const legacy = await spinWheelAuthenticated(s.env, legacyId, 'legacy-spin');
  assert.equal(legacy.reward.prize.pool, 'LEGACY');
  assert.ok(legacy.reward.coupon);
  assert.deepEqual(s.events(), []);
  await s.spin('spin-002');
  assert.deepEqual(s.events().map(r => r.chat_id), [chat, chat]);
});

test('welcome and purchase vouchers schedule one receipt and one expiry reminder each despite replay', async t => {
  const s = await setup(t);
  await s.enable();
  for (const pool of ['WELCOME', 'PURCHASE']) {
    if (pool === 'PURCHASE') await s.grant();
    const key = 'spin-' + pool;
    const { reward } = await s.spin(key);
    assert.equal(reward.prize.pool, pool);
    const coupon = reward.coupon!;
    assert.equal((await s.spin(key)).reward.coupon!.id, coupon.id);
    const jobs = s.events().filter(row => row.source_id === coupon.id);
    assert.deepEqual(jobs.map(row => row.kind), ['EXPIRY', 'VOUCHER']);
    for (const job of jobs) {
      assert.equal(job.user_id, member);
      assert.equal(job.chat_id, chat);
      assert.equal(job.state, 'pending');
    }
    const [expiry, receipt] = jobs;
    assert.equal(expiry!.deadline, coupon.expiresAt);
    assert.equal(expiry!.due_at, coupon.expiresAt - 86400);
    assert.equal(Number(receipt!.deadline) - Number(receipt!.due_at), 3600);
  }
  assert.equal(s.events().length, 5);
  assert.equal(s.tickets(), 0);
});

test('an aborted issuance rolls back both queued events, coupon, spin and ticket debit', async t => {
  const s = await setup(t);
  await s.enable();
  // Abort after both notification INSERTs, not before the source trigger runs.
  s.sqlite.exec(`CREATE TEMP TRIGGER reject_expiry AFTER INSERT ON telegram_alerts
    WHEN NEW.kind='EXPIRY' BEGIN SELECT RAISE(ABORT,'injected expiry failure'); END`);
  await assert.rejects(s.spin(), /injected expiry failure/);
  assert.deepEqual(s.events(), []);
  assert.equal(s.tickets(), 1);
  for (const table of ['coupons', 'wheel_spins']) {
    assert.equal(s.sqlite.prepare('SELECT count(*) n FROM ' + table).get()!.n, 0);
  }
  s.sqlite.exec('DROP TRIGGER reject_expiry');
  await s.spin();
  assert.equal(s.events().length, 2);
  assert.equal(s.tickets(), 0);
});

test('stop cancels queued events and delayed opt-ins cannot override or revive them', async t => {
  const s = await setup(t);
  await s.enable();
  await s.grant();
  await s.spin();
  assert.equal(await s.subscribe(false, 3), 'disabled');
  assert.equal(await s.subscribe(true, 2), 'disabled');
  assert.equal(await s.subscribe(true, 3), 'disabled');
  assert.equal(await s.subscribe(true, 10, 99), 'disabled');
  await s.grant('INV-002', 'grant-002');
  assert.equal(await s.subscribe(true, 1, 101), 'enabled');
  assert.deepEqual(s.events().map(r => r.state), ['cancelled', 'cancelled', 'cancelled']);
  await s.grant('INV-003', 'grant-003');
  assert.equal(s.events().filter(r => r.state === 'pending').length, 1);
});

for (const change of ['telegram_id=NULL', "phone_e164='+14155550102'", "status='SUSPENDED'"]) {
  test('account change revokes consent and cancels pending alerts: ' + change.split('=')[0], async t => {
    const s = await setup(t);
    await s.enable();
    await s.grant();
    await s.spin();
    s.sqlite.prepare('UPDATE users SET ' + change + ' WHERE id=?').run(member);
    const setting = s.sqlite.prepare('SELECT user_id,enabled FROM telegram_alert_settings WHERE chat_id=?').get(chat)!;
    assert.equal(setting.enabled, 0);
    assert.equal(setting.user_id, null);
    assert.deepEqual(s.events().map(r => r.state), ['cancelled', 'cancelled', 'cancelled']);
    s.sqlite.prepare("UPDATE users SET status='ACTIVE' WHERE id=?").run(member);
    await s.bind();
    await s.grant('INV-002', 'grant-002');
    assert.equal(s.events().length, 3);
  });
}

test('successful redemption cancels only the pending alerts of that coupon', async t => {
  const s = await setup(t);
  await s.enable();
  const coupon = (await s.spin()).reward.coupon!;
  await s.grant();
  await s.spin('spin-002');
  const pair = await issueVoucherCode(s.env, member, coupon.id);
  const { lock } = await lockVoucher(s.env, s.seller, 1, { code: pair.pin, memberCode });
  assert.equal(s.events().filter(r => r.state === 'pending').length, 5);
  await confirmVoucher(s.env, s.seller, 1, String(lock.id), {
    memberCode, saleReference: 'INV-001', quantity: 1, amountCents: 5200, confirmed: true, stacked: false,
  });
  assert.equal(s.events().length, 5);
  for (const row of s.events()) assert.equal(row.state, row.source_id === coupon.id ? 'cancelled' : 'pending');
});

test('0011 preserves populated records and never queues historical grants or vouchers', async t => {
  const s = await setup(t, migration);
  await s.bind();
  // Model the original pre-0011 write. Today's grant service requires 0016.
  s.sqlite.prepare(`INSERT INTO ticket_grants(id,request_key,salesman_id,token_version,user_id,
    member_code,masked_phone,sale_reference,purchase_quantity,created_at,singapore_day)
    VALUES('GRANT_A','grant-001',?,1,?,?,'*******0101','INV-001',1,unixepoch(),date(unixepoch(),'unixepoch','+8 hours'))`)
    .run(s.seller,member,memberCode);
  await s.spin();
  const snapshot = () => ['users','ticket_grants','coupons','coupon_terms','wheel_spins']
    .map(table => s.sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY 1').all());
  const before = snapshot();
  s.sqlite.exec(readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8'));
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(s.sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(s.sqlite.prepare('SELECT * FROM telegram_alert_settings').all(), []);
  assert.deepEqual(s.events(), []);
  s.sqlite.exec(readFileSync(new URL('../migrations/0016_ticket_grant_integrity.sql',import.meta.url),'utf8'));
  assert.equal(await s.subscribe(), 'enabled');
  await s.grant();
  await s.spin();
  assert.deepEqual(s.events(), []);
  await s.spin('spin-002');
  assert.equal(s.events().length, 2);
});

test('a grant sends one Malay wheel link to its member without customer or invoice details',async t=>{
  const s=await setup(t);
  await s.enable();
  await s.grant();
  await s.grant();
  s.env.WEBAPP_PUBLIC_URL='https://club.example/';
  s.env.TG_API_MODE='real';
  const messages:any[]=[];
  t.mock.method(globalThis,'fetch',async (_:unknown,init:RequestInit)=>{
    messages.push(JSON.parse(String(init.body)));
    return Response.json({ok:true});
  });
  await dispatchTelegramAlerts(s.env);
  assert.equal(messages.length,1);
  assert.equal(messages[0].chat_id,chat);
  assert.match(messages[0].text,/1 putaran baharu/);
  assert.doesNotMatch(JSON.stringify(messages),/INV-001|ALERT01|14155550101/);
  assert.equal(new URL(messages[0].reply_markup.inline_keyboard[0][0].web_app.url).searchParams.get('view'),'wheel');
});
