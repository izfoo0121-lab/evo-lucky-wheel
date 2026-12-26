import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyOtpAndLogin } from '../src/services/auth.service.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

function setup() {
  const { db, sqlite } = createD1Shim();
  const env = { ...createTestEnv(db), SMS_PROVIDER: 'twilio_verify', TWILIO_ACCOUNT_SID: 'test', TWILIO_AUTH_TOKEN: 'test', TWILIO_VERIFY_SERVICE_SID: 'test' };
  sqlite.prepare(`INSERT INTO otp_challenges (id, phone_e164, provider, expires_at, created_at) VALUES ('otp_test', '+14155550199', 'twilio_verify', ?, 0)`).run(Math.floor(Date.now() / 1000) + 300);
  const verify = () => verifyOtpAndLogin(env, { challengeId: 'otp_test', phone: '+14155550199', code: '123456' });
  const row = () => sqlite.prepare('SELECT * FROM otp_challenges WHERE id = ?').get('otp_test');
  return { sqlite, verify, row };
}

test('concurrent OTP requests admit at most five provider calls', async (t) => {
  const { sqlite, verify, row } = setup();
  t.after(() => sqlite.close());
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ status: 'pending' }); });
  const results = await Promise.allSettled(Array.from({ length: 10 }, verify));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 0);
  assert.equal(calls, 5);
  assert.equal(row()?.attempts, 5);
});

test('fifth admitted attempt can succeed', async (t) => {
  const { sqlite, verify, row } = setup();
  t.after(() => sqlite.close());
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: ++calls === 5 ? 'approved' : 'pending' }));
  for (let i = 0; i < 4; i++) await assert.rejects(verify(), { code: 'OTP_INVALID' });
  const result = await verify();
  assert.ok(result.token);
  assert.equal(row()?.attempts, 5);
  assert.equal(row()?.status, 'VERIFIED');
});

test('wrong concurrent responses cannot reopen a verified challenge', async (t) => {
  const { sqlite, verify, row } = setup();
  t.after(() => sqlite.close());
  const pending: Array<(response: Response) => void> = [];
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>((resolve) => pending.push(resolve)));
  const first = verify();
  const second = verify();
  while (pending.length < 2) await new Promise((resolve) => setImmediate(resolve));
  pending[0](Response.json({ status: 'approved' }));
  await first;
  pending[1](Response.json({ status: 'pending' }));
  await assert.rejects(second);
  assert.equal(row()?.status, 'VERIFIED');
});

test('failing exhausted request does not lock out an admitted valid response', async (t) => {
  const { sqlite, verify, row } = setup();
  t.after(() => sqlite.close());
  const pending: Array<(response: Response) => void> = [];
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>((resolve) => pending.push(resolve)));
  const results = Array.from({ length: 5 }, () => verify().then(() => true, () => false));
  while (pending.length < 5) await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(verify(), { code: 'OTP_LOCKED' });
  for (const resolve of pending.slice(0, 4)) resolve(Response.json({ status: 'pending' }));
  await Promise.all(results.slice(0, 4));
  pending[4](Response.json({ status: 'approved' }));
  assert.equal(await results[4], true);
  assert.equal(row()?.status, 'VERIFIED');
});

test('provider success after expiry cannot consume the challenge', async (t) => {
  const { sqlite, verify, row } = setup();
  t.after(() => sqlite.close());
  t.mock.method(globalThis, 'fetch', async () => {
    sqlite.prepare('UPDATE otp_challenges SET expires_at = 1').run();
    return Response.json({ status: 'approved' });
  });
  await assert.rejects(verify());
  assert.notEqual(row()?.status, 'VERIFIED');
});

test('provider errors count as attempts and never reopen terminal state', async (t) => {
  const { sqlite, verify, row } = setup();
  t.after(() => sqlite.close());
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('Provider unavailable'); });
  for (let i = 0; i < 5; i++) await assert.rejects(verify(), /Provider unavailable/);
  await assert.rejects(verify(), { code: 'OTP_LOCKED' });
  assert.equal(calls, 5);
  assert.equal(row()?.attempts, 5);
});

test('an existing expired or consumed challenge never contacts the provider', async (t) => {
  const { sqlite, verify, row } = setup();
  t.after(() => sqlite.close());
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ status: 'approved' }); });
  sqlite.prepare('UPDATE otp_challenges SET expires_at = 1').run();
  await assert.rejects(verify(), { code: 'OTP_EXPIRED' });
  assert.equal(row()?.status, 'EXPIRED');
  sqlite.prepare("UPDATE otp_challenges SET status = 'VERIFIED'").run();
  await assert.rejects(verify(), { code: 'OTP_ALREADY_USED' });
  assert.equal(row()?.status, 'VERIFIED');
  assert.equal(calls, 0);
});
