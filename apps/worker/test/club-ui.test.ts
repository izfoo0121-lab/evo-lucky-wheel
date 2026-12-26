import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const read = (file: string) => readFile(new URL('../../web/public/' + file, import.meta.url), 'utf8');
const app = await read('js/app.js');
const load = async (file: string) => import('data:text/javascript;base64,' + Buffer.from(await read(file)).toString('base64'));
const { memberPool, wheelTarget, prizeLabel } = await load('js/customer-flow.js');
const { translate } = await load('js/customer-i18n.js');

test('winner stays under the pointer until the next pool is previewed without spending a ticket', () => {
  const elements: Record<string, any> = {};
  const $ = (id: string) => elements[id] ??= {};
  for (const [from, to] of [['welcome','purchase'], ['purchase','legacy'], ['legacy','purchase']]) {
    const user = { id:'member', spinTickets:1, purchaseTickets:Number(to==='purchase'), legacyTickets:Number(to==='legacy') };
    const state:any = {
      recoveredUserId:null,previewLocked:false,setTimeout(){},
      $, memberPool, selectedPool:from, winningUserId:user.id, wheelReady:true, busy:false, ready:true,
      flow:{state:{user}}, prizes:['A','B','C'], pools:{welcome:[],[to]:['D','E']}, poolNames:{[to]:to},
      angle:wheelTarget(0,1,3) % (Math.PI*2), drawWheel(){},
      ui:{set(id:string,value:string){ $(id).textContent=value; }},
    };
    $('wheelPanel').classList={toggle(){}};
    const start = app.indexOf('function syncWheel(');
    assert.ok(start>=0);
    runInNewContext(app.slice(start,app.indexOf('function render()',start)),state);
    $('drawResult').textContent='RM 2.00';
    state.syncWheel(user);
    state.syncWheel({...user});
    assert.equal(state.selectedPool,from);
    assert.equal(state.prizes[1],'B');
    assert.ok(Math.abs(state.angle-Math.PI)<1e-8);
    assert.equal($('drawResult').textContent,'RM 2.00');
    assert.equal($('spinBtn').hidden,true);
    assert.equal($('nextWheelBtn').hidden,false);
    state.render=()=>state.syncWheel(user);
    $('nextWheelBtn').onclick();
    assert.equal(state.selectedPool,to);
    assert.equal(state.prizes[0],'D');
    assert.equal($('drawResult').textContent,'');
    assert.equal($('spinBtn').hidden,false);
    assert.equal($('nextWheelBtn').hidden,true);
    assert.equal(user.spinTickets,1);
    state.winningUserId=user.id;
    $('drawResult').textContent='RM 1.00';
    state.syncWheel(null);
    assert.equal(state.winningUserId,null);
    assert.equal($('drawResult').textContent,'');
  }
});

test('live spin pins the winner and the translated preview prevents a second debit', async () => {
  const html=await read('index.html');
  const label=html.match(/id="nextWheelBtn"[^>]*>([^<]+)/)?.[1];
  assert.ok(label);
  assert.equal(new Set(['zh','ms','en'].map(lang=>translate(label,lang))).size,3);
  const {state,$,user,calls}=wheelFixture();
  await state.click();
  assert.ok(Math.abs(state.angle-Math.PI/2)<1e-8);
  assert.equal($('drawResult').textContent,'RM 2.00');
  assert.equal(state.selectedPool,'purchase');
  assert.equal($('nextWheelBtn').hidden,false);
  await state.click();
  $('nextWheelBtn').onclick();
  assert.equal(state.selectedPool,'legacy');
  assert.equal(calls(),1);
  assert.equal(user.spinTickets,1);
});

