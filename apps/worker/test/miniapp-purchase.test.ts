import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { app } from '../src/index.ts';
import { hmacSha256Hex, hmacSha256Raw, signJwt } from '../src/lib/crypto.ts';
import { createSalesman } from '../src/services/salesman.service.ts';
import { dispatchTelegramAlerts, setTelegramAlerts } from '../src/services/telegram-alerts.ts';
import { createGrant, updateAccess } from '../src/services/ticket-grants.service.ts';
import { apiRequest } from '../../web/public/js/api.js';
import { createCustomerFlow, miniAppTrialStorage } from '../../web/public/js/customer-flow.js';
import { createD1Shim, createTestEnv, wheelPreview } from './d1-test-utils.ts';

async function setup(t: TestContext) {
  const { db, sqlite } = createD1Shim();
  t.after(() => sqlite.close());
  const env = createTestEnv(db);
  sqlite.exec("UPDATE users SET intro_available=1, purchase_tickets=1, spin_tickets=2 WHERE id='user_demo_ref'");
  const proof = async (id = 900000888) => {
    const auth_date = String(Math.floor(Date.now() / 1000));
    const user = JSON.stringify({ id });
    const key = await hmacSha256Raw('WebAppData', env.TG_BOT_TOKEN!);
    const hash = await hmacSha256Hex(key, 'auth_date=' + auth_date + '\nuser=' + user);
    return new URLSearchParams({ auth_date, user, hash }).toString();
  };
  const login = async (preferPurchase?: unknown, initData?: string) => app.request('/api/auth/telegram/miniapp', {
    method: 'POST', body: JSON.stringify({ initData: initData ?? await proof(), preferPurchase }),
  }, env);
  const spin = (token: string, preview: string, key: string, extra = {}) => app.request('/api/wheel/spin', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Idempotency-Key': key },
    body: JSON.stringify({ preview, ...extra }),
  }, env);
  const welcome = await wheelPreview(env, 'WELCOME');
  const purchase = await wheelPreview(env, 'PURCHASE');
  const count = (table: string) => sqlite.prepare('SELECT COUNT(*) AS n FROM ' + table).get()!.n;
  return { env, sqlite, proof, login, spin, welcome, purchase, count };
}

test('existing phone and bound sessions restore the same member with no business writes', async t => {
  const s = await setup(t);
  const phone = await signJwt({ sub: 'user_demo_ref', role: 'user' }, s.env.JWT_SECRET);
  const bound = await (await s.login(true)).json();
  const me = (token: string) => app.request('/api/auth/me', { headers: { Authorization: 'Bearer ' + token } }, s.env);
  const before = s.sqlite.prepare('SELECT total_changes() AS n').get()!.n;
  for (const token of [phone, bound.token]) {
    const profile = await me(token);
    assert.equal(profile.status, 200);
    assert.deepEqual((await profile.json()).user, bound.user);
    const f = createCustomerFlow({ storage: { getItem: (key: string) => key === 'tgg_user_token' ? token : null },
      api: async (path: string, options: any) => {
        assert.equal(path, '/api/auth/me');
        return (await me(options.token)).json();
      } });
    await f.restore();
    assert.equal(f.state.complete, true);
    assert.equal(f.state.user.id, bound.user.id);
  }
  const expired = await signJwt({ sub: 'user_demo_ref', role: 'user' }, s.env.JWT_SECRET, -1);
  assert.equal((await me(expired)).status, 401);
  assert.equal(s.sqlite.prepare('SELECT total_changes() AS n').get()!.n, before);
});

test('signed Mini App entry spends a purchase before welcome and replays without another debit', async t => {
  const s = await setup(t);
  const loggedIn = await s.login(true);
  assert.equal(loggedIn.status, 200);
  const { token, preferPurchase, user } = await loggedIn.json();
  assert.equal(user.id, 'user_demo_ref');
  assert.equal(s.count('wheel_spins'), 0);
  const draw = await s.spin(token, s.purchase, 'purchase-entry');
  assert.equal(draw.status, 200);
  assert.equal(preferPurchase, true);
  const result = await draw.json();
  assert.equal(result.reward.prize.pool, 'PURCHASE');
  assert.deepEqual([result.remainingTickets, result.purchaseTickets, result.introAvailable], [1, 0, true]);
  assert.deepEqual(await (await s.spin(token, s.purchase, 'purchase-entry')).json(), result);
  assert.equal(s.count('wheel_spins'), 1);
  assert.equal(s.count('coupons'), 1);
  assert.equal(s.count('club_allocations'), 1);
  assert.equal(s.count('salesman_acquisitions'), 0);
  assert.equal(s.sqlite.prepare('SELECT purchase_first FROM club_policy').get()!.purchase_first, 0);
  assert.equal((await s.spin(token, s.purchase, 'stale-purchase')).status, 409);
  const next = await s.spin(token, s.welcome, 'remaining-welcome');
  assert.equal((await next.json()).reward.prize.pool, 'WELCOME');
  assert.equal((await s.spin(token, s.purchase, 'empty-member')).status, 400);
  assert.equal(s.count('wheel_spins'), 2);
});

