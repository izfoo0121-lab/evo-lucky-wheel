import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('../../web/public/js/customer-flow.js', import.meta.url), 'utf8');
const { memberPool, memberTitle, miniAppTrialStorage, createCustomerFlow, loadCustomerSetup, prizeLabel, wheelTarget } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
function storage() { const data = new Map(); return { getItem: (k: string) => data.get(k), setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) }; }
const user = { id: 'u1', phoneE164: '+6591234567', spinTickets: 1,
  introAvailable: true, purchaseTickets: 0, legacyTickets: 0, pendingGuestReward: false };
const spent = { remainingTickets: 0, introAvailable: false, purchaseTickets: 0, legacyTickets: 0 };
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
test('invalid guest status cannot expire the pending claim or transfer its salesman', async () => {
  for (const mini of [false, true]) {
    const s = mini ? miniAppTrialStorage(storage()) : storage();
    s.setItem('tgg_guest_claim_token', 'trial');
    s.setItem('tgg_guest_sales', 'FIRST');
    let data: unknown;
    const f = createCustomerFlow({ storage: s, miniApp: mini, api: async () => data });
    for (data of [{}, null, { claimed: 'true' }, { expiresAt: '1', salesCode: 'OTHER' },
      { expiresAt: 0 }, { expiresAt: Math.floor(Date.now()/1000)+600, salesCode: 5 }]) {
      await assert.rejects(f.restore(), /Sambungan gagal/);
      assert.equal(f.salesCode({ getCode: () => 'OTHER' }), 'FIRST');
      assert.equal(s.getItem('tgg_guest_claim_token'), 'trial');
      assert.equal(s.getItem('tgg_guest_sales'), 'FIRST');
    }
    data = { expiresAt: null, salesCode: null };
    await f.restore();
    assert.equal(f.state.pending, null);
  }
});

test('unconfirmed OTP success retains the claim across reload until a valid login', async () => {
  const s = storage();
  s.setItem('tgg_guest_claim_token', 'trial');
  s.setItem('tgg_guest_sales', 'FIRST');
  s.setItem('tgg_guest_expiry', String(Math.floor(Date.now()/1000)+600));
  const challenge = { phone: user.phoneE164, challengeId: 'challenge' };
  let response: unknown;
  const api = async (path: string, opts: any) => {
    if (path.endsWith('/guest-status')) return { claimed: true };
    assert.equal(opts.body.guestClaimToken, 'trial');
    return response;
  };
  const f = createCustomerFlow({ storage: s, api });
  for (response of [{}, { user, token: ' ' }, { user: {}, token: 'x' },
    { user, token: 'x', claimedReward: {} }, { user, token: 'x', previousGuestReward: { prize: {} } }]) {
    await assert.rejects(f.verify(challenge, 'demo'), /Sambungan gagal/);
    assert.equal(f.state.pending.uncertain, true);
    assert.equal(f.state.complete, false);
    assert.equal(s.getItem('tgg_user_token'), undefined);
    assert.equal(s.getItem('tgg_guest_claim_token'), 'trial');
    assert.equal(s.getItem('tgg_guest_sales'), 'FIRST');
  }
  const retry = createCustomerFlow({ storage: s, api });
  await retry.restore();
  assert.equal(retry.state.pending.claimed, true);
  response = { token: 'session', user, claimedReward: { prize: { id: 'same' } } };
  await retry.verify(challenge, 'demo');
  assert.equal(retry.state.complete, true);
  assert.equal(retry.state.pending, null);
});

test('invalid or mismatched account refresh cannot replace a valid member session', async () => {
  const s = storage();
  s.setItem('tgg_user_token', 'session');
  let response: unknown = { user };
  const f = createCustomerFlow({ storage: s, api: async () => response });
  await f.restore();
  for (response of [{}, null, { user: { ...user, id: 'other' } }, { user: { ...user, spinTickets: -1 } }]) {
    await assert.rejects(f.restore(), /Sambungan gagal/);
    assert.equal(f.state.user, user);
    assert.equal(f.state.complete, true);
    assert.equal(s.getItem('tgg_user_token'), 'session');
  }
});

