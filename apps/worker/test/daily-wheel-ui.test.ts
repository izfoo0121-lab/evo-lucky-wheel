import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { app } from '../src/index.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';
import { createDailyWheelFlow, stopAngle } from '../../web/public/js/daily-wheel-flow.js';
import { createMockApi, mockScenario } from '../../web/public/js/daily-wheel-mock.js';
import { readPublic } from '../../../scripts/staging-assets.mjs';

type Api = Parameters<typeof createDailyWheelFlow>[0]['api'];
const userData = (id: number) => new URLSearchParams({ user: JSON.stringify({ id }) }).toString();
const initData = userData(123);
const outcome = { prize_id: 'Prize_2', spin_id: 'spin_1', spin_date: '2026-12-27', remaining_today: 2 };
const ok = () => Response.json(outcome);
const keyOf = (options: RequestInit) => new Headers(options.headers).get('Idempotency-Key')!;
function memory() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

test('only known mock scenarios on exact loopback hostnames', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    for (const mode of ['success', 'limit', 'disabled', 'empty', 'expired', 'offline']) {
      assert.equal(mockScenario(host, '?a=1&mock=' + mode), mode);
    }
    for (const search of ['', '?mock', '?mock=unknown', '?mock=constructor']) {
      assert.equal(mockScenario(host, search), null);
    }
  }
  for (const host of ['example.org', 'localhost.test', '127.0.0.1.example', '::1', '0.0.0.0']) {
    assert.equal(mockScenario(host, '?mock=success'), null);
  }
});

test('mock success allows three new requests and replays the original key even after limit', async () => {
  const api = createMockApi('success');
  let key = 'request_1';
  const flow = createDailyWheelFlow({ api, initData, makeKey: () => key });
  assert.deepEqual(await flow.loadConfig(), {
    enabled: true, daily_limit: 3, prizes: [1, 2, 3].map(n => ({ prize_id: 'Prize_' + n })),
  });
  const first = await flow.spin();
  assert.equal(first.remaining_today, 2);
  key = 'request_2';
  assert.equal((await flow.spin()).remaining_today, 1);
  key = 'request_3';
  assert.equal((await flow.spin()).remaining_today, 0);
  key = 'request_4';
  await assert.rejects(flow.spin(), { code: 'DAILY_LIMIT_REACHED', status: 409 });
  key = 'request_1';
  assert.deepEqual(await flow.spin(), first);
});

for (const [scenario, status, code] of [
  ['limit', 409, 'DAILY_LIMIT_REACHED'], ['disabled', 403, 'CAMPAIGN_DISABLED'],
  ['expired', 401, 'TG_PROOF_EXPIRED'], ['empty', 503, 'NO_PRIZES_AVAILABLE'],
] as const) {
  test('mock ' + scenario + ' matches config and rejection semantics', async () => {
    const flow = createDailyWheelFlow({ api: createMockApi(scenario), initData });
    const config = await flow.loadConfig();
    assert.equal(config.enabled, scenario !== 'disabled');
    assert.equal(config.prizes.length, scenario === 'empty' ? 0 : 3);
    await assert.rejects(flow.spin(), { status, code });
    assert.equal(flow.hasPending(), status === 401 || status === 503);
  });
}

test('offline mock commits before loss, refresh waits for click and replays the exact result', async () => {
  const storage = memory(), session = memory();
  const options = { initData, mode: 'mock-offline', storage, makeKey: () => 'original' };
  const flow = createDailyWheelFlow({ ...options, api: createMockApi('offline', session) });
  await assert.rejects(flow.spin(), /offline/);
  const [[key, saved]] = JSON.parse([...session.data.values()][0]);
  assert.equal(key, 'original');
  const api = createMockApi('offline', session);
  let posts = 0;
  const reloaded = createDailyWheelFlow({
    ...options, makeKey: () => 'different',
    api: (path, options) => {
      if (options.method === 'POST') posts++;
      return api(path, options);
    },
  });
  await reloaded.loadConfig();
  assert.equal(reloaded.hasPending(), true);
  assert.equal(posts, 0);
  assert.deepEqual(await reloaded.spin(), saved);
  assert.equal(saved.remaining_today, 2);
  assert.equal(posts, 1);
  assert.equal(storage.data.size, 0);
  assert.equal((await reloaded.spin()).remaining_today, 1);
});

