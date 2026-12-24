import { wheelPreview } from './d1-test-utils.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';
import { app } from '../src/index.ts';
import { bindTelegramToUser, loginWithTelegramMiniApp, sendOtpChallenge, verifyOtpAndLogin } from '../src/services/auth.service.ts';
import { guestTrialSpin, spinWheelAuthenticated, claimGuestSpinIfPresent, reclaimExpiredGuestHolds } from '../src/services/wheel.service.ts';

function setup(t: TestContext) {
  const { db, sqlite } = createD1Shim();
  t.after(() => sqlite.close());
  const env = createTestEnv(db);
  const send = (phone: string) => sendOtpChallenge(env, { phone, ip: null, turnstileToken: 'mock-pass' });
  const verify = (ch: Awaited<ReturnType<typeof send>>, guestClaimToken?: string) =>
    verifyOtpAndLogin(env, { challengeId: ch.challengeId, phone: ch.phoneE164, code: env.MOCK_OTP_CODE!, guestClaimToken });
  const webhook = (id: number, type = 'private') => app.request('/webhook/telegram', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': env.TG_WEBHOOK_SECRET ?? '' },
    body: JSON.stringify({ update_id: id, message: { from: { id: 42 }, chat: { type, id: 42 }, text: '/start sales_DAVID' } }),
  }, env);
  return { env, sqlite, send, verify, webhook };
}

test('two devices and two OTPs for one phone grant a single trial, no signup bonus', async t => {
  const { env, sqlite, send, verify } = setup(t);
  sqlite.exec("UPDATE wheel_prizes SET weight = 0 WHERE prize_type != 'COUPON_FIXED'");
  const phone = '+60123456780';
  const first = await send(phone);
  sqlite.exec('DELETE FROM rate_limits');
  const second = await send(phone);
  const spin = (guestFingerprint: string) => guestTrialSpin(env, { guestFingerprint, ip: null });
  const a = await spin('club-browser-one');
  const b = await spin('club-browser-two');
  const results = await Promise.all([verify(first, a.claimToken), verify(second, b.claimToken)]);
  assert.equal(results[0].user.id, results[1].user.id);
  assert.equal(results.filter(r => r.isNewMember).length, 1);
  assert.equal(results.filter(r => r.claimedReward).length, 1);
  assert.equal(results[0].user.spinTickets, 0);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM coupons WHERE user_id = ?').get(results[0].user.id)!.n, 1);
});

test('optional Telegram link is immutable in both directions under contention', async t => {
  const { env, send, verify, sqlite } = setup(t);
  const user = (await verify(await send('+60123456781'))).user;
  const other = (await verify(await send('+60123456782'))).user;
  const count = () => sqlite.prepare('SELECT count(*) n FROM users').get()!.n;
  const before = count();
  const login = (mockUserId: string) => loginWithTelegramMiniApp(env, { mockUserId });
  await assert.rejects(login('101'), { code: 'TG_PHONE_REQUIRED' });
  assert.equal(count(), before);
  const bind = (id: string, mockUserId: string) => bindTelegramToUser(env, id, { mockUserId });
  const race = await Promise.allSettled([bind(user.id, '101'), bind(other.id, '101')]);
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
  const owner = (await login('101')).user;
  assert.ok([user.id, other.id].includes(owner.id));
  assert.equal((await bind(owner.id, '101')).spinTickets, 1);
  await assert.rejects(bind(owner.id, '102'), { code: 'TG_ALREADY_BOUND' });
  assert.equal((await login('101')).user.id, owner.id);
  const free = owner.id === user.id ? other.id : user.id;
  const replace = await Promise.allSettled([bind(free, '102'), bind(free, '103')]);
  assert.equal(replace.filter(r => r.status === 'fulfilled').length, 1);
});

