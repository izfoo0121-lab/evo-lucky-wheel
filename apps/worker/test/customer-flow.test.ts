import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('../../web/public/js/customer-flow.js', import.meta.url), 'utf8');
const { createCustomerFlow, loadCustomerSetup, prizeLabel, wheelTarget } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
function storage() { const data = new Map(); return { getItem: (k: string) => data.get(k), setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) }; }
const user = { id: 'u1', phoneE164: '+6591234567', spinTickets: 1 };
test('empty or unavailable wheel preserves auth setup and allows phone registration', async () => {
  for (const fails of [false, true]) {
    const api = async (path: string) => {
      if (path.endsWith('/config')) return { appEnv: 'local' };
      if (path.endsWith('/prizes')) { if (fails) throw Error('wheel unavailable'); return { prizes: [] }; }
      if (path.endsWith('/verify')) return { token: 'jwt', user };
      throw Error('unexpected path');
    };
    const setup = await loadCustomerSetup(api);
    assert.equal(setup.config.appEnv, 'local'); assert.deepEqual(setup.prizes, []); assert.ok(setup.wheelError);
    const f = createCustomerFlow({ api, storage: storage() });
    await f.verify({ phone: user.phoneE164, challengeId: 'c' }, '123456'); assert.equal(f.state.complete, true);
  }
});
test('OTP success persists session and shows completion without wallet requests', async () => {
  const s = storage(); const paths: string[] = [];
  const f = createCustomerFlow({ storage: s, api: async (path: string) => { paths.push(path); return { token: 'jwt', user }; } });
  await f.verify({ phone: user.phoneE164, challengeId: 'original' }, '123456');
  assert.equal(f.state.complete, true); assert.equal(f.state.user, user);
  assert.deepEqual(paths, ['/api/auth/otp/verify']); assert.equal(s.getItem('tgg_user_token'), 'jwt');
});
test('restored phone session completes; Telegram-only session does not', async () => {
  for (const phone of [user.phoneE164, null]) {
    const s = storage(); s.setItem('tgg_user_token', 'jwt');
    const f = createCustomerFlow({ storage: s, api: async () => ({ user: { ...user, phoneE164: phone } }) });
    await f.restore(); assert.equal(f.state.complete, Boolean(phone));
  }
});
test('wrong OTP preserves pending result and never reports completion', async () => {
  const s = storage(); s.setItem('tgg_guest_claim_token', 'pending');
  const f = createCustomerFlow({ storage: s, api: async () => { throw Error('wrong OTP'); } });
  await assert.rejects(f.verify({ phone: user.phoneE164, challengeId: 'c' }, 'wrong'), /wrong OTP/);
  assert.equal(f.state.complete, false); assert.equal(s.getItem('tgg_guest_claim_token'), 'pending');
});
test('pending claim survives refresh, uses original challenge and clears on auth response', async () => {
  const s = storage(); let body: any;
  const f = createCustomerFlow({ storage: s, api: async () => ({ claimToken: 'pending', prize: { id: 'p1', code: 'ONE', prizeType: 'NONE' } }) });
  await f.spin('fingerprint');
  const restored = createCustomerFlow({ storage: s, api: async (_: string, opts: any) => { body = opts.body; return { token: 'jwt', user, claimedReward: { prize: {} } }; } });
  assert.equal(restored.state.pending.prize.code, 'ONE');
  await restored.verify({ phone: user.phoneE164, challengeId: 'original' }, '123456');
  assert.deepEqual(body, { phone: user.phoneE164, challengeId: 'original', code: '123456', guestClaimToken: 'pending' });
  assert.equal(s.getItem('tgg_guest_claim_token'), undefined);
});
test('restored login suppresses stale guest claim and non-auth failure preserves token', async () => {
  const s = storage(); s.setItem('tgg_user_token', 'jwt'); s.setItem('tgg_guest_claim_token', 'old');
  const f = createCustomerFlow({ storage: s, api: async () => { throw Object.assign(Error('offline'), { status: 503 }); } });
  await assert.rejects(f.restore(), /offline/); assert.equal(s.getItem('tgg_user_token'), 'jwt'); assert.equal(f.state.pending, null);
});
test('sign out during spin discards response from the previous session', async () => {
  let resolve: any; const s = storage();
  const f = createCustomerFlow({ storage: s, api: () => new Promise(r => { resolve = r; }) });
  const pending = f.spin('fp'); f.signOut(); resolve({ claimToken: 'late', prize: { id: 'p' } });
  assert.equal(await pending, null); assert.equal(f.state.pending, null); assert.equal(s.getItem('tgg_guest_claim_token'), undefined);
});
test('deleted or expired account clears stale session for fresh phone login', async () => {
  for (const status of [401, 404]) {
    const s = storage(); s.setItem('tgg_user_token', 'deleted');
    const f = createCustomerFlow({ storage: s, api: async () => { throw Object.assign(Error('invalid session'), { status }); } });
    await f.restore(); assert.equal(f.state.token, ''); assert.equal(f.state.complete, false);
  }
});
test('authenticated spin uses tickets and never creates a guest claim after reload', async () => {
  const s = storage(); s.setItem('tgg_user_token', 'jwt'); const paths: string[] = [];
  const f = createCustomerFlow({ storage: s, api: async (path: string) => {
    paths.push(path); return path.endsWith('/me') ? { user: { ...user } } : { remainingTickets: 0, reward: { prize: { id: 'p1' } } };
  } });
  await f.restore(); await f.spin('fp');
  assert.deepEqual(paths, ['/api/auth/me', '/api/wheel/spin']); assert.equal(f.state.user.spinTickets, 0); assert.equal(f.state.pending, null);
});
test('neutral labels never expose old prize titles and wheel centers returned index', () => {
  assert.equal(prizeLabel({ id: 'p1', title: '$50 in store', prizeType: 'COUPON_FIXED' }, 0), '幸运奖 1');
  assert.equal(prizeLabel({ prizeType: 'TICKET_BONUS' }), '额外抽奖机会');
  for (let i = 0; i < 6; i++) assert.ok(Math.abs((wheelTarget(3, i, 6) + (i + .5) * Math.PI * 2 / 6) % (Math.PI * 2)) < 1e-10);
});