test('incomplete guest recovery never consumes the pending claim in the page', async () => {
  const pending = { ...user, pendingGuestReward: true, spinTickets: 0 };
  const f = createCustomerFlow({ storage: storage(), api: async (path: string) =>
    path.endsWith('/verify') ? { user: pending, token: 'session' } : { user, claimedReward: {} } });
  await f.verify({ phone: user.phoneE164, challengeId: 'challenge' }, 'demo');
  await assert.rejects(f.recoverGuest(), /Sambungan gagal/);
  assert.equal(f.state.user, pending);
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
  const f = createCustomerFlow({ storage: s, api: async () => ({ claimToken: 'pending', expiresAt: Math.floor(Date.now()/1000)+900, prize: { id: 'p1', code: 'ONE', prizeType: 'NONE' } }) });
  await f.spin('fingerprint', '', 'preview', 1);
  const restored = createCustomerFlow({ storage: s, api: async (_: string, opts: any) => { body = opts.body; return { token: 'jwt', user, claimedReward: { prize: { id: 'p1' } } }; } });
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
  const pending = f.spin('fp', '', 'preview', 1); f.signOut(); resolve({ claimToken: 'late', prize: { id: 'p' } });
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
    paths.push(path); return path.endsWith('/me') ? { user: { ...user } } : { ...spent, reward: { prize: { id: 'p1' } } };
  } });
  await f.restore(); await f.spin('fp');
  assert.deepEqual(paths, ['/api/auth/me', '/api/wheel/spin']); assert.equal(f.state.user.spinTickets, 0); assert.equal(f.state.pending, null);
});
test('incomplete member spin replies keep the original H5 balance and retry key until a valid replay', async () => {
  const valid = { ...spent, reward: { prize: { id: 'winner' } } };
  for (const invalid of [null, {}, { ...spent, reward: {} }, { ...spent, reward: { prize: { id: ' ' } } },
    { ...valid, remainingTickets: -1 }, { ...valid, purchaseTickets: undefined }, { ...valid, legacyTickets: 0.5 },
    { ...valid, introAvailable: 'false' }, { ...valid, remainingTickets: 1 }]) {
    const keys: string[] = [];
    const f = createCustomerFlow({ storage: storage(), api: async (path: string, options: any) => {
      if (path.endsWith('/verify')) return { token: 'session', user: { ...user, introAvailable: false, purchaseTickets: 1 } };
      keys.push(options.headers['Idempotency-Key']);
      return keys.length === 1 ? invalid : valid;
    } });
    await f.verify({ phone: user.phoneE164, challengeId: 'c' }, 'test');
    await assert.rejects(f.spin('device'), /Sambungan gagal/);
    assert.deepEqual([f.state.user.spinTickets, f.state.user.purchaseTickets, f.hasUnresolvedSpin()], [1, 1, true]);
    assert.equal((await f.spin('device')).id, 'winner');
    assert.ok(keys[0] && keys[0] === keys[1]);
    assert.deepEqual([f.state.user.spinTickets, f.hasUnresolvedSpin()], [0, false]);
  }
});
test('neutral labels never expose old prize titles and wheel centers returned index', () => {
  assert.equal(prizeLabel({ id: 'p1', title: '$50 in store', prizeType: 'COUPON_FIXED' }, 0), 'Hadiah 1');
  assert.equal(prizeLabel({ prizeType: 'TICKET_BONUS' }), 'Putaran bonus');
  for (let i = 0; i < 6; i++) assert.ok(Math.abs((wheelTarget(3, i, 6) + (i + .5) * Math.PI * 2 / 6) % (Math.PI * 2)) < 1e-10);
});

test('account refresh receives granted tickets and preserves member identity', async () => {
  const s = storage(); s.setItem('tgg_user_token', 'jwt'); let tickets = 0;
  const f = createCustomerFlow({ storage: s, api: async () => ({ user: { ...user, referralCode: 'MEMBER01', spinTickets: tickets, introAvailable: false, purchaseTickets: tickets } }) });
  await f.restore(); assert.equal(f.state.user.spinTickets, 0);
  tickets = 1; await f.restore();
  assert.equal(f.state.user.spinTickets, 1); assert.equal(f.state.user.referralCode, 'MEMBER01'); assert.equal(f.state.complete, true);
});
test('older account refresh cannot overwrite newer balance or resurrect a signed-out account', async () => {
  const s = storage(); s.setItem('tgg_user_token', 'jwt'); const pending: Array<(v: unknown) => void> = [];
  const f = createCustomerFlow({ storage: s, api: () => new Promise(resolve => pending.push(resolve)) });
  const older = f.restore(); const newer = f.restore();
  pending[1]!({ user: { ...user, spinTickets: 2, purchaseTickets: 1 } }); await newer;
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
    return {...spent, reward: {prize: {id: 'p1'}}};
  }});
  await f.restore(); const refresh = f.restore(); await f.spin('fp');
  resolveRefresh({user: { ...user }}); await refresh;
  assert.equal(f.state.user.spinTickets, 0);
});