test('private webhook keeps salesman, ignores groups, retries failed delivery and deduplicates', async t => {
  const { env, webhook } = setup(t);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  env.TG_API_MODE = 'real';
  let attempts = 0;
  let link = '';
  globalThis.fetch = async (_, init) => {
    attempts++;
    link = JSON.parse(String(init?.body)).reply_markup.inline_keyboard[0][0].web_app.url;
    return Response.json({ ok: attempts > 1 });
  };
  assert.equal((await webhook(7, 'group')).status, 200);
  assert.equal(attempts, 0);
  assert.equal((await webhook(7)).status, 502);
  assert.equal((await webhook(7)).status, 200);
  assert.equal((await webhook(7)).status, 200);
  assert.equal(new URL(link).searchParams.get('sales'), 'DAVID');
  assert.equal(attempts, 2);
  delete env.TG_WEBHOOK_SECRET;
  assert.equal((await webhook(8)).status, 503);
  env.APP_ENV = 'production';
  const response = await app.request('/api/auth/otp/send', { method: 'POST', body: '{}' }, env);
  assert.equal(response.status, 503);
});

test('signup first gives one trial and a later guest claim cannot spend a purchase ticket', async t => {
  const { env, sqlite, send, verify } = setup(t);
  sqlite.exec("UPDATE wheel_prizes SET weight = 0 WHERE prize_type != 'COUPON_FIXED'");
  const phone = '+60123456785';
  const { user } = await verify(await send(phone));
  assert.equal(user.spinTickets, 1);
  const result = await spinWheelAuthenticated(env, user.id, 'first-draw');
  assert.equal(result.remainingTickets, 0);
  assert.deepEqual(await spinWheelAuthenticated(env, user.id, 'first-draw'), result);
  sqlite.prepare('UPDATE users SET spin_tickets = spin_tickets + 1 WHERE id = ?').run(user.id);
  const guest = await guestTrialSpin(env, { guestFingerprint: 'other-browser', ip: null });
  sqlite.exec('DELETE FROM rate_limits');
  const again = await verify(await send(phone), guest.claimToken);
  assert.equal(again.claimedReward, null);
  assert.equal(again.user.spinTickets, 1);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM coupons WHERE user_id = ?').get(user.id)!.n, 1);
});

test('member and guest compete for the same single introductory ticket', async t => {
  const { env, sqlite, send, verify } = setup(t);
  sqlite.exec("UPDATE wheel_prizes SET weight = 0 WHERE prize_type != 'COUPON_FIXED'");
  const { user } = await verify(await send('+60123456786'));
  const guest = await guestTrialSpin(env, { guestFingerprint: 'race-browser', ip: null });
  const results = await Promise.allSettled([
    claimGuestSpinIfPresent(env.DB, user.id, guest.claimToken),
    spinWheelAuthenticated(env, user.id, 'competing-draw'),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled' && r.value).length, 1);
  assert.equal(sqlite.prepare('SELECT spin_tickets FROM users WHERE id=?').get(user.id)!.spin_tickets, 0);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM wheel_spins WHERE user_id=?').get(user.id)!.n, 1);
});

test('failed issuance keeps OTP login, reserves for one member past expiry and retries exactly once', async t => {
  const { env, sqlite, send, verify } = setup(t);
  sqlite.exec("UPDATE wheel_prizes SET weight = 0 WHERE prize_type != 'COUPON_FIXED'");
  const g = await guestTrialSpin(env, { guestFingerprint: 'club-retry-claim', ip: null });
  const challenge = await send('+60123456791');
  sqlite.exec("CREATE TRIGGER fail_coupon BEFORE INSERT ON coupons BEGIN SELECT RAISE(ABORT, 'injected'); END");
  const member = await verify(challenge, g.claimToken);
  assert.ok(member.token);
  assert.equal(member.user.pendingGuestReward, true);
  assert.equal(member.user.spinTickets, 0);
  assert.equal(member.claimedReward, null);
  await assert.rejects(verify(challenge, g.claimToken), { code: 'OTP_ALREADY_USED' });
  await assert.rejects(spinWheelAuthenticated(env, member.user.id, 'blocked'), { code: 'GUEST_REWARD_PENDING' });
  sqlite.exec('DROP TRIGGER fail_coupon');
  const stranger = await verify(await send('+60123456792'), g.claimToken);
  assert.equal(stranger.claimedReward, null);
  const recover = (token: string) => app.request('/api/wheel/recover-guest', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ claimToken: g.claimToken }),
  }, env);
  assert.equal((await recover(stranger.token)).status, 404);
  sqlite.exec('UPDATE guest_spin_claims SET expires_at=1');
  assert.equal(await reclaimExpiredGuestHolds(env.DB), 0);
  const me = await app.request('/api/auth/me', { headers: { Authorization: 'Bearer ' + member.token } }, env);
  assert.equal((await me.json() as any).user.pendingGuestReward, true);
  const deliveries = await Promise.all([recover(member.token), recover(member.token), recover(member.token)]);
  const ids = new Set();
  for (const res of deliveries) {
    assert.equal(res.status, 200);
    const data = await res.json() as any;
    assert.equal(data.user.pendingGuestReward, false);
    assert.equal(data.user.spinTickets, 0);
    ids.add(data.claimedReward.spinId);
  }
  assert.equal(ids.size, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM coupons').get()!.n, 1);
  assert.equal(sqlite.prepare('SELECT SUM(stock_reserved) n FROM wheel_prizes').get()!.n, 0);
});

