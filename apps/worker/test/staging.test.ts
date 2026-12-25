import { wheelPreview } from './d1-test-utils.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { app } from '../src/index.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

function setup(t: TestContext) {
  const { db, sqlite } = createD1Shim();
  t.after(() => sqlite.close());
  const phone = '+14155550100';
  const env = {
    ...createTestEnv(db), APP_ENV: 'staging', SMS_PROVIDER: 'staging_owner',
    ALLOW_MOCK_OTP: 'false', MOCK_OTP_CODE: undefined,
    STAGING_OTP_PHONES: JSON.stringify([phone]), STAGING_OTP_SECRET: crypto.randomUUID(),
    TURNSTILE_SITE_KEY: crypto.randomUUID(), TURNSTILE_SECRET_KEY: crypto.randomUUID(),
    TURNSTILE_MODE: 'real', ADMIN_API_KEY: crypto.randomUUID(),
  };
  let pass = true;
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(String(url));
    return Response.json({ success: pass });
  });
  const post = (path: string, body: unknown, admin = false) => app.request('/api/' + path, {
    method: 'POST', headers: admin ? { 'X-Admin-Key': env.ADMIN_API_KEY } : {},
    body: JSON.stringify(body),
  }, env);
  const send = (number = phone) => post('auth/otp/send', { phone: number, turnstileToken: 'challenge' });
  const view = (admin = true) => post('admin/staging-otp', { phone }, admin);
  const verify = (challengeId: string, code: string) => post('auth/otp/verify', { phone, challengeId, code });
  return { env, sqlite, phone, send, view, verify, requests, failTurnstile: () => { pass = false; } };
}

test('staging OTP: exact allowlist, Turnstile, owner-only delivery and one-time use', async t => {
  const s = setup(t);
  assert.equal((await s.send('+14155550101')).status, 200);
  const sent = await s.send('+1 (415) 555-0100');
  assert.equal(sent.status, 200);
  const data = await sent.json() as any;
  assert.equal(data.provider, 'staging_owner');
  assert.equal(data.debugCode, undefined);
  assert.equal(data.code, undefined);
  assert.equal((await s.send()).status, 429);
  assert.equal((await s.view(false)).status, 403);
  const owner = await s.view();
  assert.equal(owner.headers.get('cache-control'), 'no-store');
  const { code } = await owner.json() as any;
  assert.match(code, /^\d{6}$/);
  const config = JSON.stringify(await (await app.request('/api/auth/config', {}, s.env)).json());
  assert.ok(!config.includes(s.phone) && !config.includes(s.env.STAGING_OTP_SECRET));
  assert.ok(s.requests.length && s.requests.every(url => url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify'));
  assert.equal((await s.verify(data.challengeId, code === '000000' ? '111111' : '000000')).status, 401);
  const responses = await Promise.all([s.verify(data.challengeId, code), s.verify(data.challengeId, code)]);
  assert.equal(responses.filter(r => r.ok).length, 1);
  assert.equal((await s.view()).status, 404);
  assert.equal(s.sqlite.prepare('SELECT count(*) n FROM users WHERE phone_e164=?').get(s.phone)!.n, 1);
});

test('staging OTP rejects malformed or missing settings and non-staging environments', async t => {
  const s = setup(t);
  for (const settings of [
    { SMS_PROVIDER: 'webhook' }, { SMS_PROVIDER: 'mock' }, { APP_ENV: 'production' }, { APP_ENV: 'local' }, { ALLOW_MOCK_OTP: 'true' },
    { TURNSTILE_MODE: 'mock' }, { STAGING_OTP_SECRET: '' }, { ADMIN_API_KEY: '' },
    { STAGING_OTP_PHONES: '' }, { STAGING_OTP_PHONES: '[]' },
    { STAGING_OTP_PHONES: JSON.stringify([s.phone, '*']) },
  ]) {
    const original = { ...s.env };
    Object.assign(s.env, settings);
    assert.equal((await s.send()).status, 503);
    assert.ok(!(await s.view()).ok);
    Object.assign(s.env, original);
  }
  assert.equal(s.requests.length, 0);
  s.failTurnstile();
  assert.equal((await s.send()).status, 403);
  assert.equal(s.sqlite.prepare('SELECT count(*) n FROM otp_challenges').get()!.n, 0);
});

test('staging OTP rechecks membership, provider isolation, expiration and attempt limits', async t => {
  const s = setup(t);
  const { challengeId } = await (await s.send()).json() as any;
  const { code } = await (await s.view()).json() as any;
  const original = { ...s.env };
  s.env.STAGING_OTP_PHONES = '["+14155550101"]';
  assert.equal((await s.verify(challengeId, code)).status, 401);
  assert.ok(!(await s.view()).ok);
  Object.assign(s.env, original, { APP_ENV: 'production', SMS_PROVIDER: 'webhook' });
  assert.ok(!(await s.verify(challengeId, code)).ok);
  assert.ok(!(await s.view()).ok);
  Object.assign(s.env, original);
  s.sqlite.exec('UPDATE otp_challenges SET attempts=max_attempts');
  assert.equal((await s.view()).status, 404);
  assert.equal((await s.verify(challengeId, code)).status, 401);
  s.sqlite.exec('UPDATE otp_challenges SET attempts=0,expires_at=1');
  assert.equal((await s.view()).status, 404);
  assert.equal((await s.verify(challengeId, code)).status, 401);
});

test('owner OTP preserves a guest prize and credits the original seller only once', async t => {
  const s = setup(t);
  s.sqlite.exec("INSERT INTO salesmen(id,name,code,created_at) VALUES ('a','Ana','ANA',1),('b','Ben','BEN',1)");
  const guest = await app.request('/api/wheel/v2/guest-spin', {
    method: 'POST', body: JSON.stringify({ guestRevision:1, preview:await wheelPreview(s.env), guestFingerprint: 'staging-trial', salesCode: 'ANA' }),
  }, s.env);
  assert.equal(guest.status, 200);
  const trial = await guest.json() as any;
  for (const first of [true, false]) {
    const { challengeId } = await (await s.send()).json() as any;
    const { code, reference } = await (await s.view()).json() as any;
    assert.equal(reference, challengeId.slice(-8));
    const res = await app.request('/api/auth/otp/verify', {
      method: 'POST', body: JSON.stringify({ phone: s.phone, code, challengeId, guestClaimToken: trial.claimToken }),
    }, s.env);
    assert.equal(res.status, 200);
    const login = await res.json() as any;
    assert.equal(login.isNewMember, first);
    assert.equal(login.claimedReward.prize.id, trial.prize.id);
    s.sqlite.exec('DELETE FROM rate_limits');
  }
  assert.equal(s.sqlite.prepare('SELECT count(*) n FROM wheel_spins').get()!.n, 1);
  assert.deepEqual(s.sqlite.prepare('SELECT salesman_id FROM salesman_acquisitions').all().map(row => row.salesman_id), ['a']);
});

for (const route of ['api', 'webhook']) test('Pages staging forwards ' + route + ' only through API binding', async () => {
  const { onRequest } = await import(new URL('../../web/functions/' + route + '/[[path]].ts', import.meta.url).href);
  const request = new Request('https://example.invalid/' + route + '/test', { method: 'POST', body: 'sample' });
  const env = { APP_ENV: 'staging', API_ORIGIN: 'https://unused.invalid' };
  assert.equal((await onRequest({ request, env })).status, 503);
  const API = { fetch: async (input: Request) => {
    assert.equal(input, request);
    return new Response(await input.text());
  } };
  assert.equal(await (await onRequest({ request, env: { ...env, API } })).text(), 'sample');
});

test('staging public send and verify hide membership without creating an unapproved challenge', async t => {
  const s = setup(t);
  const outside = '+14155550101';
  const a = await s.send(), b = await s.send(outside);
  assert.equal(a.status, 200);
  assert.equal(b.status, a.status);
  const approved = await a.json() as any, rejected = await b.json() as any;
  for (const data of [approved, rejected]) assert.match(data.challengeId, /^otp_[a-f0-9]{24}$/);
  assert.deepEqual({ ...rejected, phoneE164: s.phone, challengeId: approved.challengeId }, approved);
  assert.equal(s.requests.length, 2);
  assert.equal(s.sqlite.prepare('SELECT count(*) n FROM rate_limits WHERE instr(bucket_key, ?) > 0').get(outside)!.n, 0);
  assert.equal((await s.send(outside)).status, 429);
  assert.equal(s.sqlite.prepare('SELECT count(*) n FROM otp_challenges').get()!.n, 1);
  const { code } = await (await s.view()).json() as any;
  const invalid = code === '000000' ? '111111' : '000000';
  const attempt = await s.verify(approved.challengeId, invalid);
  const expected = await attempt.json();
  for (let i = 0; i < 6; i++) {
    const other = await app.request('/api/auth/otp/verify', {
      method: 'POST', body: JSON.stringify({ phone: outside, challengeId: rejected.challengeId, code: invalid }),
    }, s.env);
    const wrong = await s.verify(approved.challengeId, invalid);
    for (const res of [other, wrong]) {
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), expected);
    }
  }
  assert.equal(s.sqlite.prepare('SELECT attempts FROM otp_challenges').get()!.attempts, 5);
  s.failTurnstile();
  for (const number of [s.phone, outside]) {
    const res = await s.send(number);
    assert.equal((await res.json() as any).error.code, 'TURNSTILE_FAILED');
  }
});

