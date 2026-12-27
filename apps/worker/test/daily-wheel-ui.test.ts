import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { angleAt, crossings, endAngle, pointerTilt, SPIN_MS } from '../../web/public/js/daily-wheel-effects.js';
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

test('3.6 second trajectory continues clockwise through five turns to every centre', () => {
  assert.equal(SPIN_MS, 3600);
  for (const count of [1, 2, 3, 7, 12]) {
    const prizes = Array.from({ length: count }, (_, i) => ({ prize_id: String(i) }));
    let start = 0;
    for (const { prize_id } of prizes) {
      const target = stopAngle(prizes, prize_id)!;
      const end = endAngle(start, target);
      assert.ok(end - start >= 1800 && end - start < 2160);
      assert.ok(Math.abs(end % 360 - target) < 1e-8);
      assert.equal(angleAt(start, end, 0), start);
      assert.equal(angleAt(start, end, SPIN_MS), end);
      assert.equal(angleAt(start, end, 8000), end);
      let previous = start, speed = 0;
      for (let t = 10; t <= SPIN_MS; t += 10) {
        const angle = angleAt(start, end, t);
        assert.ok(angle > previous);
        // Centre the velocity estimate on the peak, not on either side of it.
        const velocity = (angleAt(start, end, t + 1) - angleAt(start, end, t - 1)) / 2;
        assert.ok(t <= 720 ? velocity > speed : velocity < speed);
        speed = velocity;
        previous = angle;
      }
      start = end;
    }
  }
  for (const t of [0, 720, SPIN_MS]) {
    const pos = (offset: number) => angleAt(150, 2200, t + offset);
    const h = .01;
    assert.ok(Math.abs((pos(h) - pos(0)) / h - (pos(0) - pos(-h)) / h) < .0001);
  }
});

test('edge counts exclude the initial edge, include the last and tolerate skipped frames', () => {
  assert.equal(crossings(0, 119, 3), 0);
  assert.equal(crossings(119, 120, 3), 1);
  assert.equal(crossings(120, 121, 3), 0);
  assert.equal(crossings(350, 720, 3), 4);
  assert.equal(crossings(0, 1800, 7), 35);
  assert.equal(crossings(0, 1800, 1), 0);
  assert.equal(crossings(0, 1800, 0), 0);
  assert.equal(crossings(360 / 7, 720 / 7, 7), 1);
  assert.equal(pointerTilt(0, 200), 0);
  assert.ok(pointerTilt(70, 200) < -8);
  for (let age = 0; age <= 200; age++) {
    const tilt = pointerTilt(age, 200);
    assert.ok(tilt >= -12 && tilt <= 0);
    assert.equal(pointerTilt(age, 0), 0);
  }
  assert.equal(pointerTilt(140, 200), 0);
});

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
let pageNumber = 0;

async function page(t: TestContext, scenario: string, reduce = false, api?: Api) {
  let now = 0, sequence = 0, draws = 0, clears = 0, openings = 0;
  let focused = '', atOpen = '';
  const frames = new Map<number, (time: number) => void>();
  let timerSequence = 0;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const context = {
    scale() {}, fillRect() { draws++; }, clearRect() { clears++; },
  };
  class Element {
    id: string;
    hidden = false;
    disabled = false;
    textContent = '';
    className = '';
    width = 0;
    height = 0;
    children: Element[] = [];
    handlers = new Map<string, () => void>();
    style = {
      transform: '', highlight: '',
      setProperty(_: string, value: string) { this.highlight = value; },
      removeProperty() { this.highlight = ''; },
    };
    constructor(id: string) { this.id = id; }
    replaceChildren() { this.children = []; }
    append(child: Element) { this.children.push(child); }
    querySelectorAll() { return this.children; }
    addEventListener(type: string, fn: () => void) { this.handlers.set(type, fn); }
    click() { if (!this.disabled) this.handlers.get('click')!(); }
    focus() { focused = this.id; }
    showModal() { openings++; atOpen = nodes.wheel.className; }
    close() { this.handlers.get('close')!(); }
    getContext(): typeof context | null { return context; }
  }
  const html = readFileSync(new URL('../../web/public/daily-wheel.html', import.meta.url), 'utf8');
  const nodes = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, new Element(id)]));
  const localStorage = memory(), sessionStorage = memory();
  const globals = {
    HTMLElement: Element,
    location: { hostname: 'localhost', search: '?mock=' + scenario, hash: '#tgWebAppData=test' },
    document: { getElementById: (id: string) => nodes[id], createElement: () => new Element('') },
    window: { localStorage, sessionStorage, fetch: api, innerWidth: 390, innerHeight: 844, devicePixelRatio: 3 },
    matchMedia: () => ({ matches: reduce }),
    performance: { now: () => now },
    requestAnimationFrame(fn: (time: number) => void) { frames.set(++sequence, fn); return sequence; },
    cancelAnimationFrame(id: number) { frames.delete(id); },
    setTimeout(fn: () => void, delay: number) { const id = ++timerSequence; timers.set(id, { due: now + delay, fn }); return id; },
    clearTimeout(id: number) { timers.delete(id); },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  await import('../../web/public/js/daily-wheel.js?page=' + ++pageNumber);
  await flush();
  return {
    ...nodes, frames, localStorage, sessionStorage,
    stats: () => ({ draws, clears, openings, focused, atOpen, sequence }),
    async advance(ms: number) {
      now += ms;
      for (const [id, frame] of [...frames]) {
        frames.delete(id);
        frame(now);
      }
      for (const [id, timer] of [...timers]) {
        if (timer.due <= now) { timers.delete(id); timer.fn(); }
      }
      await flush();
    },
  };
}