test('Mini App reload retains trial and salesman but cannot use Telegram to bypass phone verification', async () => {
  const session = storage();
  const store = miniAppTrialStorage(session);
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    if (path.endsWith('guest-spin')) return { claimToken: 'trial', expiresAt: Math.floor(Date.now()/1000)+900, prize: { id: 'a' } };
    if (path.endsWith('verify')) return { user, token: 'session' };
    return { user: { ...user, telegramId: '77' } };
  };
  await createCustomerFlow({ api, storage: store }).spin('browser', 'DAVID', 'preview', 1);
  const flow = createCustomerFlow({ api, storage: miniAppTrialStorage(session) });
  assert.equal(flow.state.pending.salesCode, 'DAVID');
  await assert.rejects(flow.telegram('proof', false));
  await flow.verify({ phone: user.phoneE164, challengeId: 'c' }, '123456');
  assert.equal(flow.state.user.telegramId, undefined);
  assert.equal(store.getItem('tgg_user_token'), null);
  assert.equal(store.getItem('tgg_guest_sales'), undefined);
  await flow.telegram('proof', true);
  assert.equal(flow.state.user.telegramId, '77');
  assert.deepEqual(calls, ['/api/wheel/v2/guest-spin', '/api/auth/otp/verify', '/api/auth/telegram/bind']);
});

test('expired guest result releases old salesman both after reload and in an open tab', async () => {
  const s = storage();
  const visit = { getCode: () => 'JASON' };
  let n = 0;
  const api = async () => ({ claimToken: 'trial-' + ++n, expiresAt: Math.floor(Date.now() / 1000) + 1800, prize: { id: 'one' } });
  const flow = createCustomerFlow({ storage: s, api });
  await flow.spin('browser', 'DAVID', 'preview', 1);
  assert.equal(flow.salesCode(visit), 'DAVID');
  s.setItem('tgg_guest_expiry', '1');
  const restored = createCustomerFlow({ storage: s, api });
  assert.equal(restored.state.pending, null);
  assert.equal(restored.salesCode(visit), 'JASON');
  assert.equal(s.getItem('tgg_guest_sales'), undefined);
  await restored.spin('browser', 'JASON', 'preview', 1);
  assert.equal(restored.state.pending.claimToken, 'trial-2');
  restored.state.pending.expiresAt = 1;
  assert.equal(restored.salesCode({ getCode: () => '' }), '');
  assert.equal(restored.state.pending, null);
});

test('legacy pending claim without a cached deadline checks server before attributing', async () => {
  const s = storage();
  s.setItem('tgg_guest_claim_token', 'old');
  s.setItem('tgg_guest_sales', 'DAVID');
  const flow = createCustomerFlow({ storage: s, api: async (path: string) => {
    assert.equal(path, '/api/wheel/v2/guest-status');
    return { expiresAt: null };
  } });
  await flow.restore();
  assert.equal(flow.state.pending, null);
  assert.equal(flow.state.trialExpired, true);
});

for (const mini of [false, true]) test('lost last spin survives refresh and account switching ' + mini, async () => {
  const s = storage();
  const store = mini ? miniAppTrialStorage(s) : s;
  const seen = new Set<string>();
  const keys: string[] = [];
  let member = 'alex';
  const api = async (path: string, opts: any) => {
    if (path !== '/api/wheel/spin') return { token: 'session', user: { ...user, id: member, introAvailable: !seen.size, spinTickets: seen.size ? 0 : 1 } };
    const key = opts.headers['Idempotency-Key'];
    keys.push(key);
    if (!seen.has(key)) { seen.add(key); throw new TypeError('lost response'); }
    return { ...spent, reward: { prize: { id: 'original' } } };
  };
  const reload = async () => {
    const flow = createCustomerFlow({ storage: store, api });
    if (flow.state.token) await flow.restore();
    else await flow.verify({ phone: user.phoneE164, challengeId: 'c' }, 'test');
    return flow;
  };
  const first = await reload();
  await assert.rejects(first.spin('browser'), /lost response/);
  const retry = await reload();
  assert.equal(retry.state.user.spinTickets, 0);
  assert.equal(retry.hasUnresolvedSpin(), true);
  retry.signOut();
  member = 'bob';
  const bob = await reload();
  assert.equal(bob.hasUnresolvedSpin(), false);
  bob.signOut();
  member = 'alex';
  const alex = await reload();
  assert.equal((await alex.spin('browser')).id, 'original');
  assert.equal(keys[0], keys[1]);
  assert.equal(seen.size, 1);
  assert.equal(alex.hasUnresolvedSpin(), false);
});

