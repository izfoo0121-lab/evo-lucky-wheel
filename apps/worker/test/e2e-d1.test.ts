import { wheelPreview } from './d1-test-utils.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';
import { app } from '../src/index.ts';
import type { Env } from '../src/types.ts';


async function req(
  env: Env,
  method: string,
  urlPath: string,
  body?: unknown,
  headers: Record<string, string> = {}
) {
  const init: RequestInit = {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  };
  const res = await app.fetch(new Request(`http://localhost${urlPath}`, init), env);
  const json = await res.json();
  return { status: res.status, json: json as any };
}

test('Full E2E MVP flow: guest spin -> OTP verify & claim -> tasks -> agent redeem -> commission & withdraw', async () => {
  const { db, sqlite } = createD1Shim();
  const env = createTestEnv(db);

  // Ensure deterministic coupon prize for the guest spin in this test by disabling non-coupon prizes temporarily
  sqlite.exec("UPDATE wheel_prizes SET weight = 0 WHERE prize_type != 'COUPON_FIXED'");

  // 1. Health check
  const health = await req(env, 'GET', '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  // 2. Guest trial spin ("先试玩转盘，领奖再验证")
  const gSpin = await req(env, 'POST', '/api/wheel/v2/guest-spin', {
    guestRevision:1, preview:await wheelPreview(env), guestFingerprint: 'gfp_test_visitor_001',
    refCode: 'DEMO888',
    utmSource: 'whatsapp',
  });
  assert.equal(gSpin.status, 200);
  assert.ok(gSpin.json.claimToken);
  assert.equal(gSpin.json.prize.prizeType, 'COUPON_FIXED');

  // 3. Send OTP (with Turnstile mock)
  const otpSend = await req(env, 'POST', '/api/auth/otp/send', {
    phone: '+14155550123',
    turnstileToken: 'mock-pass',
  });
  assert.equal(otpSend.status, 200);
  assert.equal(otpSend.json.debugCode, '123456');

  // Immediately retrying OTP send must hit 60s cooldown
  const otpCooldown = await req(env, 'POST', '/api/auth/otp/send', {
    phone: '+14155550123',
    turnstileToken: 'mock-pass',
  });
  assert.equal(otpCooldown.status, 429);

  // 4. Verify OTP + Claim Guest Spin + Bind DEMO888 Referrer
  const otpVerify = await req(env, 'POST', '/api/auth/otp/verify', {
    challengeId: otpSend.json.challengeId,
    phone: '+14155550123',
    code: '123456',
    refCode: 'DEMO888',
    guestClaimToken: gSpin.json.claimToken,
  });
  assert.equal(otpVerify.status, 200);
  const userToken = otpVerify.json.token;
  assert.ok(userToken);
  assert.equal(otpVerify.json.user.referredByUserId, 'user_demo_ref');
  assert.ok(otpVerify.json.claimedReward?.coupon?.code);
  // Exercise the pre-Club agent workflow with a historical coupon only.
  const couponCode = 'LEGACY-E2E';
  sqlite.prepare(`INSERT INTO coupons (id,code,user_id,prize_id,title,expires_at,created_at)
    SELECT 'legacy_e2e',?,user_id,'prize_cash_5','Legacy',expires_at,created_at FROM coupons WHERE code=?`)
    .run(couponCode,otpVerify.json.claimedReward.coupon.code);

  // 5. Daily check-in + Share click + TG bind + Channel verification
  const checkin = await req(env, 'POST', '/api/tasks/checkin', undefined, {
    Authorization: `Bearer ${userToken}`,
  });
  assert.equal(checkin.status, 200);
  assert.equal(checkin.json.streak, 1);

  const share1 = await req(env, 'POST', '/api/tasks/share-click', {
    refCode: otpVerify.json.user.referralCode,
    visitorFingerprint: 'visitor_a',
  });
  assert.equal(share1.status, 200);
  assert.equal(share1.json.todayUniqueClicks, 1);
  assert.equal(share1.json.rewardGranted, false);

  const share2 = await req(env, 'POST', '/api/tasks/share-click', {
    refCode: otpVerify.json.user.referralCode,
    visitorFingerprint: 'visitor_b',
  });
  assert.equal(share2.status, 200);
  assert.equal(share2.json.todayUniqueClicks, 2);
  assert.equal(share2.json.rewardGranted, true);

  const notJoined = await req(env, 'POST', '/api/auth/otp/send', {
    phone: '+14155550124', turnstileToken: 'mock-pass',
  });
  const second = await req(env, 'POST', '/api/auth/otp/verify', {
    phone: '+14155550124', challengeId: notJoined.json.challengeId, code: env.MOCK_OTP_CODE,
  });
  const secondSession = { Authorization: 'Bearer ' + second.json.token };
  await req(env, 'POST', '/api/auth/telegram/bind', { mockUserId: 'nonmember_999' }, secondSession);
  const rejected = await req(env, 'POST', '/api/tasks/tg-channel/verify', undefined, secondSession);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.json.error.code, 'CHANNEL_NOT_JOINED');

  // A channel subscription is optional and never grants tickets.
  await req(
    env,
    'POST',
    '/api/auth/telegram/bind',
    { mockUserId: '888999', mockUsername: 'verified_member' },
    { Authorization: `Bearer ${userToken}` }
  );
  const chOk = await req(env, 'POST', '/api/tasks/tg-channel/verify', undefined, {
    Authorization: `Bearer ${userToken}`,
  });
  assert.equal(chOk.status, 200);
  assert.equal(chOk.json.verified, true);
  assert.equal(chOk.json.rewardTicketsGranted, 0);

  // 6. Authenticated wheel spin with idempotency
  const spinRes1 = await req(
    env,
    'POST',
    '/api/wheel/spin',
    {preview:await wheelPreview(env,'LEGACY')},
    { Authorization: `Bearer ${userToken}`, 'Idempotency-Key': 'spin-idem-1' }
  );
  assert.equal(spinRes1.status, 200);
  const spinRes2 = await req(
    env,
    'POST',
    '/api/wheel/spin',
    {preview:await wheelPreview(env,'LEGACY')},
    { Authorization: `Bearer ${userToken}`, 'Idempotency-Key': 'spin-idem-1' }
  );
  assert.equal(spinRes2.status, 200);
  assert.equal(spinRes2.json.reward.spinId, spinRes1.json.reward.spinId);

  // 7. Offline Agent Login & Redemption -> triggers Level-1 Commission for DEMO888
  const agentLogin = await req(env, 'POST', '/api/agent/login', {
    agentCode: 'AGENT01',
    pin: '888888',
  });
  assert.equal(agentLogin.status, 200);
  const agentToken = agentLogin.json.token;

  const lookup = await req(
    env,
    'GET',
    `/api/agent/coupons/${encodeURIComponent(couponCode)}`,
    undefined,
    { Authorization: `Bearer ${agentToken}` }
  );
  assert.equal(lookup.status, 200);
  assert.equal(lookup.json.coupon.status, 'ISSUED');

  const redeem = await req(
    env,
    'POST',
    '/api/agent/redeem',
    { couponCode, dealAmountCents: 10000, notes: 'POS-1001' },
    { Authorization: `Bearer ${agentToken}`, 'Idempotency-Key': 'rdm-idem-1' }
  );
  assert.equal(redeem.status, 200);
  assert.equal(redeem.json.redemption.dealAmountCents, 10000);
  assert.equal(redeem.json.commissions.length, 1);
  assert.equal(redeem.json.commissions[0].beneficiaryUserId, 'user_demo_ref');
  assert.equal(redeem.json.commissions[0].commissionCents, 800); // 8% of $100.00 = $8.00
  assert.equal(redeem.json.commissions[0].status, 'PENDING');

  // Re-redeeming same coupon with a different idempotency key must fail cleanly (409)
  const dupRedeem = await req(
    env,
    'POST',
    '/api/agent/redeem',
    { couponCode, dealAmountCents: 10000 },
    { Authorization: `Bearer ${agentToken}`, 'Idempotency-Key': 'rdm-idem-2' }
  );
  assert.equal(dupRedeem.status, 409);

  // 8. Admin settles mature commissions -> DEMO888 pending $8.00 moves to available $8.00
  const settle = await req(env, 'POST', '/api/admin/settle-commissions', undefined, {
    'X-Admin-Key': 'test-admin-key',
  });
  assert.equal(settle.status, 200);
  assert.equal(settle.json.settledCount, 1);
  assert.equal(settle.json.settledCents, 800);

  const walletRow = sqlite
    .prepare('SELECT pending_cents, available_cents FROM wallet_accounts WHERE user_id = ?')
    .get('user_demo_ref') as { pending_cents: number; available_cents: number };
  assert.equal(walletRow.pending_cents, 0);
  assert.equal(walletRow.available_cents, 800);

  // 9. Telegram Bot Webhook secret verification
  const badWebhook = await req(env, 'POST', '/webhook/telegram', { update_id: 1 });
  assert.equal(badWebhook.status, 401);

  const okWebhook = await req(
    env,
    'POST',
    '/webhook/telegram',
    {
      update_id: 2,
      message: {
        message_id: 10,
        from: { id: 12345 },
        chat: { id: 12345, type: 'private' },
        text: '/start ref_DEMO888',
      },
    },
    { 'X-Telegram-Bot-Api-Secret-Token': 'test-webhook-secret' }
  );
  assert.equal(okWebhook.status, 200);
  assert.equal(okWebhook.json.ok, true);
});
