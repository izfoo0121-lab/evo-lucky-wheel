import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { app } from '../src/index.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

const base = '/api/daily-wheel';
const key = 'request_1';
const migration = '0015_daily_wheel.sql';

function setup(t: TestContext) {
  const { db, sqlite } = createD1Shim();
  t.after(() => sqlite.close());
  const env = createTestEnv(db);
  const token = env.TG_BOT_TOKEN!;
  function sign(id: string | number = 101, at = Math.floor(Date.now() / 1000)) {
    const user = JSON.stringify({ id });
    const secret = createHmac('sha256', 'WebAppData').update(token).digest();
    const hash = createHmac('sha256', secret).update(`auth_date=${at}\nuser=${user}`).digest('hex');
    return new URLSearchParams({ user, auth_date: String(at), hash }).toString();
  }

  function post(body: string, requestId = key, query = '') {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (requestId) headers.set('Idempotency-Key', requestId);
    return app.request(base + '/spin' + query, { method: 'POST', body, headers }, env);
  }
  const spin = (requestId = key, initData = sign()) => post(JSON.stringify({ initData }), requestId);
  const open = (limit = 1) => sqlite.prepare('UPDATE daily_wheel_config SET enabled=1, daily_limit=?').run(limit);
  const counts = () => ({ ...sqlite.prepare(`SELECT
    (SELECT count(*) FROM spin_logs) AS logs,
    (SELECT coalesce(sum(spin_count), 0) FROM spin_logs) AS spins,
    (SELECT count(*) FROM spin_results) AS results,
    (SELECT sum(stock_used) FROM daily_wheel_prizes) AS used`).get() });

  // Hold each request after selection, so every contender sees the same
  // pre-batch state even when signature verification finishes at different times.
  function race(size: number) {
    const batch = db.batch.bind(db);
    const gate = Promise.withResolvers<void>();
    let pending = size;
    t.mock.method(db, 'batch', async (statements: D1PreparedStatement[]) => {
      if (--pending === 0) gate.resolve();
      await gate.promise;
      return batch(statements);
    });
  }
  return { db, sqlite, env, sign, post, spin, open, counts, race };
}

const empty = { logs: 0, spins: 0, results: 0, used: 0 };

async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal((await response.json()).error.code, code);
}

async function success(response: Response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const result = await response.json();
  assert.deepEqual(Object.keys(result).sort(), ['prize_id', 'remaining_today', 'spin_date', 'spin_id']);
  assert.ok(result.spin_id);
  return result;
}