test('expired Telegram binding preserves verified phone and claimed reward', async () => {
  const s = storage();
  const api = async (path: string) => {
    if (path.endsWith('/bind')) throw Object.assign(Error('expired'), { code: 'TG_PROOF_EXPIRED' });
    return { user, token: 'phone-session', claimedReward: { spinId: 'kept', prize: { id: 'p1' } } };
  };
  const f = createCustomerFlow({ storage: s, api });
  const verified = await f.verify({ phone: user.phoneE164, challengeId: 'c' }, 'test');
  await assert.rejects(f.telegram('expired', true), { code: 'TG_PROOF_EXPIRED' });
  assert.equal(f.state.user.id, user.id);
  assert.equal(f.state.token, 'phone-session');
  assert.equal(verified.claimedReward.spinId, 'kept');
});

test('blocked storage and silent write failures prevent spending a ticket', async () => {
  for (const throws of [true, false]) {
    const s = storage();
    s.setItem('tgg_user_token', 'session');
    const requests: string[] = [];
    const f = createCustomerFlow({
      storage: { ...s, setItem() { if (throws) throw Error('quota'); } },
      api: async (path: string) => { requests.push(path); return { user: { ...user } }; },
    });
    await f.restore();
    await assert.rejects(f.spin('browser'), /Baki putaran tidak ditolak/);
    assert.deepEqual(requests, ['/api/auth/me']);
    assert.equal(f.hasUnresolvedSpin(), false);
    assert.equal(f.state.user.spinTickets, 1);
  }
});

test('server guest source survives a different scan, Telegram login clears the expired notice', async () => {
  const f = createCustomerFlow({ storage: storage(), api: async (path: string) => {
    if (path.endsWith('guest-spin')) return { claimToken: 'trial', expiresAt: Math.floor(Date.now()/1000)+900, salesCode: 'DAVID', prize: { id: 'g' } };
    if (path.endsWith('miniapp')) return { user: { ...user }, token: 'session' };
    return { ...spent, reward: { prize: { id: 'winner' } } };
  } });
  await f.spin('browser', 'JASON', 'preview', 1);
  assert.equal(f.state.pending.salesCode, 'DAVID');
  f.state.pending.expiresAt = 1;
  assert.equal(f.expireTrial(), true);
  await f.telegram('valid', false);
  assert.equal(f.state.trialExpired, false);
  assert.equal((await f.spin('browser')).id, 'winner');
  assert.equal(f.state.trialExpired, false);
});

test('phone session survives issuance failure, reload and interrupted member recovery', async () => {
  const s = storage();
  const pendingUser = { ...user, spinTickets: 0, pendingGuestReward: true };
  let attempts = 0;
  const api = async (path: string, opts: any) => {
    if (path.endsWith('/verify')) return { token: 'member', user: pendingUser, claimedReward: null };
    assert.equal(opts.token, 'member');
    if (path.endsWith('/me')) return { user: pendingUser };
    assert.equal(path, '/api/wheel/recover-guest');
    if (++attempts === 1) throw new TypeError('offline');
    return { user: { ...pendingUser, introAvailable: false, pendingGuestReward: false }, claimedReward: { spinId: 'original', prize: { id: 'p1' } } };
  };
  const flow = createCustomerFlow({ storage: s, api });
  await flow.verify({ phone: user.phoneE164, challengeId: 'once' }, 'test');
  assert.equal(flow.state.complete, true);
  await assert.rejects(flow.recoverGuest(), /offline/);
  const restored = createCustomerFlow({ storage: s, api });
  await restored.restore();
  await assert.rejects(restored.spin('browser'), /Tuntut hadiah/);
  assert.equal((await restored.recoverGuest()).spinId, 'original');
  assert.equal(await restored.recoverGuest(), null);
  assert.equal(attempts, 2);
});

