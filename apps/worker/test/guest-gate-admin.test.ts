import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { app } from '../src/index.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

const path = '/api/admin/guest-gate';
const pause = {revision:1, paused:true};
function setup(t: TestContext) {
  const {db,sqlite} = createD1Shim();
  t.after(() => sqlite.close());
  const env = createTestEnv(db);
  const request = (body?:unknown, headers:Record<string,string>={'X-Admin-Key':env.ADMIN_API_KEY!}, route=path) =>
    app.request(route, {method:body===undefined?'GET':'PUT', headers, body:JSON.stringify(body)}, env);
  return {request,sqlite};
}

test('only the owner can read or change the independent guest gate, with strict input', async t => {
  const {request} = setup(t);
  for (const headers of [{}, {'X-Admin-Key':'wrong'}, {Authorization:'Bearer demo'}]) {
    assert.equal((await request(undefined,headers)).status,403);
    assert.equal((await request(pause,headers)).status,403);
  }
  for (const bad of [null, [], {}, {paused:true}, {...pause, paused:1}, {...pause, paused:'true'},
    {...pause, from:1}, ...[0, -1, '1', 1.5, Number.MAX_SAFE_INTEGER+1].map(revision=>({...pause,revision}))]) {
    assert.equal((await request(bad)).status,400);
  }
  const current = await request();
  assert.match(current.headers.get('cache-control')!,/no-store/);
  assert.deepEqual(await current.json(),{revision:1,paused:false});
});

test('guest gate CAS accepts one change, remains independent of global pause and restore', async t => {
  const {request,sqlite} = setup(t);
  const policy = () => sqlite.prepare('SELECT * FROM club_policy').get()!;
  const before = policy();
  const pair = await Promise.all([request(pause),request(pause)]);
  assert.deepEqual(pair.map(r=>r.status).sort(),[200,409]);
  const saved = pair.find(r=>r.ok)!;
  assert.match(saved.headers.get('cache-control')!,/no-store/);
  assert.deepEqual(await saved.json(),{revision:2,paused:true});
  assert.deepEqual(policy(),before);
  const route = '/api/admin/club-control';
  const changed = await request({revision:before.revision,paused:true,
    legacy_enabled:!!before.legacy_enabled,purchase_first:!!before.purchase_first},undefined,route);
  assert.equal(changed.status,200);
  const restored = await request({revision:policy().revision,from:before.revision},undefined,route);
  assert.equal(restored.status,200);
  assert.deepEqual(await (await request()).json(),{revision:2,paused:true});
  assert.equal((await request({revision:1,paused:false})).status,409);
  assert.deepEqual(await (await request({revision:2,paused:false})).json(),{revision:3,paused:false});
});

const source = readFileSync(new URL('../../web/public/js/admin-pools.js',import.meta.url),'utf8')
  .replace('export function setupPoolEditor','function setupPoolEditor');
const html = readFileSync(new URL('../../web/public/admin.html',import.meta.url),'utf8');
function page(respond:(body:any)=>unknown) {
  const elems = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,{replaceChildren(){},reset(){}}]));
  const get = (id:string):any=>elems.get(id);
  const calls:any[]=[];
  let ended=0;
  const reset = runInNewContext(source+'\nsetupPoolEditor(api,logout)',{
    document:{getElementById:get},confirm:()=>true,logout:()=>ended++,
    api:(route:string,options:any={})=>{
      calls.push([route,options.method||'GET',options.body]);
      return respond(options.body);
    },
  });
  return {read:get('readGuestGate'),toggle:get('toggleGuestGate'),info:get('guestGateStatus'),calls,reset,ended:()=>ended};
}

test('owner explicitly reads guest gate, toggles once and sees the matching revision', async () => {
  const ui = page(body=>body?{revision:2,paused:true}:{revision:1,paused:false});
  assert.equal(ui.calls.length,0);
  assert.equal(ui.toggle.disabled,true);
  await ui.read.onclick();
  assert.match(ui.toggle.textContent,/暂停新游客试玩/);
  const first = ui.toggle.onclick();
  await ui.toggle.onclick();
  await first;
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls)),[[path,'GET',null],[path,'PUT',pause]]);
  assert.match(ui.toggle.textContent,/恢复新游客试玩/);
  assert.match(ui.info.textContent,/已暂停.*v2/);
});

test('admin never reports a successful guest switch for rollback or mismatched response', async () => {
  for (const reply of [null,{revision:2,paused:1},{revision:2,paused:false},{revision:3,paused:true},404,409]) {
    const ui = page(body=>{
      if (!body) return {revision:1,paused:false};
      if (typeof reply==='number') throw Object.assign(Error(),{status:reply});
      return reply;
    });
    await ui.read.onclick();
    await ui.toggle.onclick();
    assert.match(ui.info.textContent,/未确认/);
    assert.equal(ui.toggle.disabled,true);
    assert.equal(ui.read.disabled,false);
    assert.equal(ui.calls.length,2);
  }
});

test('unfinished old trials leave a visible owner action instead of a false reopen',async()=>{
  const ui=page(body=>{
    if(body)throw Object.assign(Error(),{status:409,code:'GUEST_LEGACY_PENDING'});
    return {revision:1,paused:true};
  });
  await ui.read.onclick();
  await ui.toggle.onclick();
  assert.match(ui.info.textContent,/未恢复.*旧版待领取/);
  assert.equal(ui.toggle.disabled,true);
  assert.equal(ui.read.disabled,false);
});

test('an old guest switch response cannot overwrite or sign out a later owner session', async () => {
  for (const forbidden of [false,true]) {
    const late = Promise.withResolvers<any>();
    let reads=0;
    const ui = page(body=>body?late.promise:{revision:++reads===1?1:4,paused:false});
    await ui.read.onclick();
    const pending = ui.toggle.onclick();
    ui.reset();
    await ui.read.onclick();
    if (forbidden) late.reject(Object.assign(Error(),{status:403}));
    else late.resolve({revision:2,paused:true});
    await pending;
    assert.equal(ui.ended(),0);
    assert.match(ui.info.textContent,/v4/);
    assert.match(ui.toggle.textContent,/暂停新游客试玩/);
  }
});