test('controls lock before response, wheel lands before dialog, confetti expires and close restores focus', async t => {
  const ui = await page(t, 'success');
  ui.spin.click();
  assert.equal(ui.spin.disabled, true);
  assert.equal(ui.reload.disabled, true);
  assert.equal(ui.spin.textContent, '抽奖中…');
  assert.equal(ui.frames.size, 0);
  await flush();
  await ui.advance(720);
  await ui.advance(70);
  assert.notEqual(ui.pointer.style.transform, 'rotate(0deg)');
  assert.equal(ui.wheel.children[0].style.transform, ui.wheel.style.transform.replace('(', '(-'));
  await ui.advance(2809);
  assert.equal(ui.spin.textContent, '抽奖中…');
  assert.ok(ui.spin.disabled && ui.reload.disabled);
  assert.equal(ui.stats().openings, 0);
  assert.equal(ui.wheel.className, '');
  await ui.advance(1);
  assert.equal(ui.wheel.style.transform, 'rotate(2100deg)');
  assert.equal(ui.pointer.style.transform, 'rotate(0deg)');
  assert.equal(ui.wheel.className, 'won pulse');
  assert.equal(ui.stats().openings, 0);
  assert.equal(ui.result.hidden, true);
  assert.equal(ui.remaining.textContent, '\u5f85\u786e\u8ba4');
  await ui.advance(1199);
  assert.equal(ui.stats().openings, 0);
  assert.ok(ui.spin.disabled && ui.reload.disabled);
  assert.equal(ui.spin.textContent, '\u62bd\u5956\u4e2d\u2026');
  await ui.advance(1);
  assert.equal(ui.stats().atOpen, 'won pulse');
  assert.match(ui.wheel.style.highlight, /from 0deg.*120deg/);
  assert.equal(ui.stats().focused, 'dismiss');
  assert.equal(ui['win-prize'].textContent, 'Prize_1');
  assert.match(ui['win-count'].textContent, /2/);
  assert.equal(ui.spin.textContent, '开始抽奖');
  assert.equal(ui.confetti.width, 780);
  await ui.advance(850);
  assert.ok(ui.stats().draws > 0 && ui.stats().draws <= 90);
  await ui.advance(1150);
  assert.equal(ui.frames.size, 0);
  assert.ok(ui.stats().clears >= 2);
  assert.equal(ui.confetti.width, 0);
  ui.dismiss.click();
  assert.equal(ui.stats().focused, 'spin');
  assert.match(ui.result.textContent, /Prize_1/);
  ui.spin.click();
  assert.equal(ui.wheel.className, '');
  await flush();
  await ui.advance(0);
  assert.equal(ui.wheel.style.transform, 'rotate(2100deg)');
  await ui.advance(60000);
  assert.equal(ui.wheel.style.transform, 'rotate(4140deg)');
  await ui.advance(1200);
  assert.equal(ui.stats().openings, 2);
  assert.equal(ui.frames.size, 1);
  ui.win.close();
  assert.equal(ui.frames.size, 0);
  assert.equal(ui.confetti.height, 0);
  ui.reload.click();
  assert.equal(ui.wheel.style.highlight, '');
  assert.equal(ui.result.hidden, true);
  await flush();
});

test('reduced motion shows static wins and final close focuses reload', async t => {
  const ui = await page(t, 'success', true);
  for (let i = 1; i <= 3; i++) {
    ui.spin.click();
    await flush();
    assert.equal(ui.stats().sequence, 0);
    assert.equal(ui.wheel.className, 'won');
    assert.equal(ui.pointer.style.transform, 'rotate(0deg)');
    assert.equal(ui.stats().openings, i);
    ui.win.close();
    assert.equal(ui.stats().focused, i < 3 ? 'spin' : 'reload');
  }
});

function noWin(ui: Awaited<ReturnType<typeof page>>) {
  assert.equal(ui.stats().sequence, 0);
  assert.equal(ui.stats().openings, 0);
  assert.equal(ui.wheel.style.transform, '');
  assert.equal(ui.wheel.className, '');
  assert.equal(ui.wheel.style.highlight, '');
  assert.equal(ui.result.hidden, true);
  assert.equal(ui.reload.disabled, false);
}

