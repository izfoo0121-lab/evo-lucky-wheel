import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {translate,message} from '../../web/public/js/customer-i18n.js';
import {prizeLabel} from '../../web/public/js/customer-flow.js';
import {createVouchers} from '../../web/public/js/vouchers.js';
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createD1Shim,createTestEnv} from './d1-test-utils.ts';
import {readPool,publishPool} from '../src/services/club-pools.ts';
import {claimGuestSpinIfPresent, guestTrialSpin, listUserCoupons, nextMalaysiaMidnight,
  spinWheelAuthenticated} from '../src/services/wheel.service.ts';
import {createCustomerFlow} from '../../web/public/js/customer-flow.js';
import {app} from '../src/index.ts';

function setup(t:TestContext) {
  const {sqlite,db}=createD1Shim();
  t.after(()=>sqlite.close());
  return {sqlite,db,env:createTestEnv(db)};
}
const user='user_demo_ref';
const named = {cents:150,days:12,delay:2,minUnits:2,stackable:true,weight:100,stock:3,active:true,label:'  EVO Original  '};

test('versioned owner writes keep names on stock and restore without exposing a public write method',async t=>{
  const {db,env}=setup(t);
  const call=(action:string,body:object,owner=true)=>app.request('/api/admin/pools-v2/WELCOME'+action,{
    method:action?'POST':'PUT',headers:owner?{'X-Admin-Key':env.ADMIN_API_KEY}:{},body:JSON.stringify(body)
  },env);
  for(const action of ['','/stock','/restore']) {
    const denied=await call(action,{revision:1,prizes:[named]},false);
    assert.ok([401,403].includes(denied.status));
  }
  assert.equal((await call('',{revision:1,prizes:[named]})).status,200);
  const {stockKey}= (await readPool(db,'WELCOME')).prizes[0];
  assert.equal((await call('/stock',{revision:2,stockKey,stock:6})).status,200);
  assert.equal((await readPool(db,'WELCOME')).prizes[0].label,'EVO Original');
  assert.equal((await call('/restore',{revision:3,from:2})).status,200);
  const restored=(await readPool(db,'WELCOME')).prizes[0];
  assert.equal(restored.label,'EVO Original');
  assert.equal(restored.stock,6);
});

test('published names follow the prize identity across edits, older clients, stock and version restore',async t=>{
  const {db,sqlite}=setup(t);
  const initial=await readPool(db,'PURCHASE');
  assert.equal(initial.prizes[0].label,'');
  const first=await publishPool(db,'PURCHASE',{revision:1,prizes:[named]});
  assert.equal(first.prizes[0].label,'EVO Original');
  const {label,...oldClient}=first.prizes[0];
  const older=await publishPool(db,'PURCHASE',{revision:2,prizes:[{...oldClient,cents:175}]});
  assert.equal(older.prizes[0].label,label);
  const adjusted=await publishPool(db,'PURCHASE',{revision:3,stock:6,stockKey:oldClient.stockKey},'stock');
  assert.equal(adjusted.prizes[0].label,label);
  const reset=await publishPool(db,'PURCHASE',{revision:4,prizes:[{...adjusted.prizes[0],label:''}]});
  assert.equal(reset.prizes[0].label,'');
  assert.equal(sqlite.prepare("SELECT title FROM wheel_prizes WHERE revision=5 AND pool='PURCHASE'").get()!.title,'RM 1.75');
  const restored=await publishPool(db,'PURCHASE',{revision:5,from:2},'restore');
  assert.equal(restored.prizes[0].label,label);
  assert.equal(restored.prizes[0].stock,6);
  assert.equal(restored.prizes[0].cents,150);
  assert.equal(restored.today,0);
});

