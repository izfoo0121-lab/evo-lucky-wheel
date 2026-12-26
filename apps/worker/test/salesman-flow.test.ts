import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('../../web/public/js/salesman-flow.js', import.meta.url), 'utf8');
const { createSalesmanFlow, salesmanErrorText } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const purchase = { memberCode: 'ABC123', saleReference: 'TMP-ONE', purchaseQuantity: 2 };

const complete = (body=purchase,id='g1') => ({grant:{id,salesmanId:'seller-1',...body,tickets:1},replayed:false});
const account = {token:'fixture',salesman:{id:'seller-1',code:'DEMO'}};

for (const [reason, patch] of Object.entries({
  'id alone':null,'blank id':{id:' '}, 'numeric id':{id:1},
  'missing salesman':{salesmanId:undefined},'wrong salesman':{salesmanId:'seller-2'},
  'different member':{memberCode:'OTHER'},'changed invoice':{saleReference:'TMP-TWO'},
  'changed quantity':{purchaseQuantity:1},'string quantity':{purchaseQuantity:'2'},
  'missing tickets':{tickets:undefined},'non-numeric tickets':{tickets:'1'},
  'unexpected count for current contract':{tickets:2},'no tickets':{tickets:0},
})) {
  test('unconfirmed grant preserves original identity and key on '+reason, async () => {
    const calls:any[]=[];
    const first=patch===null?{id:'g1'}:{...complete().grant,...patch};
    const f=createSalesmanFlow({key:()=>'fixture-key-'+calls.length,api:async(path:string,opts:any)=>{
      if(path.endsWith('/login')) return account;
      calls.push(opts);
      return calls.length===1 ? {grant:first} : {...complete(),replayed:true};
    }});
    await f.login('DEMO','fixture');
    await assert.rejects(f.grant({...purchase,memberCode:' abc123 ',saleReference:' tmp-one '}),/返回结果不完整|回执/);
    assert.equal(f.state.receipt,null);
    assert.equal(f.state.busy,false);
    assert.deepEqual(f.state.pending.body,purchase);
    assert.throws(()=>f.newPurchase(),/尚未确认/);
    assert.equal(calls.length,1);
    await f.grant({...purchase,saleReference:'DIFFERENT'});
    assert.deepEqual(calls[0],calls[1]);
    assert.equal(f.state.pending,null);
    assert.deepEqual(f.state.receipt,complete().grant);
  });
}
function deferred() { let resolve: any; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
test('unknown grant result freezes payload and retries identical key without double submit', async () => {
  const calls: any[] = []; const pending = deferred();
  const f = createSalesmanFlow({ key: () => 'key-one', api: async (path: string, opts: any) => {
    if (path.endsWith('/login')) return account;
    calls.push(opts); if (calls.length === 1) throw Error('offline'); return pending.promise;
  } });
  await f.login('CODE', 'password');
  await assert.rejects(f.grant(purchase), /offline/);
  assert.throws(() => f.newPurchase(), /上一单的发放结果尚未确认/);
  const retry = f.grant({ ...purchase, saleReference: 'CHANGED' });
  await assert.rejects(f.grant(purchase), /正在处理/);
  assert.deepEqual(calls[0].body, calls[1].body); assert.equal(calls[0].headers['Idempotency-Key'], calls[1].headers['Idempotency-Key']);
  pending.resolve({...complete(),replayed:true}); await retry;
  assert.equal(f.state.receipt.id, 'g1'); assert.equal(f.state.pending, null);
});
test('late login and lookup responses cannot replace newer session or lookup', async () => {
  const slow = deferred(); let lookupCount = 0;
  const f = createSalesmanFlow({ api: async (path: string) => path.endsWith('/login') ? { token: 'token', salesman: {} } : (++lookupCount === 1 ? slow.promise : { customer: { memberCode: 'NEW' } }) });
  await f.login('CODE', 'password'); const old = f.lookup('OLD'); await f.lookup('NEW');
  slow.resolve({ customer: { memberCode: 'OLD' } }); await old; assert.equal(f.state.customer.memberCode, 'NEW');
  const d = deferred(); const g = createSalesmanFlow({ api: () => d.promise });
  const login = g.login('CODE', 'password'); g.logout(); d.resolve({ token: 'late', salesman: {} }); await login;
  assert.equal(g.state.token, '');
});
test('logout clears memory and late grant success cannot appear in a new session', async () => {
  const d = deferred(); const f = createSalesmanFlow({ api: async (path: string) => path.endsWith('/login') ? account : d.promise });
  await f.login('CODE', 'password'); const grant = f.grant(purchase); f.logout(); d.resolve(complete()); await grant;
  assert.equal(f.state.receipt, null); assert.equal(f.state.pending, null); assert.equal(f.state.token, '');
});
test('confirmed success cannot be submitted again and gets a fresh key only for a new purchase', async () => {
  let count = 0; const keys: string[] = [];
  const f = createSalesmanFlow({ key: () => `key-${++count}`, api: async (path: string, opts: any) => {
    if (path.endsWith('/login')) return account;
    keys.push(opts.headers['Idempotency-Key']); return complete(opts.body, `g-${count}`);
  } });
  await f.login('CODE', 'password'); await f.grant(purchase);
  await assert.rejects(f.grant(purchase), /本单已发放/); assert.equal(keys.length, 1);
  f.newPurchase(); await f.grant({ ...purchase, saleReference: 'NEW-SALE' });
  assert.deepEqual(keys, ['key-1', 'key-2']);
});
test('incomplete success response retains purchase identity for safe retry', async () => {
  const f = createSalesmanFlow({ api: async (path:string) => path.endsWith('/login') ? account : {} });
  await f.login('DEMO','fixture');
  await assert.rejects(f.grant(purchase), /返回结果不完整/);
  assert.deepEqual(f.state.pending.body, purchase); assert.equal(f.state.receipt, null); assert.equal(f.state.busy, false);
});
test('first authoritative rejection allows corrected purchase with new key', async () => {
  let n = 0; const calls: any[] = [];
  const f = createSalesmanFlow({ key: () => `key-${++n}`, api: async (_path: string, options: any) => {
    if (_path.endsWith('/login')) return account;
    calls.push(options);
    if (calls.length === 1) throw Object.assign(Error('already issued'), { status: 409, code: 'SALE_REFERENCE_EXISTS' });
    return complete(options.body,'new-grant');
  } });
  await f.login('DEMO','fixture');
  await assert.rejects(f.grant(purchase)); assert.equal(f.state.pending, null);
  await f.grant({ ...purchase, saleReference: 'INV / 2026.002' });
  assert.notEqual(calls[0].headers['Idempotency-Key'], calls[1].headers['Idempotency-Key']);
  assert.equal(calls[1].body.saleReference, 'INV / 2026.002');
});
test('authoritative errors after ambiguous errors preserve original key and payload', async () => {
  for (const first of [Error('network'), Object.assign(Error('server'), { status: 500 })]) {
    let count = 0; const calls: any[] = [];
    const f = createSalesmanFlow({ api: async (_path: string, options: any) => {
      if (_path.endsWith('/login')) return account;
      calls.push(options); if (++count === 1) throw first;
      throw Object.assign(Error('quota'), { status: 409, code: 'QUOTA_EXCEEDED' });
    } });
    await f.login('DEMO','fixture');
    await assert.rejects(f.grant(purchase)); const pending = f.state.pending;
    assert.ok(pending);
    await assert.rejects(f.grant({ ...purchase, saleReference: 'CHANGED' }));
    assert.equal(f.state.pending, pending); assert.deepEqual(calls[0], calls[1]);
  }
});
test('invalid input is rejected before creating pending request', async () => {
  let calls = 0; const f = createSalesmanFlow({ api: async () => { calls++; return {}; } });
  await assert.rejects(f.grant(purchase),/无法确认销售员身份/);
  for (const invalid of [{ ...purchase, saleReference: '发票' }, { ...purchase, saleReference: '/12' }, { ...purchase, purchaseQuantity: 0 }, { ...purchase, purchaseQuantity: 1000001 }, { ...purchase, purchaseQuantity: 1.2 }]) {
    await assert.rejects(f.grant(invalid)); assert.equal(f.state.pending, null);
  }
  assert.equal(calls, 0);
});

test('salesman errors are Chinese even when the API or browser returns English', () => {
  const apiError = (code: string) => Object.assign(new Error('Request failed'), { code });
  assert.match(salesmanErrorText(apiError('SALE_REFERENCE_EXISTS')), /单据.*已发放/);
  assert.match(salesmanErrorText(apiError('QUOTA_EXCEEDED')), /额度/);
  assert.match(salesmanErrorText(new TypeError('Failed to fetch')), /网络/);
  assert.match(salesmanErrorText(apiError('UNKNOWN')), /请求失败/);
  assert.match(salesmanErrorText(new Error('Unknown error')), /请求失败/);
});