for (const [mode, message, style] of [
  ['limit', /用完/, 'unavailable'], ['disabled', /未开启/, 'unavailable'],
  ['empty', /暂无/, 'unavailable'], ['expired', /已过期/, 'login'],
  ['offline', /网络.*待确认/, 'retry'],
] as const) {
  test('no win feedback for ' + mode, async t => {
    const ui = await page(t, mode);
    ui.spin.click();
    await flush();
    noWin(ui);
    assert.match(ui.status.textContent, message);
    assert.equal(ui.status.className, style);
    if (mode === 'offline') {
      const original = [...ui.localStorage.data.values()][0];
      assert.ok(original);
      assert.equal(ui.spin.textContent, '继续上次抽奖');
      ui.spin.click();
      await flush();
      await ui.advance(3600);
      await ui.advance(1200);
      const ledger = JSON.parse([...ui.sessionStorage.data.values()][0]);
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0][0], original);
      assert.equal(ui.stats().openings, 1);
      assert.equal(ui['win-prize'].textContent, ledger[0][1].prize_id);
      ui.win.close();
    }
  });
}

const configResponse = () => Response.json({ enabled: true, daily_limit: 3, prizes: [outcome] });
test('delayed POST keeps both controls locked and starts no effects until a valid result', async t => {
  const pending = Promise.withResolvers<Response>();
  const ui = await page(t, '', false, async (_, opts) => opts.method === 'GET'
    ? configResponse() : pending.promise);
  ui.spin.click();
  await ui.advance(5000);
  assert.equal(ui.stats().sequence, 0);
  assert.equal(ui.stats().openings, 0);
  assert.equal(ui.spin.textContent, '抽奖中…');
  assert.ok(ui.spin.disabled && ui.reload.disabled);
  pending.resolve(ok());
  await flush();
  assert.equal(ui.frames.size, 1);
  ui.confetti.getContext = () => { throw new Error('canvas disabled'); };
  await ui.advance(SPIN_MS);
  await ui.advance(1200);
  assert.equal(ui.stats().openings, 1);
  assert.equal(ui.frames.size, 0);
  assert.equal(ui['win-prize'].textContent, outcome.prize_id);
  ui.win.close();
});

test('unavailable inventory after config load skips effects and preserves the retry key', async t => {
  const ui = await page(t, '', false, async (_, opts) => opts.method === 'GET'
    ? configResponse() : Response.json({ error: { code: 'NO_PRIZES_AVAILABLE' } }, { status: 503 }));
  ui.spin.click();
  await flush();
  noWin(ui);
  assert.equal(ui.status.className, 'unavailable');
  assert.match(ui.status.textContent, /暂无/);
  assert.equal(ui.spin.textContent, '继续上次抽奖');
});

for (const [name, response, pattern] of [
  ['401', () => new Response('', { status: 401 }), /需重新登录/],
  ['502', () => new Response('', { status: 502 }), /服务.*待确认/],
  ['invalid', () => Response.json({ ...outcome, remaining_today: -1 }), /异常.*待确认/],
  ['timeout', () => new Promise<Response>(() => {}), /超时.*待确认/],
] as const) {
  test('inconclusive ' + name + ' keeps request and skips feedback', async t => {
    const ui = await page(t, '', false, async (_, opts) => opts.method === 'GET' ? configResponse() : response());
    if (name === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    ui.spin.click();
    if (name === 'timeout') t.mock.timers.tick(15000);
    await flush();
    noWin(ui);
    assert.match(ui.status.textContent, pattern);
    assert.equal(ui.spin.textContent, '继续上次抽奖');
  });
}

test('old result outside list displays original date directly and tolerates unavailable canvas', async t => {
  const prize_id = 'X'.repeat(300);
  const ui = await page(t, '', false, async (_, opts) => opts.method === 'GET'
    ? configResponse() : Response.json({ ...outcome, prize_id, spin_date: '2020-01-01' }));
  ui.confetti.getContext = () => null;
  ui.spin.click();
  await flush();
  assert.equal(ui.wheel.style.transform, '');
  assert.equal(ui.wheel.className, '');
  assert.equal(ui.stats().sequence, 0);
  assert.equal(ui.stats().openings, 1);
  assert.match(ui['win-title'].textContent, /2020-01-01/);
  assert.match(ui['win-count'].textContent, /待确认/);
  assert.equal(ui['win-prize'].textContent, prize_id);
  ui.win.close();
  assert.match(ui.result.textContent, /2020-01-01/);
});

test('single sector wins, then subsequent error clears highlight and cancels celebration', async t => {
  let posts = 0;
  const ui = await page(t, '', false, async (_, opts) => opts.method === 'GET'
    ? configResponse() : posts++ === 0 ? ok() : new Response('', { status: 500 }));
  ui.spin.click();
  await flush();
  await ui.advance(3600);
  await ui.advance(1200);
  assert.match(ui.wheel.style.highlight, /360deg/);
  assert.equal(ui.frames.size, 1);
  ui.spin.click();
  assert.equal(ui.frames.size, 0);
  await flush();
  assert.equal(ui.stats().openings, 1);
  assert.equal(ui.wheel.style.highlight, '');
  assert.equal(ui.wheel.className, '');
  assert.equal(ui.result.hidden, true);
  assert.match(ui.status.textContent, /待确认/);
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
