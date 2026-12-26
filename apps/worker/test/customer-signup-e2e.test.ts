import { wheelPreview } from './d1-test-utils.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from '../src/index.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

test('customer draw and phone signup completes salesman acquisition without redemption or wallet operations', async (t) => {
  const { db, sqlite } = createD1Shim();
  t.after(() => sqlite.close());
  const env = createTestEnv(db);
  const request = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, env);
    return { status: response.status, data: await response.json() as any };
  };
  const owner = { 'X-Admin-Key': env.ADMIN_API_KEY! };
  const salesman = await request('/api/admin/salesmen', { name: 'Signup test', code: 'SIGNUP_TEST' }, owner);
  assert.equal(salesman.status, 201);
  const menu = await request('/api/wheel/prizes');
  assert.equal(menu.data.guestPaused, false);
  const spin = await request('/api/wheel/v2/guest-spin', {
    guestRevision:menu.data.guestRevision, preview:await wheelPreview(env), guestFingerprint: 'customer-signup-e2e',
  });
  assert.equal(spin.status, 200);
  const phone = '+14155550931';
  const sent = await request('/api/auth/otp/send', { phone, salesCode: 'SIGNUP_TEST', turnstileToken: 'mock-pass' });
  assert.equal(sent.status, 200);
  const verification = { phone, challengeId: sent.data.challengeId, code: '123456', guestClaimToken: spin.data.claimToken };
  assert.equal((await request('/api/auth/otp/verify', { ...verification, code: '000000' })).status, 401);
  assert.equal((await request('/api/admin/salesmen', undefined, owner)).data.totalVerified, 0);
  const verified = await request('/api/auth/otp/verify', verification);
  assert.equal(verified.status, 200);
  assert.equal(verified.data.user.phoneE164, phone);
  assert.ok(verified.data.claimedReward);
  const me = await request('/api/auth/me', undefined, { Authorization: `Bearer ${verified.data.token}` });
  assert.equal(me.status, 200);
  assert.equal(me.data.user.id, verified.data.user.id);
  const counted = await request('/api/admin/salesmen', undefined, owner);
  assert.equal(counted.data.totalVerified, 1);
  assert.equal(counted.data.salesmen[0].verifiedCount, 1);
  assert.notEqual((await request('/api/auth/otp/verify', verification)).status, 200);
  // Allow another send in this isolated database, then exercise returning-user login.
  sqlite.exec('DELETE FROM rate_limits');
  const repeat = await request('/api/auth/otp/send', { phone, salesCode: 'SIGNUP_TEST', turnstileToken: 'mock-pass' });
  const login = await request('/api/auth/otp/verify', { phone, code: '123456', challengeId: repeat.data.challengeId });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.id, verified.data.user.id);
  assert.equal((await request('/api/admin/salesmen', undefined, owner)).data.totalVerified, 1);
  for (const table of ['redemptions', 'commissions', 'ledger_entries', 'withdrawals']) {
    assert.equal(sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n, 0);
  }
});