test('double click coalesces, key stored before POST, no user_id or prize_id supplied', async () => {
  const storage = memory();
  let calls = 0;
  const api: Api = async (path, options) => {
    calls++;
    assert.equal(path, '/api/daily-wheel/spin');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(String(options.body)), { initData });
    assert.deepEqual(options.headers, { 'Content-Type': 'application/json', 'Idempotency-Key': 'request_1' });
    assert.deepEqual([...storage.data.values()], ['request_1']);
    return ok();
  };
  const flow = createDailyWheelFlow({ api, initData, storage, makeKey: () => 'request_1' });
  const one = flow.spin(), two = flow.spin();
  assert.equal(one, two);
  assert.deepEqual(await one, outcome);
  assert.equal(calls, 1);
  assert.equal(storage.data.size, 0);
});

test('unverified user id only partitions pending storage, isolated across users and modes', async () => {
  const storage = memory();
  const api: Api = async () => { throw new TypeError('offline'); };
  const flow = (id: number, mode = 'real') =>
    createDailyWheelFlow({ storage, api, initData: userData(id) + '&auth_date=' + Date.now(), mode });
  await assert.rejects(flow(123).spin());
  assert.ok(flow(123).hasPending());
  assert.ok(!flow(456).hasPending());
  assert.ok(!flow(123, 'mock-success').hasPending());
  await assert.rejects(flow(456).spin());
  assert.equal(storage.data.size, 2);
  for (const slot of storage.data.keys()) assert.doesNotMatch(slot, /user=|auth_date/);
});

for (const operation of ['getItem', 'setItem', 'removeItem'] as const) {
  test('storage throws on ' + operation + ', memory retains pending key until success', async () => {
    const storage = memory();
    storage[operation] = () => { throw new Error('blocked'); };
    const keys: string[] = [];
    const api: Api = async (_, opts) => {
      keys.push(keyOf(opts));
      if (keys.length === 1) throw new TypeError('offline');
      return ok();
    };
    const flow = createDailyWheelFlow({ api, storage, initData });
    await assert.rejects(flow.spin());
    assert.ok(flow.hasPending());
    await flow.spin();
    assert.ok(!flow.hasPending());
    await flow.spin();
    assert.equal(keys[0], keys[1]);
    assert.notEqual(keys[1], keys[2]);
  });
}

for (const [status, code, clear] of [
  [400, 'INVALID_BODY', true], [400, 'INVALID_IDEMPOTENCY_KEY', true],
  [403, 'CAMPAIGN_DISABLED', true], [409, 'DAILY_LIMIT_REACHED', true],
  [401, 'INVALID_TG_PROOF', false], [500, 'INTERNAL_ERROR', false],
  [503, 'NO_PRIZES_AVAILABLE', false], [503, 'CAMPAIGN_DISABLED', false],
  [409, 'OTHER', false], [403, 'OTHER', false],
] as const) {
  test(status + ' ' + code + (clear ? ' clears' : ' retries') + ' key', async () => {
    const storage = memory();
    const keys: string[] = [];
    const api: Api = async (_, opts) => {
      keys.push(keyOf(opts));
      return keys.length > 1 ? ok() : Response.json({ error: { code } }, { status });
    };
    const flow = createDailyWheelFlow({ api, initData, storage });
    await assert.rejects(flow.spin(), { status, code });
    assert.equal(flow.hasPending(), !clear);
    assert.equal(storage.data.size, clear ? 0 : 1);
    await flow.spin();
    assert.equal(keys[0] === keys[1], !clear);
    assert.equal(storage.data.size, 0);
  });
}

test('timeout aborts and keeps the key even if the API ignores cancellation', async () => {
  const keys: string[] = [];
  let signal: AbortSignal | null | undefined;
  const api: Api = async (_, opts) => {
    keys.push(keyOf(opts));
    if (keys.length > 1) return ok();
    signal = opts.signal;
    return new Promise<Response>(() => {});
  };
  const flow = createDailyWheelFlow({ api, initData, timeoutMs: 20 });
  await assert.rejects(flow.spin(), { code: 'TIMEOUT' });
  assert.equal(signal?.aborted, true);
  assert.deepEqual(await flow.spin(), outcome);
  assert.equal(keys[0], keys[1]);
});

