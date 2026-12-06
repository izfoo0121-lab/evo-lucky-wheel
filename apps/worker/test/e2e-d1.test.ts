import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { app } from '../src/index.ts';
import type { Env } from '../src/types.ts';

function createD1Shim() {
  const sqlite = new DatabaseSync(':memory:');
  const migrationSql = fs.readFileSync(
    path.resolve(import.meta.dirname, '../migrations/0001_init.sql'),
    'utf8'
  );
  const seedSql = fs.readFileSync(
    path.resolve(import.meta.dirname, '../seed.sql'),
    'utf8'
  );
  sqlite.exec(migrationSql);
  sqlite.exec(seedSql);

  const normalizeBindings = (args: unknown[]) =>
    args.map((v) => (v === undefined ? null : v));

  const dbShim = {
    prepare(sql: string) {
      let boundArgs: unknown[] = [];
      const stmt = sqlite.prepare(sql);
      const api = {
        bind(...args: unknown[]) {
          boundArgs = normalizeBindings(args);
          return api;
        },
        async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
          const row = stmt.get(...(boundArgs as [])) as Record<string, unknown> | undefined;
          if (!row) return null;
          if (colName) return (row[colName] as T) ?? null;
          return row as T;
        },
        async all<T = Record<string, unknown>>() {
          const results = stmt.all(...(boundArgs as [])) as T[];
          return { results, success: true, meta: { changes: 0 } };
        },
        async run() {
          const info = stmt.run(...(boundArgs as []));
          return {
            success: true,
            meta: { changes: Number(info.changes ?? 0) },
          };
        },
      };
      return api;
    },
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
  };

  return { sqlite, db: dbShim as unknown as D1Database };
}

function createTestEnv(db: D1Database): Env {
  return {
    DB: db,
    APP_ENV: 'local',
    JWT_SECRET: 'test-jwt-secret-key-32-chars-minimum',
    ADMIN_API_KEY: 'test-admin-key',
    SMS_PROVIDER: 'mock',
    ALLOW_MOCK_OTP: 'true',
    MOCK_OTP_CODE: '123456',
    TURNSTILE_MODE: 'mock',
    TG_API_MODE: 'mock',
    TG_BOT_TOKEN: '123456:test-bot-token',
    TG_BOT_USERNAME: 'TestGrowthBot',
    TG_WEBHOOK_SECRET: 'test-webhook-secret',
    TG_CHANNEL_ID: '@test_channel',
    TG_CHANNEL_URL: 'https://t.me/test_channel',
    WEBAPP_PUBLIC_URL: 'http://127.0.0.1:8788',
    COMMISSION_SETTLE_DELAY_HOURS: '0',
  };
}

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
  const gSpin = await req(env, 'POST', '/api/wheel/guest-spin', {
    guestFingerprint: 'gfp_test_visitor_001',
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
  const couponCode = otpVerify.json.claimedReward.coupon.code as string;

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

  // Bind TG (mock nonmember first -> expect 400 CHANNEL_NOT_JOINED, then valid member)
  await req(
    env,
    'POST',
    '/api/auth/telegram/bind',
    { mockUserId: 'nonmember_999' },
    { Authorization: `Bearer ${userToken}` }
  );
  const chFail = await req(env, 'POST', '/api/tasks/tg-channel/verify', undefined, {
    Authorization: `Bearer ${userToken}`,
  });
  assert.equal(chFail.status, 400);
  assert.equal(chFail.json.error.code, 'CHANNEL_NOT_JOINED');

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
  assert.equal(chOk.json.rewardTicketsGranted, 2);

  // 6. Authenticated wheel spin with idempotency
  const spinRes1 = await req(
    env,
    'POST',
    '/api/wheel/spin',
    {},
    { Authorization: `Bearer ${userToken}`, 'Idempotency-Key': 'spin-idem-1' }
  );
  assert.equal(spinRes1.status, 200);
  const spinRes2 = await req(
    env,
    'POST',
    '/api/wheel/spin',
    {},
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
        chat: { id: 12345, type: 'private' },
        text: '/start ref_DEMO888',
      },
    },
    { 'X-Telegram-Bot-Api-Secret-Token': 'test-webhook-secret' }
  );
  assert.equal(okWebhook.status, 200);
  assert.equal(okWebhook.json.ok, true);
});