test('an outstanding welcome prize and its issued coupon retain their original terms and name',async t=>{
  const {db,sqlite,env}=setup(t);
  // The seeded returning member does not have an unused welcome entitlement.
  sqlite.prepare('UPDATE users SET intro_available=1 WHERE id=?').run(user);
  const pool=await publishPool(db,'WELCOME',{revision:1,prizes:[named]});
  const held=await guestTrialSpin(env,{guestFingerprint:'fixture-anniversary',ip:null});
  assert.equal(held.prize.label,'EVO Original');
  const next=await publishPool(db,'WELCOME',{revision:2,prizes:[{...pool.prizes[0],label:'Next',cents:125,days:1,delay:0,minUnits:1,stackable:false}]});
  assert.equal(next.prizes[0].held,1);
  const result=await claimGuestSpinIfPresent(db,user,held.claimToken);
  assert.equal(result?.prize.id,held.prize.id);
  assert.equal(result?.prize.label,'EVO Original');
  const original=(await listUserCoupons(db,user)).coupons[0];
  assert.equal(original.label,'EVO Original');
  assert.equal(original.discount_cents,150);
  assert.equal(original.startsAt,nextMalaysiaMidnight(original.created_at)+86400);
  assert.equal(original.expires_at-original.startsAt,12*86400);
  assert.equal(original.minUnits,2);
  assert.equal(original.stackable,1);
  await publishPool(db,'WELCOME',{revision:3,prizes:[{...next.prizes[0],label:'Later'}]});
  assert.deepEqual((await listUserCoupons(db,user)).coupons,[original]);
  const current=await readPool(db,'WELCOME');
  assert.deepEqual([current.prizes[0].held,current.prizes[0].used],[0,1]);
  assert.deepEqual(sqlite.prepare('SELECT pool,cents FROM club_allocations').all().map(r=>[r.pool,r.cents]),[['WELCOME',150]]);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM wheel_spins').get()!.n,1);
});

test('purchase result and issued title stay on the version actually won',async t=>{
  const {db,env,sqlite}=setup(t);
  sqlite.exec('UPDATE users SET purchase_tickets=spin_tickets');
  const pool=await publishPool(db,'PURCHASE',{revision:1,prizes:[named]});
  const result=await spinWheelAuthenticated(env,user,'fixture-purchase');
  assert.equal(result.reward.prize.label,'EVO Original');
  assert.equal(result.reward.coupon?.title,'RM 1.50 · EVO Original');
  await publishPool(db,'PURCHASE',{revision:2,prizes:[{...pool.prizes[0],label:'Replacement',cents:300}]});
  const history=await listUserCoupons(db,user);
  assert.equal(history.coupons[0].label,'EVO Original');
  assert.equal(history.coupons[0].discount_cents,150);
  assert.deepEqual(sqlite.prepare('SELECT pool,cents FROM club_allocations').all().map(r=>[r.pool,r.cents]),[['PURCHASE',150]]);
});

test('a draft or unsupported prize must never silently publish as an RM coupon',async t=>{
  const {db}=setup(t);
  const original=await readPool(db,'WELCOME');
  for (const fields of [{kind:'PRODUCT'},{prizeType:'COUPON_PERCENT'},{prize_type:'TICKET_BONUS'},
    {quantity:1},{stockCount:1},{delivery:'later'},{percentBps:200},{discountBps:500},{sku:'BOX'},
    {title:'Misleading'},{label:null},{label:1},{label:'x'.repeat(49)},{label:'x\ny'},{label:'<text>'},
    {label:'RM 50'},{label:'ＲＭ９'},{label:'10%'},{label:'30.00'},{label:'Clu\u202eb'}]) {
    await assert.rejects(publishPool(db,'WELCOME',{revision:1,prizes:[{...named,...fields}]}),{code:'INVALID_POOL'});
  }
  await assert.rejects(publishPool(db,'WELCOME',{revision:1,drafts:[named]}),{code:'INVALID_POOL'});
  assert.deepEqual(await readPool(db,'WELCOME'),original);
});