test('wheel contrast and pending claim layout do not require CSS relational selectors', async () => {
  const css=await read('css/customer.css');
  assert.match(app,/document\.body\.classList\.toggle\('wheel-screen', screen === 'wheel'\)/);
  assert.match(css,/body\.wheel-screen\s*\{background-color:#65050b/);
  assert.doesNotMatch(css,/(?:body|\.play|\.wheel-stage):has\(/);
  assert.match(css,/\.play\.pending-claim #spinBtn/);
  assert.match(css,/\.play\.empty-wheel \.wheel-stage/);
});

function wheelFixture() {
  const spin=app.slice(app.indexOf("$('spinBtn').addEventListener"),app.indexOf("$('sendOtpBtn').addEventListener"));
  const elements:Record<string,any> = {};
  const $=(id:string)=>elements[id] ??= {};
  const user={id:'member',spinTickets:2,purchaseTickets:1,legacyTickets:1};
  const winner={id:'p2',discountCents:200};
  let calls=0;
  let release:()=>void=()=>assert.fail('missing tap guard');
  let delay=0;
  $('wheelPanel').classList={toggle(name:string,on:boolean){if(name==='recovered-result') $('wheelPanel').recovered=on;}};
  const state:any={
    recoveredUserId:null,previewLocked:false,
    setTimeout(fn:()=>void,ms:number){release=fn;delay=ms;},
    $, memberPool, wheelTarget, prizeText:prizeLabel, fingerprint:'device',
    selectedPool:'purchase', winningUserId:null, wheelReady:true, ready:true, busy:false,
    angle:0, prizes:[{id:'p1'},winner], pools:{purchase:[{id:'p1'},winner],legacy:[{id:'l1'}]},
    poolNames:{legacy:'legacy'}, drawWheel(){}, showStatus(){}, salesBanner(){},
    salesVisit:{getCode:()=>''}, message:(_:string,label:string)=>label,
    ui:{set(id:string,value:string){$(id).textContent=value;}},
    matchMedia:()=>({matches:false}),performance:{now:()=>0},requestAnimationFrame:(fn:Function)=>fn(2200),
    document:{addEventListener(){},removeEventListener(){}},window:{addEventListener(){},removeEventListener(){}},
    clearTimeout(){},
    render:()=>state.syncWheel(state.flow.state.user),errorText:()=> 'offline',
    apiRequest:async()=>({legacyPrizes:[{id:'l1',discountCents:100}]}),
    flow:{state:{user},hasUnresolvedSpin:()=>false,spin:async()=>{
      calls++;
      user.spinTickets--;
      if (user.purchaseTickets) { user.purchaseTickets--; return winner; }
      user.legacyTickets--;
      return {id:'l1',discountCents:100};
    }},
  };
  $('spinBtn').addEventListener=(_:string,fn:Function)=>{state.click=fn;};
  const sync=app.slice(app.indexOf('function syncWheel('),app.indexOf('function render()'));
  const animation=app.slice(app.indexOf('async function animate('),app.indexOf('async function init('));
  runInNewContext(sync+'\n'+animation+'\n'+spin,state);
  return {state,$,user,calls:()=>calls,delay:()=>delay,release:()=>release()};
}

test('fast second tap after preview cannot spend another ticket, deliberate spin still works', async () => {
  const {state,$,calls,delay,release}=wheelFixture();
  await state.click();
  $('nextWheelBtn').onclick();
  state.render();
  await state.click();
  assert.equal(calls(),1);
  assert.ok(delay()>=500 && delay()<=700);
  release();
  await state.click();
  assert.equal(calls(),2);
  assert.equal($('drawResult').textContent,'RM 1.00');
  assert.equal(state.flow.state.user.spinTickets,0);
});

test('replay separates the receipt from fresh slices until preview, including language changes', async () => {
  const {state,$,calls,release}=wheelFixture();
  state.flow.hasUnresolvedSpin=()=>true;
  await state.click();
  assert.equal($('drawResult').textContent,'RM 2.00');
  assert.equal($('wheelPanel').recovered,true);
  assert.equal(state.prizes[0].id,'l1');
  assert.equal($('spinBtn').hidden,true);
  assert.equal($('nextWheelBtn').hidden,false);
  state.render();
  $('nextWheelBtn').onclick();
  assert.equal($('wheelPanel').recovered,false);
  assert.equal($('drawResult').textContent,'');
  await state.click();
  assert.equal(calls(),1);
  release();
  const css=await read('css/customer.css');
  assert.match(css,/\.recovered-result \.wheel-stage[^{}]*\{display:none/);
  const key='Keputusan putaran terakhir: {0}.';
  const labels=['ms','en','zh'].map(lang=>translate({pattern:key,args:['RM 2.00']},lang));
  assert.equal(new Set(labels).size,3);
  assert.ok(labels.every(label=>label.includes('RM 2.00')));
});

test('failed preview reload cannot reveal stale slices or leak the receipt to another member', async () => {
  const {state,$}=wheelFixture();
  state.flow.hasUnresolvedSpin=()=>true;
  state.apiRequest=async()=>{throw Error('offline');};
  await state.click();
  assert.equal(state.prizes.length,0);
  assert.equal($('wheelPanel').recovered,true);
  assert.equal($('nextWheelBtn').hidden,true);
  assert.equal($('drawResult').textContent,'RM 2.00');
  state.syncWheel(null);
  assert.equal($('wheelPanel').recovered,false);
  assert.equal($('drawResult').textContent,'');
});

test('last ticket recovery stays visible while fetching fresh slices and until a new ticket arrives', async () => {
  const {state,$,user,calls}=wheelFixture();
  user.legacyTickets=0;
  user.spinTickets=1;
  state.flow.hasUnresolvedSpin=()=>true;
  let finish!:(value:unknown)=>void;
  const loading=new Promise(resolve=>{finish=resolve;});
  state.apiRequest=()=>loading;
  const recovery=state.click();
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal($('wheelPanel').recovered,true);
  assert.equal($('drawResult').textContent,'RM 2.00');
  finish({purchasePrizes:[{id:'new',discountCents:500}]});
  await recovery;
  assert.equal($('nextWheelBtn').hidden,true);
  assert.equal(state.prizes[0].id,'new');
  state.flow.hasUnresolvedSpin=()=>false;
  user.spinTickets=user.purchaseTickets=1;
  state.render();
  assert.equal($('nextWheelBtn').hidden,false);
  assert.equal($('drawResult').textContent,'RM 2.00');
  $('nextWheelBtn').onclick();
  assert.equal($('drawResult').textContent,'');
  assert.equal(calls(),1);
});

function guestDial(prizes:any[]) {
  const panel={receipt:false,classList:{toggle(name:string,on:boolean){
    if (name==='guest-receipt') panel.receipt=on;
  }}};
  const context:any={prizes,angle:0,$:()=>panel,drawWheel(){},wheelTarget,prizeLabel};
  const start=app.indexOf('function guestPrizeIndex(');
  assert.ok(start>=0);
  runInNewContext(app.slice(start,app.indexOf('function render()',start)),context);
  return {panel,context};
}

const trial={id:'original',code:'RM3',prizeType:'COUPON',discountCents:300,discountBps:0};
for (const mini of [false,true]) {
  test('guest reload restores the original slice after reordering without a second spin: '+(mini?'Mini App':'H5'),async()=>{
    const {createCustomerFlow,miniAppTrialStorage}=await load('js/customer-flow.js');
    const values=new Map();
    const store={getItem:(k:string)=>values.get(k),setItem:(k:string,v:string)=>values.set(k,v),removeItem:(k:string)=>values.delete(k)};
    const calls:string[]=[];
    const options={storage:mini?miniAppTrialStorage(store):store,api:async(path:string)=>{
      calls.push(path);
      const expiresAt=Math.floor(Date.now()/1000)+900;
      return path.endsWith('guest-spin')?{claimToken:'guest',expiresAt,prize:trial}:{expiresAt,salesCode:'EVO01'};
    }};
    await createCustomerFlow(options).spin('device','EVO01','preview',1);
    const restored=createCustomerFlow(options);
    await restored.restore();
    const {panel,context}=guestDial([{...trial,id:'other'}, {...trial,preview:'new'}, {...trial,id:'last'}]);
    assert.equal(context.syncGuestDial(restored.state.pending),1);
    assert.ok(Math.abs(context.angle-Math.PI)<1e-8);
    assert.equal(panel.receipt,false);
    assert.equal(restored.state.pending.salesCode,'EVO01');
    assert.deepEqual(calls,['/api/wheel/v2/guest-spin','/api/wheel/v2/guest-status']);
  });
}

test('changed or unavailable guest prizes show the saved amount without a different pointer',async()=>{
  for(const list of [[],[{...trial,id:'replacement'}],[{...trial,discountCents:500}],
    [{...trial,prizeType:'NONE'}],[{...trial,code:'other'}],[{...trial,discountBps:500}]]) {
    const {panel,context}=guestDial(list);
    assert.equal(context.syncGuestDial({prize:trial}),-1);
    assert.equal(panel.receipt,true);
    assert.equal(prizeLabel(trial),'RM 3.00');
    assert.equal(context.prizes.length,list.length);
    context.syncGuestDial(null);
    assert.equal(panel.receipt,false);
  }
  assert.match(await read('css/customer.css'),/\.guest-receipt \.wheel-stage[^{]*\{display:none/);
});

test('claimed or uncertain guest records never imply an unverified slice',()=>{
  const {panel,context}=guestDial([trial]);
  for(const pending of [{claimed:true,prize:null},{uncertain:true,prize:trial},{prize:null}]) {
    assert.equal(context.syncGuestDial(pending),-1);
    assert.equal(panel.receipt,true);
  }
});
