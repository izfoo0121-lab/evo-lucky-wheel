import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('../../web/public/js/sales-attribution.js', import.meta.url), 'utf8');
const { createSalesVisit, createOtpLifecycle, captureSalesAttribution: capture, normalizeSalesCode, SALES_STORAGE_KEY: key, SALES_TTL_MS: ttl } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
function storage() { const data = new Map(); return { getItem: (key: string) => data.get(key), setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) }; }
test('sales codes normalize and reject invalid values', () => {
  assert.equal(normalizeSalesCode(' ab_c-01 '), 'AB_C-01');
  for (const value of ['', 'A', 'AB', '<script>', 'X'.repeat(33), null]) assert.equal(normalizeSalesCode(value), '');
});
test('latest explicit sales link wins while reload keeps the session value', () => {
  const s = storage(); assert.equal(capture('?sales=ALICE', s, 100), 'ALICE');
  assert.equal(capture('?ref=OTHER', s, 101), 'ALICE');
  assert.equal(capture('?sales=BOB&ref=ALICE', s, 102), 'BOB');
  assert.equal(capture('', s, 103), 'BOB');
});
test('empty, malformed and duplicate parameters clear previous attribution', () => {
  for (const query of ['?sales=', '?sales=%3Cscript%3E', '?sales=ALICE&sales=BOB', '?sales=AB']) {
    const s = storage(); capture('?sales=OLD', s, 100);
    assert.equal(capture(query, s, 101), ''); assert.equal(capture('', s, 102), '');
  }
});
test('session attribution expires at 24 hours and rejects corrupt or future timestamps', () => {
  const s = storage(); capture('?sales=ALICE', s, 100);
  assert.equal(capture('', s, 100 + ttl - 1), 'ALICE'); assert.equal(capture('', s, 100 + ttl), '');
  for (const value of ['{broken', JSON.stringify({ code: 'ALICE', capturedAt: 500 }), JSON.stringify({ code: '<bad>', capturedAt: 1 }), JSON.stringify({ code: 'ALICE', capturedAt: '1' })]) {
    s.setItem(key, value); assert.equal(capture('', s, 100), '');
  }
});
test('unavailable browser storage keeps explicit links usable', () => {
  const denied = { getItem() { throw Error(); }, setItem() { throw Error(); }, removeItem() { throw Error(); } };
  assert.equal(capture('?sales=ALICE', denied, 100), 'ALICE'); assert.equal(capture('', denied, 101), '');
});

test('an open visit expires without recapturing its URL, even when storage is denied', () => {
  const denied = { getItem() { throw Error(); }, setItem() { throw Error(); } };
  for (const s of [storage(), denied]) {
    const visit = createSalesVisit('?sales=ALICE', s, 100);
    assert.equal(visit.getCode(100), 'ALICE');
    assert.equal(visit.getCode(100 + ttl - 1), 'ALICE');
    assert.equal(visit.getCode(100 + ttl), '');
    assert.equal(visit.getCode(100 + ttl + 1), '');
  }
});
test('restored visits retain original expiry rather than extending on page load', () => {
  const s = storage(); capture('?sales=ALICE', s, 100);
  const visit = createSalesVisit('', s, 100 + ttl - 10);
  assert.equal(visit.getCode(100 + ttl - 1), 'ALICE');
  assert.equal(visit.getCode(100 + ttl), '');
});
test('failed resend preserves original OTP and binds verification to its original phone', async () => {
  const otp = createOtpLifecycle();
  assert.throws(() => otp.forPhone('+14155550199'), { message: 'Sila minta kod pengesahan terlebih dahulu.' });
  await otp.send('+14155550199', async () => ({ challengeId: 'original' }));
  for (const reason of ['rate limited', 'network failure']) {
    await assert.rejects(otp.send('+14155550200', async () => { throw Error(reason); }), new RegExp(reason));
    assert.deepEqual(otp.forPhone('+14155550199'), { challengeId: 'original', phone: '+14155550199' });
    assert.throws(() => otp.forPhone('+14155550200'), /Nombor telefon telah berubah/);
  }
});
test('successful resend replaces challenge and phone only after the response arrives', async () => {
  const otp = createOtpLifecycle();
  await otp.send('+14155550199', async () => ({ challengeId: 'original' }));
  let finish: (value: unknown) => void = () => {};
  const pending = otp.send('+14155550200', () => new Promise((resolve) => { finish = resolve; }));
  assert.equal(otp.forPhone('+14155550199').challengeId, 'original');
  finish({ challengeId: 'replacement' }); await pending;
  assert.deepEqual(otp.forPhone('+14155550200'), { challengeId: 'replacement', phone: '+14155550200' });
  assert.throws(() => otp.forPhone('+14155550199'), /Nombor telefon telah berubah/);
});