test('a truncated 200 after debit replays the original purchase across a Mini App reload', async t => {
  const s = await setup(t);
  s.sqlite.exec("UPDATE users SET intro_available=0, purchase_tickets=2 WHERE id='user_demo_ref'");
  const keys: string[] = [];
  const session = new Map<string,string>();
  const storage = miniAppTrialStorage({
    getItem: (key: string) => session.get(key),
    setItem: (key: string, value: string) => session.set(key, value),
    removeItem: (key: string) => session.delete(key),
  });
  Object.defineProperty(globalThis, 'window', { value: {}, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.ok(['/api/auth/telegram/miniapp','/api/wheel/spin'].includes(path));
    const response = await app.request(path, init, s.env);
    assert.equal(response.status, 200);
    if (path === '/api/wheel/spin') {
      keys.push(new Headers(init.headers).get('Idempotency-Key')!);
      if (keys.length === 1) return new Response('{', { status: 200 });
    }
    return response;
  });
  const open = async () => {
    const flow = createCustomerFlow({ api: apiRequest, storage, miniApp: true });
    await flow.telegram(await s.proof(), false, { automatic: true });
    return flow;
  };
  const original = await open();
  await assert.rejects(original.spin('device', '', s.purchase), /Sambungan gagal/);
  assert.equal(original.hasUnresolvedSpin(), true);
  assert.deepEqual([original.state.user.spinTickets, original.state.user.purchaseTickets], [2, 2]);
  const first = s.sqlite.prepare('SELECT prize_id FROM wheel_spins').get()!;
  const reopened = await open();
  assert.equal(reopened.hasUnresolvedSpin(), true);
  assert.equal((await reopened.spin('device', '', s.purchase)).id, first.prize_id);
  assert.ok(keys[0] && keys.length === 2 && keys[0] === keys[1]);
  assert.equal(reopened.hasUnresolvedSpin(), false);
  assert.deepEqual([reopened.state.user.spinTickets, reopened.state.user.purchaseTickets], [1, 1]);
  assert.deepEqual(['wheel_spins','coupons','club_allocations'].map(s.count), [1, 1, 1]);
});

test('after /stop a grant and signed purchase still issue one coupon but never queue or send alerts', async t => {
  const s = await setup(t);
  s.sqlite.exec("UPDATE users SET intro_available=0, purchase_tickets=0, spin_tickets=0 WHERE id='user_demo_ref'");
  const { referral_code, telegram_id } = s.sqlite.prepare("SELECT referral_code, telegram_id FROM users WHERE id='user_demo_ref'").get()!;
  const { salesman } = await createSalesman(s.env, { name: 'Club', code: 'STOP01' });
  await updateAccess(s.env, salesman.id, { password: crypto.randomUUID(), dailyLimit: 10, totalLimit: 10 });
  const preference = (enabled: boolean, seq: number) =>
    setTelegramAlerts(s.env.DB, String(telegram_id), enabled, seq, Math.floor(Date.now()/1000)+seq);
  assert.equal(await preference(true, 1), 'enabled');
  assert.equal(await preference(false, 2), 'disabled');
  const grant = () => createGrant(s.env, salesman.id, 1,
    { memberCode: String(referral_code), saleReference: 'OPT-OUT-001', purchaseQuantity: 1 }, 'grant-stop');
  assert.equal((await grant()).replayed, false);
  assert.equal((await grant()).replayed, true);
  const { user, token } = await (await s.login(true)).json();
  assert.equal(user.id, 'user_demo_ref');
  assert.deepEqual([user.spinTickets, user.purchaseTickets], [1, 1]);
  const draw = async () => (await s.spin(token, s.purchase, 'stopped-purchase')).json();
  const result = await draw();
  assert.equal(result.reward.prize.pool, 'PURCHASE');
  assert.deepEqual([result.remainingTickets, result.purchaseTickets], [0, 0]);
  assert.deepEqual(await draw(), result);
  assert.equal(s.sqlite.prepare('SELECT id FROM coupons').get()!.id, result.reward.coupon.id);
  assert.equal(s.sqlite.prepare("SELECT cents FROM club_allocations WHERE pool='PURCHASE'").get()!.cents,
    result.reward.prize.discountCents);
  assert.deepEqual(['ticket_grants','wheel_spins','coupons','club_allocations','salesman_acquisitions','telegram_alerts'].map(s.count),
    [1, 1, 1, 1, 0, 0]);
  assert.equal(s.sqlite.prepare('SELECT enabled FROM telegram_alert_settings').get()!.enabled, 0);
  const outbound = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  await dispatchTelegramAlerts({ ...s.env, TG_API_MODE: 'real', WEBAPP_PUBLIC_URL: 'https://club.example/' }, true);
  assert.equal(outbound.mock.callCount(), 0);
  assert.equal(await preference(true, 3), 'enabled');
  assert.equal(s.count('telegram_alerts'), 0);
});

