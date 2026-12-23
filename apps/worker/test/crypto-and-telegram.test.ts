import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hmacSha256Hex,
  hmacSha256Raw,
  normalizeE164,
  sha256Hex,
  sha256Raw,
  signJwt,
  verifyJwt,
} from '../src/lib/crypto.ts';
import {
  verifyTelegramLoginWidget,
  verifyTelegramMiniAppInitData,
} from '../src/lib/telegram.ts';

const BOT_TOKEN = '123456:test-bot-token';
const JWT_SECRET = 'test-jwt-secret-key-32-chars-minimum';

test('JWT sign and verify roundtrip + tamper rejection', async () => {
  const token = await signJwt({ sub: 'usr_123', role: 'user' }, JWT_SECRET, 300);
  const claims = await verifyJwt(token, JWT_SECRET);
  assert.ok(claims);
  assert.equal(claims.sub, 'usr_123');
  assert.equal(claims.role, 'user');

  const badClaims = await verifyJwt(token + 'x', JWT_SECRET);
  assert.equal(badClaims, null);
});

test('Telegram Mini App initData HMAC-SHA256 verification', async () => {
  const authDate = Math.floor(Date.now() / 1000);
  const userJson = JSON.stringify({ id: 987654321, username: 'alice_tg', first_name: 'Alice' });
  const params = new URLSearchParams({
    auth_date: String(authDate),
    query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
    start_param: 'ref_DEMO888',
    user: userJson,
  });

  const pairs: string[] = [];
  params.forEach((v, k) => pairs.push(`${k}=${v}`));
  pairs.sort();
  const dataCheckString = pairs.join('\n');

  const secretKey = await hmacSha256Raw('WebAppData', BOT_TOKEN);
  const hash = await hmacSha256Hex(secretKey, dataCheckString);
  params.set('hash', hash);

  const verified = await verifyTelegramMiniAppInitData(params.toString(), BOT_TOKEN);
  assert.ok(verified);
  assert.equal(verified.id, '987654321');
  assert.equal(verified.username, 'alice_tg');
  assert.equal(verified.startParam, 'ref_DEMO888');

  // Tampering user id must fail
  const tampered = params.toString().replace('987654321', '111111111');
  assert.equal(await verifyTelegramMiniAppInitData(tampered, BOT_TOKEN), null);
});

test('Telegram Login Widget HMAC-SHA256 verification', async () => {
  const authDate = Math.floor(Date.now() / 1000);
  const payload = {
    id: 555666777,
    first_name: 'Bob',
    username: 'bob_h5',
    auth_date: authDate,
  };
  const dataCheckString = Object.entries(payload)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = await sha256Raw(BOT_TOKEN);
  const hash = await hmacSha256Hex(secretKey, dataCheckString);

  const verified = await verifyTelegramLoginWidget({ ...payload, hash }, BOT_TOKEN);
  assert.ok(verified);
  assert.equal(verified.id, '555666777');
  assert.equal(verified.username, 'bob_h5');

  const bad = await verifyTelegramLoginWidget({ ...payload, username: 'mallory', hash }, BOT_TOKEN);
  assert.equal(bad, null);
});

test('Seeded AGENT01 PIN hash matches sha256("AGENT01:888888")', async () => {
  const hash = await sha256Hex('AGENT01:888888');
  assert.equal(hash, '20340dfbd8d2ccbbb4bfe4bbf4571808851cbbb08b75506376326f4b0a0fbd45');
});

test('E.164 phone normalization validates strictly', () => {
  assert.equal(normalizeE164(' +1 (415) 555-0199 '), '+14155550199');
  assert.equal(normalizeE164('04155550199'), null);
  assert.equal(normalizeE164('not-a-phone'), null);
});

test('signed but expired Mini App authorization requires relaunch', async () => {
  const fields = new URLSearchParams({ auth_date: String(Math.floor(Date.now()/1000) - 901), user: JSON.stringify({ id: 99 }) });
  const secret = await hmacSha256Raw('WebAppData', BOT_TOKEN);
  fields.set('hash', await hmacSha256Hex(secret, Array.from(fields, ([k,v]) => k + '=' + v).join('\n')));
  await assert.rejects(verifyTelegramMiniAppInitData(fields.toString(), BOT_TOKEN), { code: 'TG_PROOF_EXPIRED' });
});