for (const mini of [false, true]) test('correct stale seller without replacing guest prize or original owner ' + mini, async () => {
  const store = mini ? miniAppTrialStorage(storage()) : storage();
  const visit = { getCode: () => 'JASON' };
  const expiresAt = Math.floor(Date.now() / 1000) + 600;
  for (const owner of [null, 'DAVID']) {
    store.setItem('tgg_guest_claim_token', 'pending');
    store.setItem('tgg_guest_claim_prize', JSON.stringify({ id: 'original' }));
    store.setItem('tgg_guest_expiry', String(expiresAt));
    store.setItem('tgg_guest_sales', owner || 'MISSING');
    const f = createCustomerFlow({ storage: store, api: async (path: string, opts: any) => {
    assert.equal(path, '/api/wheel/v2/guest-status');
      assert.equal(opts.body.claimToken, 'pending');
      return { expiresAt, salesCode: owner };
    } });
    await f.restore();
    assert.equal(f.salesCode(visit), owner || 'JASON');
    assert.equal(f.state.pending.prize.id, 'original');
    assert.equal(f.state.pending.expiresAt, expiresAt);
    assert.equal(store.getItem('tgg_guest_sales') || '', owner || '');
  }
});

test('Malaysian member headings distinguish signup, login, binding, recovery and restored membership', () => {
  assert.equal(memberTitle('otp', { isNewMember: true }), 'Pendaftaran berjaya');
  assert.equal(memberTitle('otp', { isNewMember: false }), 'Selamat kembali!');
  assert.equal(memberTitle('otp', {}), 'Selamat kembali!');
  assert.equal(memberTitle('login'), 'Selamat kembali!');
  assert.equal(memberTitle('bind'), 'Akaun Telegram berjaya dipautkan!');
  assert.equal(memberTitle('recover'), 'Hadiah berjaya dituntut!');
  assert.equal(memberTitle(), 'Keahlian EVO Club');
});

for (const mini of [false, true]) test('lost OTP response survives reload and hides prize until verification ' + mini, async () => {
  const store = mini ? miniAppTrialStorage(storage()) : storage();
  const challenge = { phone: user.phoneE164, challengeId: 'first' };
  let attempts = 0;
  const api = async (path: string, opts: any) => {
    if (path.endsWith('guest-spin')) return {
      claimToken: 'original', prize: { id: 'one' }, expiresAt: Math.floor(Date.now() / 1000) + 900, salesCode: mini ? null : 'DAVID',
    };
    if (path.endsWith('guest-status')) {
      assert.equal(opts.body.claimToken, 'original');
      return { claimed: true };
    }
    assert.equal(path, '/api/auth/otp/verify');
    assert.equal(opts.body.guestClaimToken, 'original');
    if (++attempts === 1) throw new TypeError('connection lost');
    if (attempts === 2) throw Object.assign(new Error('wrong OTP'), { code: 'OTP_INVALID', status: 401 });
    return { user, token: 'session', claimedReward: { prize: { id: 'one' } } };
  };
  const open = () => createCustomerFlow({ storage: store, api });
  const first = open();
  await first.spin('trial-browser', '', 'preview', 1);
  await assert.rejects(first.verify(challenge, 'code'), /connection lost/);
  assert.equal(first.state.pending.uncertain, true);
  assert.equal(first.state.pending.expiresAt, 0);
  assert.ok(!store.getItem('tgg_guest_expiry'));
  const restored = open();
  await restored.restore();
  assert.equal(restored.state.trialExpired, false);
  assert.equal(restored.state.pending?.claimed, true);
  assert.equal(restored.salesCode({ getCode: () => 'MISSING' }), '');
  assert.equal(restored.state.pending.prize, null);
  assert.ok(!store.getItem('tgg_guest_claim_prize'));
  await assert.rejects(restored.verify(challenge, 'wrong'), /wrong OTP/);
  assert.equal(restored.state.pending.claimed, true);
  const result = await restored.verify({ ...challenge, challengeId: 'new' }, 'code');
  assert.equal(result.claimedReward.prize.id, 'one');
  assert.equal(restored.state.pending, null);
  assert.ok(!store.getItem('tgg_guest_claim_token'));
});

test('a definite OTP rejection retains the pending prize deadline', async () => {
  const store = storage();
  const expiresAt = Math.floor(Date.now() / 1000) + 600;
  const f = createCustomerFlow({ storage: store, api: async (path: string) => {
    if (path.endsWith('guest-spin')) return { claimToken: 'trial', prize: { id: 'one' }, expiresAt };
    throw Object.assign(new Error('wrong OTP'), { code: 'OTP_INVALID', status: 401 });
  } });
  await f.spin('browser', '', 'preview', 1);
  await assert.rejects(f.verify({ phone: user.phoneE164, challengeId: 'c' }, 'wrong'), /wrong OTP/);
  assert.equal(f.state.pending.expiresAt, expiresAt);
  assert.equal(store.getItem('tgg_guest_expiry'), String(expiresAt));
});

