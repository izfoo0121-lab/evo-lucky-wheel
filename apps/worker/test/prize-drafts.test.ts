import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { app } from '../src/index.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

const path = '/api/admin/prize-drafts';
const product = {
  kind: 'PRODUCT', name: 'EVO 示例', sku: 'EVO-DEMO', valueCents: 580,
  percentBps: null, quantity: 2, weightBps: 1200, validDays: 30, delivery: '候选方式待确认',
};
const percent = {
  kind: 'PERCENT', name: '10% 示例', sku: null, valueCents: null,
  percentBps: 1000, quantity: null, weightBps: null, validDays: null, delivery: null,
};
const other = { ...percent, kind: 'OTHER', name: '其他示例', percentBps: null };
const draft = { revision: 0, drafts: [product, percent, other] };

function setup(t: TestContext, before?: string) {
  const { db, sqlite } = createD1Shim(before);
  t.after(() => sqlite.close());
  const env = createTestEnv(db);
  const request = (body?: unknown, headers: Record<string, string> = { 'X-Admin-Key': env.ADMIN_API_KEY }) =>
    app.request(path, {
      method: body === undefined ? 'GET' : 'PUT', headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }, env);
  return { sqlite, request };
}

test('only the owner can read and save non-live drafts, including on an empty installation', async t => {
  const { sqlite, request } = setup(t);
  for (const headers of [{}, { Authorization: 'Bearer fixture' }, { 'X-Admin-Key': 'invalid' }]) {
    for (const body of [undefined, draft]) assert.equal((await request(body, headers)).status, 403);
  }
  const empty = await request();
  assert.equal(empty.status, 200);
  assert.match(empty.headers.get('Cache-Control')!, /no-store/);
  assert.deepEqual(await empty.json(), { revision: 0, drafts: [] });
  const result = await request({ ...draft, drafts: [{ ...product, name: ' EVO 示例 ' }, percent, other] });
  assert.equal(result.status, 200);
  assert.match(result.headers.get('Cache-Control')!, /no-store/);
  assert.deepEqual(await result.json(), { ...draft, revision: 1 });
  assert.deepEqual(await (await request()).json(), { ...draft, revision: 1 });
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM prize_draft_versions').get()!.n, 1);
});

test('competing saves and a lost-response retry create one revision, later removal preserves its history', async t => {
  const { sqlite, request } = setup(t);
  const updates = [draft, { revision: 0, drafts: [other] }];
  const responses = await Promise.all(updates.map(body => request(body)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const winner = updates[responses.findIndex(r => r.ok)];
  const retry = await request(winner);
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).error.code, 'PRIZE_DRAFT_CHANGED');
  assert.deepEqual(await (await request()).json(), { ...winner, revision: 1 });
  assert.deepEqual(await (await request({revision: 1, drafts: []})).json(), {revision: 2, drafts: []});
  const versions = sqlite.prepare('SELECT revision,drafts FROM prize_draft_versions ORDER BY revision').all();
  assert.equal(versions.length, 2);
  assert.deepEqual(JSON.parse(versions[0].drafts as string), winner.drafts);
});

test('the latest full draft snapshot remains readable without writes after a rejected edit', async t => {
  const { sqlite, request } = setup(t);
  const drafts = [
    { ...product, sku: 'X'.repeat(64), name:'🍜'.repeat(40), valueCents:100_000_000, delivery:'待'.repeat(120) },
    { ...percent, percentBps:10_000, weightBps:10_000 },
    { ...percent, percentBps:null },
  ];
  const response = await request({revision:0,drafts});
  assert.equal(response.status, 200);
  for (const patch of [{name:'\ud800'}, {name:'\u007f'}, {sku:' '}, {validDays:0}, {delivery:'待'.repeat(121)}]) {
    assert.equal((await request({revision:1,drafts:[other,{...product,...patch}]})).status, 400);
  }
  sqlite.exec('PRAGMA query_only=ON');
  assert.deepEqual(await (await request()).json(), {revision:1,drafts});
});

test('invalid drafts and accidental live fields fail as one unit without advancing revision', async t => {
  const { request } = setup(t);
  const bad = [null, [], {}, { ...draft, revision: '0' }, { ...draft, revision: -1 }, { ...draft, revision: 1.2 },
    { ...draft, active: true }, { ...draft, drafts: Array(51).fill(product) }, { ...draft, drafts: {} }];
  const invalidRows = [null, [], {kind:'OTHER'}, { ...other, kind: 'COUPON_FIXED' }, { ...other, sku:'x' },
    { ...other, percentBps: 20 }, { ...percent, percentBps: 0 }, { ...percent, percentBps: 10001 },
    { ...product, name: '  ' }, { ...product, delivery:'\u0000' }, { ...product, name:'x'.repeat(81) },
    { ...product, sku:'a'.repeat(65) }, { ...product, delivery:'a'.repeat(121) },
    { ...product, quantity: 0 }, { ...product, quantity: 1000001 }, { ...product, weightBps: -1 },
    { ...product, valueCents: 1.1 }, { ...product, valueCents: 100000001 }, { ...product, weightBps: 10001 },
    { ...product, validDays: 366 }, { ...product, validDays: '30' }, { ...product, active: true },
    { ...product, ['__proto__']: {} }, { ...other, delivery: undefined }, { ...product, name: ['x'] }];
  for (const body of [...bad, ...invalidRows.map(row => ({revision:0,drafts:[product,row]}))]) {
    const result = await request(body);
    assert.equal(result.status, 400);
    assert.equal((await result.json()).error.code, 'INVALID_PRIZE_DRAFT');
  }
  assert.deepEqual(await (await request()).json(), { revision: 0, drafts: [] });
  const edge = { ...product, weightBps:0, valueCents:0, validDays:365, quantity:1000000 };
  assert.equal((await request({revision:0,drafts:Array(50).fill(edge)})).status, 200);
});

test('0012 and draft edits leave all existing tables, previews, holds and issued coupons intact', async t => {
  const { sqlite, request } = setup(t, '0012');
  sqlite.exec("INSERT INTO guest_spin_claims(id,claim_token,guest_fingerprint,prize_id,expires_at,created_at) VALUES('draft-hold','held','browser','club_0_1',9999999999,1)");
  // The budget view uses the current MYT date. Keep the synthetic allocation
  // outside that moving window so crossing midnight cannot alter the comparison.
  sqlite.exec("UPDATE club_allocations SET day='2000-01-01' WHERE draw_id='draft-hold'");
  sqlite.exec("INSERT INTO coupons(id,code,user_id,prize_id,title,discount_cents,expires_at,created_at) VALUES('draft-coupon','TEST','user_demo_ref','club_0_0','Original',50,9999999999,1)");
  const tables = sqlite.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  const snapshot = () => [...tables.map(({name}) => sqlite.prepare('SELECT * FROM "' + name + '"').all()),
    sqlite.prepare('SELECT * FROM club_preview').all(), sqlite.prepare('SELECT * FROM club_budget').all()];
  const before = snapshot();
  sqlite.exec(readFileSync(new URL('../migrations/0012_prize_drafts.sql', import.meta.url), 'utf8'));
  assert.deepEqual(snapshot(), before);
  assert.equal((await request(draft)).status, 200);
  assert.equal((await request({ revision:1, drafts:[other] })).status, 200);
  assert.deepEqual(snapshot(), before);
});