test('guest response lost then rescan recovers original active seller even when OTP came from another link', async t => {
  const { env, sqlite } = setup(t);
  sqlite.exec("INSERT INTO salesmen (id, name, code, created_at) VALUES ('d','David','DAVID',1),('j','Jason','JASON',1)");
  const spin = async (salesCode: string) => {
    const result = await app.request('/api/wheel/guest-spin', {
      method: 'POST', body: JSON.stringify({ preview:await wheelPreview(env), guestFingerprint: 'replay-seller', salesCode }),
    }, env);
    assert.equal(result.status, 200);
    return await result.json() as any;
  };
  const original = await spin('DAVID');
  const replay = await spin('JASON');
  assert.equal(original.claimToken, replay.claimToken);
  assert.equal(replay.salesCode, 'DAVID');
  const phone = '+60123456793';
  const otp = await sendOtpChallenge(env, { phone, ip: null, salesCode: 'JASON', turnstileToken: 'mock-pass' });
  const result = await verifyOtpAndLogin(env, { phone, challengeId: otp.challengeId, code: env.MOCK_OTP_CODE!,
    guestClaimToken: replay.claimToken });
  assert.ok(result.claimedReward);
  assert.equal(sqlite.prepare('SELECT salesman_id FROM salesman_acquisitions WHERE user_id = ?').get(result.user.id)!.salesman_id, 'd');
});

test('disabled original seller cannot transfer credit to rescan; expired guest can start with a new seller', async t => {
  const { env, sqlite, verify } = setup(t);
  sqlite.exec("INSERT INTO salesmen (id, name, code, created_at) VALUES ('d','David','DAVID',1),('j','Jason','JASON',1)");
  const draw = (guestFingerprint: string, salesCode: string) =>
    guestTrialSpin(env, { guestFingerprint, salesCode, ip: null });
  const original = await draw('disabled-source', 'DAVID');
  const expired = await draw('expired-source', 'DAVID');
  sqlite.prepare('UPDATE guest_spin_claims SET expires_at=1 WHERE claim_token=?').run(expired.claimToken);
  sqlite.exec("UPDATE salesmen SET is_active=0 WHERE id='d'");
  const fresh = await draw('expired-source', 'JASON');
  assert.notEqual(fresh.claimToken, expired.claimToken);
  assert.equal(fresh.salesCode, 'JASON');
  const send = (phone: string) => sendOtpChallenge(env, { phone, salesCode: 'JASON', ip: null, turnstileToken: 'mock-pass' });
  const disabled = await verify(await send('+60123456795'), original.claimToken);
  assert.ok(disabled.claimedReward);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM salesman_acquisitions').get()!.n, 0);
  await verify(await send('+60123456796'), fresh.claimToken);
  assert.equal(sqlite.prepare('SELECT salesman_id FROM salesman_acquisitions').get()!.salesman_id, 'j');
});