test('0015 preserves every seeded table from 0013 and enforces config and stock constraints', t => {
  const { sqlite } = createD1Shim('0014');
  t.after(() => sqlite.close());
  const tables = sqlite.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  const snapshot = () => tables.map(({ name }) => sqlite.prepare(`SELECT * FROM "${name}"`).all());
  const before = snapshot();
  sqlite.exec(readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8'));
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(sqlite.prepare(`SELECT prize_id, weight, stock_total, stock_used FROM daily_wheel_prizes
    ORDER BY sort_order`).all().map(row => Object.values(row)), [
    ['Prize_1', 70, 1000, 0], ['Prize_2', 25, 100, 0], ['Prize_3', 5, 10, 0],
  ]);
  for (const sql of [
    'INSERT INTO daily_wheel_config(id) VALUES (2)',
    'UPDATE daily_wheel_config SET enabled=2',
    'UPDATE daily_wheel_config SET daily_limit=-1',
    'UPDATE daily_wheel_config SET daily_limit=101',
    'UPDATE daily_wheel_config SET daily_limit=1.5',
    'UPDATE daily_wheel_prizes SET weight=-1',
    'UPDATE daily_wheel_prizes SET weight=0.5',
    'UPDATE daily_wheel_prizes SET stock_used=stock_total+1',
  ]) assert.throws(() => sqlite.exec(sql), /CHECK/);
});

test('config is public, disabled by default and exposes only active IDs in display order', async t => {
  const { sqlite, env, spin, counts } = setup(t);
  const config = async () => {
    const response = await app.request(base + '/config', {}, env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    return response.json();
  };
  assert.deepEqual(await config(), {
    enabled: false, daily_limit: 1, prizes: [{ prize_id: 'Prize_1' }, { prize_id: 'Prize_2' }, { prize_id: 'Prize_3' }],
  });
  await expectError(await spin(), 403, 'CAMPAIGN_DISABLED');
  assert.deepEqual(counts(), empty);
  sqlite.exec(`UPDATE daily_wheel_prizes SET sort_order=0 WHERE prize_id='Prize_3';
    UPDATE daily_wheel_prizes SET is_active=0 WHERE prize_id='Prize_2'`);
  assert.deepEqual((await config()).prizes, [{ prize_id: 'Prize_3' }, { prize_id: 'Prize_1' }]);
});

test('invalid JSON, types and missing or unsafe header keys are rejected before admission', async t => {
  const { post, sign, open, counts, spin } = setup(t);
  open();
  for (const body of ['{', 'null', 'true', '[]', '"text"', '{"initData":{}}', '{"initData":1}', '{"initData":null}']) {
    await expectError(await post(body), 400, 'INVALID_BODY');
  }
  for (const invalid of ['', 'x'.repeat(7), 'a'.repeat(129), 'unsafe/key', 'unsafe key']) {
    await expectError(await post(JSON.stringify({ initData: sign(), idempotencyKey: key }), invalid),
      400, 'INVALID_IDEMPOTENCY_KEY');
  }
  assert.deepEqual(counts(), empty);
  await success(await spin('ABC_123-'));
  await success(await spin('x'.repeat(128), sign(102)));
});

test('local mock settings never bypass the signed identity or expiry checks', async t => {
  const { env, open, post, spin, sign, counts } = setup(t);
  open();
  const changed = new URLSearchParams(sign());
  changed.set('user', JSON.stringify({ id: 102 }));
  await expectError(await spin(key, changed.toString()), 401, 'INVALID_TG_PROOF');
  await expectError(await post('{"user_id":"101"}'), 401, 'INVALID_TG_PROOF');
  await expectError(await spin(key, ''), 401, 'INVALID_TG_PROOF');
  await expectError(await spin(key, sign(101, Math.floor(Date.now() / 1000) - 1000)), 401, 'TG_PROOF_EXPIRED');
  for (const id of ['0', '-1', '01', '1.5', 'x', -1, 0]) {
    await expectError(await spin(key, sign(id)), 401, 'INVALID_TG_PROOF');
  }
  delete env.TG_BOT_TOKEN;
  await expectError(await spin(), 503, 'TG_CONFIG_MISSING');
  assert.deepEqual(counts(), empty);
});

test('only signed identity and server selection count, including unlimited stock', async t => {
  const { open, sqlite, sign, post, spin, counts } = setup(t);
  open(3);
  sqlite.exec(`UPDATE daily_wheel_prizes SET weight=0 WHERE prize_id='Prize_1';
    UPDATE daily_wheel_prizes SET is_active=0 WHERE prize_id='Prize_2';
    UPDATE daily_wheel_prizes SET stock_total=0 WHERE prize_id='Prize_3'`);
  await expectError(await spin(), 503, 'NO_PRIZES_AVAILABLE');
  assert.deepEqual(counts(), empty);
  sqlite.exec("UPDATE daily_wheel_prizes SET stock_total=NULL, weight=5000000000 WHERE prize_id='Prize_3'");
  const forged = { initData: sign('101'), user_id: '102', telegram_user_id: '102', prize_id: 'Prize_1' };
  const result = await success(await post(JSON.stringify(forged), key, '?user_id=102&prize_id=Prize_2'));
  assert.equal(result.prize_id, 'Prize_3');
  assert.equal(result.remaining_today, 2);
  assert.equal(sqlite.prepare('SELECT telegram_user_id FROM spin_results').get()!.telegram_user_id, '101');
  const second = await success(await spin(key, sign(102)));
  assert.notEqual(second.spin_id, result.spin_id);
  assert.equal(second.prize_id, 'Prize_3');
  assert.deepEqual(counts(), { logs: 2, spins: 2, results: 2, used: 2 });
});

test('both ends of each 70/25/5 weight interval select the expected prize', async t => {
  const { open, spin } = setup(t);
  open(6);
  const random = crypto.getRandomValues.bind(crypto);
  const rolls = [0, 69, 70, 94, 95, 99];
  t.mock.method(crypto, 'getRandomValues', (buffer: Uint32Array | Uint8Array) => {
    if (!(buffer instanceof Uint32Array)) return random(buffer);
    buffer[0] = rolls.shift()!;
    return buffer;
  });
  const expected = ['Prize_1', 'Prize_1', 'Prize_2', 'Prize_2', 'Prize_3', 'Prize_3'];
  for (const [i, prize] of expected.entries()) {
    assert.equal((await success(await spin('request_' + i))).prize_id, prize);
  }
  assert.deepEqual(rolls, []);
});

for (const limit of [1, 3]) {
  test(`daily limit ${limit} holds under simultaneous distinct keys`, async t => {
    const { sqlite, open, race, spin, counts } = setup(t);
    open(limit);
    race(5);
    const responses = await Promise.all(Array.from({ length: 5 }, (_, i) => spin('request_' + i)));
    const accepted = responses.filter(r => r.ok);
    assert.equal(accepted.length, limit);
    for (const response of accepted) await success(response);
    for (const response of responses.filter(r => !r.ok)) await expectError(response, 409, 'DAILY_LIMIT_REACHED');
    assert.deepEqual(counts(), { logs: 1, spins: limit, results: limit, used: limit });
    const results = sqlite.prepare('SELECT spin_no, spin_id FROM spin_results ORDER BY spin_no').all();
    assert.deepEqual(results.map(r => r.spin_no), Array.from({ length: limit }, (_, i) => i + 1));
    assert.equal(sqlite.prepare('SELECT last_spin_id FROM spin_logs').get()!.last_spin_id, results.at(-1)!.spin_id);
  });
}

test('a zero limit rejects the first spin and a limit lowered during selection blocks the batch', async t => {
  const { db, open, spin, counts } = setup(t);
  open(0);
  await expectError(await spin(), 409, 'DAILY_LIMIT_REACHED');
  open();
  const batch = db.batch.bind(db);
  t.mock.method(db, 'batch', async (statements: D1PreparedStatement[]) => {
    open(0);
    return batch(statements);
  });
  await expectError(await spin(), 409, 'DAILY_LIMIT_REACHED');
  assert.deepEqual(counts(), empty);
});

test('concurrent copies of a request share one result even with remaining quota', async t => {
  const { open, race, spin, counts } = setup(t);
  open(3);
  race(5);
  const responses = await Promise.all(Array.from({ length: 5 }, () => spin()));
  const results = await Promise.all(responses.map(success));
  for (const result of results) assert.deepEqual(result, results[0]);
  assert.equal(results[0].remaining_today, 2);
  assert.deepEqual(counts(), { logs: 1, spins: 1, results: 1, used: 1 });
});

test('two users racing for the last item cannot oversell and the loser retains quota', async t => {
  const { open, sqlite, race, spin, sign, counts } = setup(t);
  open();
  sqlite.exec("UPDATE daily_wheel_prizes SET stock_total=(prize_id='Prize_1')");
  race(2);
  const responses = await Promise.all([spin(key, sign(101)), spin(key, sign(102))]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 503]);
  assert.equal((await success(responses.find(r => r.ok)!)).prize_id, 'Prize_1');
  const loser = responses.findIndex(r => !r.ok);
  await expectError(responses[loser]!, 503, 'NO_PRIZES_AVAILABLE');
  assert.deepEqual(counts(), { logs: 1, spins: 1, results: 1, used: 1 });
  sqlite.exec("UPDATE daily_wheel_prizes SET stock_total=1 WHERE prize_id='Prize_2'");
  assert.equal((await success(await spin(key, sign(101 + loser)))).prize_id, 'Prize_2');
});

test('unavailable stock never consumes quota and disabling between selection and batch stops admission', async t => {
  const { db, open, sqlite, spin, counts } = setup(t);
  open();
  sqlite.exec('UPDATE daily_wheel_prizes SET stock_total=0');
  await expectError(await spin(), 503, 'NO_PRIZES_AVAILABLE');
  sqlite.exec('UPDATE daily_wheel_prizes SET stock_total=1');
  const batch = db.batch.bind(db);
  t.mock.method(db, 'batch', async (statements: D1PreparedStatement[]) => {
    sqlite.exec('UPDATE daily_wheel_config SET enabled=0');
    return batch(statements);
  });
  await expectError(await spin(), 403, 'CAMPAIGN_DISABLED');
  assert.deepEqual(counts(), empty);
});

test('lost stock is reselected and four rejected batches leave no spin behind', async t => {
  const { db, open, sqlite, spin, counts } = setup(t);
  open();
  sqlite.exec("UPDATE daily_wheel_prizes SET is_active=(prize_id='Prize_1')");
  const batch = db.batch.bind(db);
  let attempts = 0;
  t.mock.method(db, 'batch', async (statements: D1PreparedStatement[]) => {
    attempts++;
    sqlite.exec('UPDATE daily_wheel_prizes SET stock_total=0');
    const result = await batch(statements);
    sqlite.exec("UPDATE daily_wheel_prizes SET stock_total=1, is_active=(prize_id='Prize_2')");
    return result;
  }, { times: 4 });
  await expectError(await spin(), 503, 'STOCK_CONTENTION');
  assert.equal(attempts, 4);
  assert.deepEqual(counts(), empty);
  sqlite.exec("UPDATE daily_wheel_prizes SET is_active=(prize_id='Prize_1')");
  t.mock.method(db, 'batch', async (statements: D1PreparedStatement[]) => {
    sqlite.exec("UPDATE daily_wheel_prizes SET is_active=(prize_id='Prize_2')");
    return batch(statements);
  }, { times: 1 });
  assert.equal((await success(await spin())).prize_id, 'Prize_2');
  assert.deepEqual(counts(), { logs: 1, spins: 1, results: 1, used: 1 });
});

test('failure on the stock write rolls back the increment, last ID and result', async t => {
  const { open, sqlite, spin, counts } = setup(t);
  open(3);
  await success(await spin());
  const original = sqlite.prepare('SELECT * FROM spin_logs').get();
  sqlite.exec(`CREATE TRIGGER fail_stock BEFORE UPDATE OF stock_used ON daily_wheel_prizes
    BEGIN SELECT RAISE(ABORT, 'test rollback'); END;`);
  t.mock.method(console, 'error', () => {});
  await expectError(await spin('request_2'), 500, 'INTERNAL_ERROR');
  assert.deepEqual(sqlite.prepare('SELECT * FROM spin_logs').get(), original);
  assert.deepEqual(counts(), { logs: 1, spins: 1, results: 1, used: 1 });
  sqlite.exec('DROP TRIGGER fail_stock');
  assert.equal((await success(await spin('request_2'))).remaining_today, 1);
});

test('direct duplicate inserts are rejected independently for daily logs, spin numbers and request IDs', async t => {
  const { sqlite, open, spin } = setup(t);
  open();
  await success(await spin());
  assert.throws(() => sqlite.exec('INSERT INTO spin_logs SELECT * FROM spin_logs'), /UNIQUE.*spin_logs.telegram_user_id, spin_logs.spin_date/);
  assert.throws(() => sqlite.exec(`INSERT INTO spin_results
    SELECT 'other', telegram_user_id, spin_date, spin_no, prize_id, 'request_2', created_at FROM spin_results`),
    /UNIQUE.*spin_results.spin_no/);
  assert.throws(() => sqlite.exec(`INSERT INTO spin_results
    SELECT 'other', telegram_user_id, '2030-01-01', 1, prize_id, request_id, created_at FROM spin_results`),
    /UNIQUE.*spin_results.request_id/);
});

test('one timestamp per request, UTC+8 midnight reset and original-day replay after closure', async t => {
  const { sqlite, open, spin, sign, counts } = setup(t);
  const before = Date.parse('2026-01-01T15:59:59Z');
  const proof = sign(101, before / 1000);
  let clock = before;
  const now = t.mock.method(Date, 'now', () => clock);
  open(2);
  const first = await success(await spin(key, proof));
  assert.equal(now.mock.callCount(), 1);
  assert.equal(first.spin_date, '2026-01-01');
  assert.equal(first.remaining_today, 1);
  await success(await spin('request_2', proof));
  await expectError(await spin('request_3', proof), 409, 'DAILY_LIMIT_REACHED');
  clock += 1000;
  const next = await success(await spin('request_3', proof));
  assert.equal(next.spin_date, '2026-01-02');
  assert.equal(next.remaining_today, 1);
  assert.deepEqual(await success(await spin(key, proof)), { ...first, remaining_today: 0 });
  sqlite.exec('UPDATE daily_wheel_config SET enabled=0, daily_limit=5');
  await expectError(await spin(key, 'invalid'), 401, 'INVALID_TG_PROOF');
  assert.deepEqual(await success(await spin(key, proof)), { ...first, remaining_today: 3 });
  sqlite.exec('UPDATE daily_wheel_config SET daily_limit=1');
  assert.deepEqual(await success(await spin(key, proof)), { ...first, remaining_today: 0 });
  assert.deepEqual(counts(), { logs: 2, spins: 3, results: 3, used: 3 });
});