test('named guest display is optional under quota and does not displace the claim reference',async()=>{
  for (const quota of [false,true]) {
    const saved=new Map();
    const storage={getItem:(k:string)=>saved.get(k)??null, removeItem:(k:string)=>saved.delete(k),
      setItem:(k:string,v:string)=>{if(quota && k==='tgg_guest_claim_prize' && v.includes('Original'))throw Error('quota');saved.set(k,v);}};
    const expiresAt=Math.floor(Date.now()/1000)+600;
    const prize={pool:'WELCOME',id:'original',code:'EVO',discountCents:150,discountBps:0,prizeType:'COUPON_FIXED',label:'EVO Original'};
    const flow=createCustomerFlow({storage,api:async()=>({claimToken:'pending',salesCode:'FIRST',expiresAt,prize})});
    await flow.spin('fixture','FIRST','preview',1);
    assert.equal(flow.state.pending.prize.label,'EVO Original');
    const loaded=createCustomerFlow({storage,api:async()=>({expiresAt,salesCode:'FIRST'})});
    await loaded.restore();
    assert.equal(loaded.state.pending.prize.label,quota?undefined:'EVO Original');
    assert.equal(loaded.state.pending.prize.discountCents,150);
    assert.equal(loaded.state.pending.claimToken,'pending');
    assert.equal(loaded.state.pending.salesCode,'FIRST');
  }
});

test('a newer tab replacing the reference before the optional label write keeps its own receipt',async()=>{
  const ref='tgg_guest_claim_token', receipt='tgg_guest_claim_prize';
  const saved=new Map();
  let writes=0;
  const storage={getItem:(k:string)=>saved.get(k)??null,removeItem:(k:string)=>saved.delete(k),
    setItem:(k:string,v:string)=>{
      saved.set(k,v);
      if (k===receipt && ++writes===1) {
        saved.set(ref,'next-tab');
        saved.set(receipt,JSON.stringify({id:'other',discountCents:200}));
      }
    }};
  const prize={id:'first',code:'EVO',discountCents:150,discountBps:0,prizeType:'COUPON_FIXED',label:'Welcome'};
  const flow=createCustomerFlow({storage,api:async()=>({claimToken:'first-tab',salesCode:'FIRST',
    expiresAt:Math.floor(Date.now()/1000)+300,prize})});
  await flow.spin('fixture','FIRST','preview',1);
  assert.equal(writes,1);
  assert.equal(saved.get(ref),'next-tab');
  assert.equal(JSON.parse(saved.get(receipt)).id,'other');
});

test('H5 and Mini App show the name as text in three languages without changing wheel amounts',async t=>{
  const code=readFileSync(new URL('../../web/public/js/app.js',import.meta.url),'utf8');
  const prizeText=runInNewContext(code.slice(code.indexOf('function prizeText('),code.indexOf('const launchParams'))+
    '\nprizeText', {message,prizeLabel});
  const label='EVO · {0} & Kawan';
  const prize={discountCents:150,prizeType:'COUPON_FIXED',pool:'PURCHASE',label};
  const lines:string[]=[];
  const element=()=>({
    classList:{contains:()=>false,add(){}},replaceChildren(){lines.length=0;},
    append(...els:any[]){for(const el of els)if(el.textContent)lines.push(el.textContent);}
  });
  const doc={documentElement:{lang:'en'},getElementById:element,createElement:element,addEventListener(){}};
  Object.defineProperty(globalThis,'document',{value:doc,configurable:true});
  t.after(()=>{Reflect.deleteProperty(globalThis,'document');});
  for(const lang of ['zh','ms','en']) {
    doc.documentElement.lang=lang;
    const text=(value:unknown)=>translate(value,lang);
    assert.equal(text(prizeText(prize,0,true)),'RM 1.50');
    assert.ok(text(message('Keputusan direkodkan: {0}.',prizeText(prize,0))).includes('RM 1.50 · '+label));
    assert.equal(text(prizeText({...prize,label:undefined},0)),'RM 1.50');
    const view=createVouchers({getToken:()=>'fixture',ui:{text,set(){}},api:async (path:string)=>{
      assert.equal(path,'/api/wheel/coupons');
      return {now:120,coupons:[{id:'a',label,pool:'PURCHASE',discount_cents:150,status:'EXPIRED',created_at:1,expires_at:100}]};
    }});
    await view.load();
    assert.ok(lines.includes(label));
    assert.ok(lines.includes('RM 1.50'));
    view.close();
  }
});