test('H5, manual login and non-boolean flags retain campaign priority, even with a client pool override', async t => {
  const s = await setup(t);
  const phoneToken = await signJwt({ sub: 'user_demo_ref', role: 'user' }, s.env.JWT_SECRET);
  const manual = await (await s.login()).json();
  const wrongType = await (await s.login('true')).json();
  for (const token of [phoneToken, manual.token, wrongType.token]) {
    const request = await s.spin(token, s.purchase, 'bad-preview', { preferPurchase: true, pool: 'PURCHASE' });
    assert.equal(request.status, 409);
    assert.equal((await request.json()).error.code, 'WHEEL_CHANGED');
  }
  assert.equal(s.count('wheel_spins'), 0);
  assert.equal((await (await s.spin(phoneToken, s.welcome, 'phone-first')).json()).reward.prize.pool, 'WELCOME');
});

test('purchase entry cannot override missing, invalid or no-longer-bound Telegram identity', async t => {
  const s = await setup(t);
  const valid = await s.proof();
  const invalid = await s.login(true, valid.replace('900000888', '900000889'));
  assert.equal(invalid.status, 401);
  const guest = await s.login(true, await s.proof(900000889));
  assert.equal(guest.status, 409);
  assert.equal((await guest.json()).error.code, 'TG_PHONE_REQUIRED');
  assert.equal(s.count('users'), 1);
  const { token } = await (await s.login(true)).json();
  s.sqlite.exec("UPDATE users SET telegram_id='900000889' WHERE id='user_demo_ref'");
  assert.equal((await s.spin(token, s.welcome, 'changed-account')).status, 401);
  assert.equal((await app.request('/api/auth/me', { headers: { Authorization: 'Bearer ' + token } }, s.env)).status, 401);
  assert.equal(s.count('wheel_spins'), 0);
});

test('paused campaign and unavailable purchase prizes still enforce preview and prevent fallback debits', async t => {
  const s = await setup(t);
  const { token } = await (await s.login(true)).json();
  s.sqlite.exec("UPDATE wheel_prizes SET club_active=0 WHERE pool='PURCHASE'");
  assert.equal((await s.spin(token, s.purchase, 'removed-purchase')).status, 409);
  s.sqlite.exec('UPDATE club_controls SET paused=1');
  assert.equal((await s.spin(token, s.welcome, 'paused-welcome')).status, 409);
  assert.equal(s.count('wheel_spins'), 0);
  assert.equal(s.count('coupons'), 0);
  assert.equal(s.count('club_allocations'), 0);
});

for (const change of ["telegram_id=NULL", "status='SUSPENDED'", "phone_e164=NULL"]) {
  test('Mini App rechecks member eligibility at debit if ' + change, async t => {
    const s = await setup(t);
    const { token } = await (await s.login(true)).json();
    const batch = s.env.DB.batch.bind(s.env.DB);
    s.env.DB.batch = statements => {
      s.sqlite.exec("UPDATE users SET " + change + " WHERE id='user_demo_ref'");
      return batch(statements);
    };
    assert.equal((await s.spin(token, s.purchase, 'binding-race')).status, 401);
    assert.equal(s.count('wheel_spins'), 0);
    assert.equal(s.count('coupons'), 0);
    assert.equal(s.count('club_allocations'), 0);
    assert.equal(s.sqlite.prepare("SELECT spin_tickets FROM users WHERE id='user_demo_ref'").get()!.spin_tickets, 2);
  });
}