test('config requires a boolean switch, valid limit and unique nonempty ids', async () => {
  const valid = { enabled: true, daily_limit: 3, prizes: [] };
  for (const body of [null, {}, [], { ...valid, enabled: 1 },
    ...[-1, 101, 0.5, '1'].map(daily_limit => ({ ...valid, daily_limit })),
    ...[null, [null], [{}], [{ prize_id: ' ' }], [outcome, outcome]].map(prizes => ({ ...valid, prizes })),
  ]) {
    const api: Api = async () => Response.json(body);
    await assert.rejects(createDailyWheelFlow({ api, initData }).loadConfig(), { code: 'INVALID_RESPONSE' });
  }
});

test('invalid spin response is inconclusive and retries with the same key', async () => {
  for (const body of [null, {}, { ...outcome, prize_id: '' }, { ...outcome, spin_id: 12 },
    { ...outcome, spin_date: '2026-02-30' }, { ...outcome, spin_date: 'yesterday' },
    { ...outcome, remaining_today: -1 }, { ...outcome, remaining_today: '2' }]) {
    const keys: string[] = [];
    const api: Api = async (_, opts) => {
      keys.push(keyOf(opts));
      if (keys.length === 1) return new Response('bad json');
      return keys.length === 2 ? Response.json(body) : ok();
    };
    const flow = createDailyWheelFlow({ api, initData });
    for (let i = 0; i < 2; i++) await assert.rejects(flow.spin(), { code: 'INVALID_RESPONSE' });
    assert.deepEqual(await flow.spin(), outcome);
    assert.equal(new Set(keys).size, 1);
  }
});

test('each clockwise sector centre lands at the fixed top pointer, missing prizes do not land', () => {
  for (const length of [1, 2, 3, 7, 12]) {
    const prizes = Array.from({ length }, (_, i) => ({ prize_id: String(i) }));
    prizes.forEach(({ prize_id }, index) => {
      const rotation = stopAngle(prizes, prize_id);
      assert.ok(rotation !== null);
      const centre = (index + .5) * 360 / length;
      assert.ok(Math.abs(centre + rotation - 360) < 1e-9);
    });
    assert.equal(stopAngle(prizes, 'unknown'), null);
  }
  assert.equal(stopAngle([], 'missing'), null);
});

test('signed flow through the real app and memory D1 replays a lost success once', async t => {
  const { db, sqlite } = createD1Shim();
  t.after(() => sqlite.close());
  const env = createTestEnv(db);
  sqlite.exec('UPDATE daily_wheel_config SET enabled=1, daily_limit=3');
  const user = JSON.stringify({ id: 123 });
  const auth_date = String(Math.floor(Date.now() / 1000));
  const secret = createHmac('sha256', 'WebAppData').update(env.TG_BOT_TOKEN!).digest();
  const hash = createHmac('sha256', secret).update('auth_date=' + auth_date + '\nuser=' + user).digest('hex');
  const signed = new URLSearchParams({ user, auth_date, hash }).toString();
  let lost;
  const api: Api = async (path, opts) => {
    const response = await app.request(path, opts, env);
    if (!lost && opts.method === 'POST') {
      assert.equal(response.status, 200);
      lost = await response.json();
      throw new TypeError('offline');
    }
    return response;
  };
  const flow = createDailyWheelFlow({ api, initData: signed });
  const config = await flow.loadConfig();
  assert.equal(config.daily_limit, 3);
  await assert.rejects(flow.spin(), /offline/);
  const replay = await flow.spin();
  assert.deepEqual(replay, lost);
  assert.equal(replay.remaining_today, 2);
  assert.ok(config.prizes.some(p => p.prize_id === replay.prize_id));
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM spin_results').get()?.n, 1);
  assert.equal(sqlite.prepare('SELECT SUM(spin_count) AS n FROM spin_logs').get()?.n, 1);
});

test('existing pages and modules remain isolated, staging still ships exactly 23 assets', () => {
  const dir = fileURLToPath(new URL('../../web/public/', import.meta.url));
  for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (!/\.(html|js|css)$/.test(file) || /(^|[\\/])daily-wheel[.-]/.test(file)) continue;
    assert.doesNotMatch(readFileSync(join(dir, file), 'utf8'), /daily-wheel/, file);
  }
  const assets = readPublic(dir);
  assert.equal(assets.size, 23);
  assert.ok([...assets.keys()].every(file => !file.includes('daily-wheel')));
  const html = readFileSync(join(dir, 'daily-wheel.html'), 'utf8');
  assert.match(html, /name="robots" content="noindex"/);
  assert.deepEqual([...html.matchAll(/(?:href|src)="([^"]+)"/g)].map(match => match[1]),
    ['/css/daily-wheel.css', '/js/daily-wheel.js']);
});