test('paused welcome preview uses verified purchase balance and preserves intro after the response', async () => {
  const pools = { welcome:[], purchase:[{}], legacy:[{}] };
  const member = {...user, introAvailable:true, spinTickets:2, purchaseTickets:1, legacyTickets:0};
  assert.equal(memberPool(member,pools),'purchase');
  assert.equal(memberPool({...member,introAvailable:true},{...pools,welcome:[{}],purchase:[{purchaseFirst:true}]}),'purchase');
  assert.equal(memberPool({...member,introAvailable:true},{...pools,welcome:[{}],purchase:[{purchaseFirst:false}]}),'welcome');
  assert.equal(memberPool({...member,purchaseTickets:0},pools),'welcome');
  assert.equal(memberPool({...member,purchaseTickets:0,legacyTickets:1},pools),'legacy');
  const f = createCustomerFlow({ storage: storage(), api:async (path:string) =>
    path.endsWith('/spin') ? { reward:{prize:{id:'p'}},remainingTickets:1,introAvailable:true,
      purchaseTickets:0,legacyTickets:0 } : {token:'session',user:member} });
  await f.verify({phone:user.phoneE164,challengeId:'demo'},'123456');
  await f.spin('device');
  assert.equal(f.state.user.introAvailable,true);
  assert.equal(f.state.user.purchaseTickets,0);
  assert.equal(memberPool(f.state.user,pools),'welcome');
});

test('replaying a retired reward keeps only current slices for the next draw', async () => {
  const { runInNewContext } = await import('node:vm');
  const page = await readFile(new URL('../../web/public/js/app.js',import.meta.url),'utf8');
  const animation = page.slice(page.indexOf('async function animate('),page.indexOf('async function init('));
  const handler = page.slice(page.indexOf("$('spinBtn').addEventListener('click'"),page.indexOf("$('sendOtpBtn').addEventListener"));
  const current = {id:'live',pool:'PURCHASE',discountCents:177,preview:'latest'};
  const retired = {id:'old',pool:'PURCHASE',discountCents:50};
  let replay = true;
  const result: string[] = [];
  const context:any = {
    $:()=>({addEventListener:(_:string,fn:Function)=>{context.click=fn;}}),
    ready:true,wheelReady:true,busy:false,winningUserId:null,recoveredUserId:null,previewLocked:false,selectedPool:'purchase',angle:0,
    pools:{purchase:[current]},prizes:[current], fingerprint:'test',salesVisit:{getCode:()=>''},
    flow:{state:{user:{purchaseTickets:2}},hasUnresolvedSpin:()=>replay,spin:async()=>{
      if (replay) { replay=false; return retired; }
      return current;
    }},
    apiRequest:async()=>({prizes:[],purchasePrizes:[current],legacyPrizes:[]}),
    ui:{set:(key:string,label:string)=>{if(key==='drawResult')result.push(label);}},
    message:(_:string,label:string)=>label,prizeText:prizeLabel,salesBanner(){},showStatus(){},
    render(){if(context.selectedPool===null){context.selectedPool='purchase';context.prizes=[...context.pools.purchase];}},
    matchMedia:()=>({matches:false}),performance:{now:()=>0},requestAnimationFrame:(fn:Function)=>fn(2200),
    document:{addEventListener(){},removeEventListener(){}},window:{addEventListener(){},removeEventListener(){}},
    clearTimeout(){},setTimeout(){},
    wheelTarget,drawWheel(){},errorText:(error:Error)=>{throw error;},
  };
  runInNewContext(animation+'\n'+handler,context);
  await context.click();
  assert.deepEqual(result,['RM 0.50']);
  assert.deepEqual(Array.from(context.prizes,(p:any)=>p.id),['live']);
  await context.click();
  assert.deepEqual(result,['RM 0.50','RM 1.77']);
  assert.deepEqual(Array.from(context.prizes,(p:any)=>p.id),['live']);
  replay=true;
  context.apiRequest=async()=>{throw Error('offline');};
  context.errorText=()=> 'offline';
  await context.click();
  assert.equal(result.at(-1),'RM 0.50');
  assert.equal(context.prizes.length,0);
});