test('unknown seller can be corrected without another reservation, including on legacy cached trials', async t => {
  const { env, sqlite, verify } = setup(t);
  sqlite.exec("INSERT INTO salesmen (id, name, code, created_at) VALUES ('j','Jason','JASON',1)");
  const trial = await guestTrialSpin(env, { guestFingerprint: 'correct-source', salesCode: 'MISSING', ip: null });
  assert.equal(trial.salesCode, null);
  const status = async (claimToken: string) => {
    const response = await app.request('/api/wheel/guest-status', {
      method: 'POST', body: JSON.stringify({ claimToken }),
    }, env);
    assert.equal(response.status, 200);
    return response.json() as Promise<{ salesCode: string | null; expiresAt: number }>;
  };
  assert.deepEqual(await status(trial.claimToken), { salesCode: null, expiresAt: trial.expiresAt });
  const otp = await sendOtpChallenge(env, { phone: '+60123456797', ip: null, salesCode: 'JASON', turnstileToken: 'mock-pass' });
  const result = await verify(otp, trial.claimToken);
  assert.equal(result.claimedReward?.prize.id, trial.prize.id);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM guest_spin_claims').get()!.n, 1);
  assert.equal(sqlite.prepare('SELECT salesman_id FROM salesman_acquisitions').get()!.salesman_id, 'j');
  const owned = await guestTrialSpin(env, { guestFingerprint: 'keep-source', salesCode: 'JASON', ip: null });
  sqlite.exec("UPDATE salesmen SET is_active=0 WHERE id='j'");
  assert.equal((await status(owned.claimToken)).salesCode, 'JASON');
});

test('lost OTP response: only the owner can read an issued prize, without another grant or acquisition', async t => {
  const { env, sqlite, send, verify } = setup(t);
  sqlite.exec("INSERT INTO salesmen (id,name,code,created_at) VALUES ('a','Ana','ANA',1),('b','Ben','BEN',1)");
  sqlite.exec("UPDATE wheel_prizes SET weight=0 WHERE prize_type!='COUPON_FIXED'");
  const phone = '+60123456798';
  const trial = await guestTrialSpin(env, { guestFingerprint: 'interrupted-otp', salesCode: 'ANA', ip: null });
  const original = await verify(await send(phone), trial.claimToken);
  assert.ok(original.claimedReward?.coupon);
  sqlite.exec('UPDATE guest_spin_claims SET expires_at=1');
  const status = await app.request('/api/wheel/guest-status', {
    method: 'POST', body: JSON.stringify({ claimToken: trial.claimToken }),
  }, env);
  assert.deepEqual(await status.json(), { claimed: true });
  const other = await verify(await send('+60123456799'), trial.claimToken);
  assert.equal(other.claimedReward, null);
  assert.ok(!other.previousGuestReward);
  sqlite.exec('DELETE FROM rate_limits');
  const retry = await sendOtpChallenge(env, { phone, ip: null, salesCode: 'BEN', turnstileToken: 'mock-pass' });
  const replay = await verify(retry, trial.claimToken);
  assert.equal(replay.isNewMember, false);
  assert.deepEqual(replay.claimedReward, original.claimedReward);
  sqlite.exec('DELETE FROM rate_limits');
  const fresh = await verify(await send(phone));
  assert.equal(fresh.claimedReward, null);
  assert.deepEqual(fresh.previousGuestReward, original.claimedReward);
  assert.equal(fresh.user.spinTickets, original.user.spinTickets);
  for (const table of ['coupons', 'wheel_spins', 'salesman_acquisitions']) {
    assert.equal(sqlite.prepare('SELECT count(*) n FROM ' + table).get()!.n, 1);
  }
  assert.equal(sqlite.prepare('SELECT salesman_id FROM salesman_acquisitions').get()!.salesman_id, 'a');
  assert.equal(sqlite.prepare('SELECT sum(stock_used) n FROM wheel_prizes').get()!.n, 1);
});