test('account refresh receives granted tickets and preserves member identity', async () => {
  const s = storage(); s.setItem('tgg_user_token', 'jwt'); let tickets = 0;
  const f = createCustomerFlow({ storage: s, api: async () => ({ user: { ...user, referralCode: 'MEMBER01', spinTickets: tickets } }) });
  await f.restore(); assert.equal(f.state.user.spinTickets, 0);
  tickets = 1; await f.restore();
  assert.equal(f.state.user.spinTickets, 1); assert.equal(f.state.user.referralCode, 'MEMBER01'); assert.equal(f.state.complete, true);
});
test('older account refresh cannot overwrite newer balance or resurrect a signed-out account', async () => {
  const s = storage(); s.setItem('tgg_user_token', 'jwt'); const pending: Array<(v: unknown) => void> = [];
  const f = createCustomerFlow({ storage: s, api: () => new Promise(resolve => pending.push(resolve)) });
  const older = f.restore(); const newer = f.restore();
  pending[1]!({ user: { ...user, spinTickets: 2 } }); await newer;
  pending[0]!({ user: { ...user, spinTickets: 0 } }); await older;
  assert.equal(f.state.user.spinTickets, 2);
  const late = f.restore(); f.signOut(); pending[2]!({ user }); await late;
  assert.equal(f.state.user, null); assert.equal(f.state.complete, false);
});
test('refresh started before a spin cannot restore the consumed ticket', async () => {
  const s = storage(); s.setItem('tgg_user_token', 'jwt'); let resolveRefresh: (v: unknown) => void = () => {};
  let first = true;
  const f = createCustomerFlow({ storage: s, api: async (path: string) => {
    if (path.endsWith('/me')) { if (first) { first = false; return { user: { ...user } }; } return new Promise(resolve => { resolveRefresh = resolve; }); }
    return {remainingTickets: 0, reward: {prize: {id: 'p1'}}};
  }});
  await f.restore(); const refresh = f.restore(); await f.spin('fp');
  resolveRefresh({user: { ...user }}); await refresh;
  assert.equal(f.state.user.spinTickets, 0);
});