test('successful owner resend supersedes earlier codes even after the new one is used', async t => {
  const s = setup(t);
  const first = await (await s.send()).json() as any;
  const old = await (await s.view()).json() as any;
  s.sqlite.exec('DELETE FROM rate_limits');
  const next = await (await s.send()).json() as any;
  const current = await (await s.view()).json() as any;
  assert.equal(current.reference, next.challengeId.slice(-8));
  assert.equal((await s.verify(next.challengeId, current.code)).status, 200);
  assert.equal((await s.verify(first.challengeId, old.code)).status, 401);
  assert.equal(s.sqlite.prepare("SELECT count(*) n FROM otp_challenges WHERE status='VERIFIED'").get()!.n, 1);
});

test('owner resend insert failure rolls back invalidation and keeps the original usable', async t => {
  const s = setup(t);
  const first = await (await s.send()).json() as any;
  const old = await (await s.view()).json() as any;
  s.sqlite.exec("DELETE FROM rate_limits; CREATE TRIGGER reject_insert BEFORE INSERT ON otp_challenges BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  assert.equal((await s.send()).status, 500);
  assert.equal((await s.verify(first.challengeId, old.code)).status, 200);
});

test('simultaneous staging sends admit only one request per cooldown', async t => {
  const s = setup(t);
  const results = await Promise.all([s.send(), s.send(), s.send()]);
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(s.sqlite.prepare("SELECT count(*) n FROM otp_challenges WHERE status='PENDING'").get()!.n, 1);
});

test('staging verification limit also applies to unknown challenges', async t => {
  const s = setup(t);
  assert.equal((await s.verify('missing', '000000')).status, 401);
  s.sqlite.exec("UPDATE rate_limits SET count=60 WHERE bucket_key LIKE 'otp:verify:%'");
  assert.equal((await s.verify('missing', '000000')).status, 429);
});
