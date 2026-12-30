import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import * as customer from '../../web/public/js/customer-flow.js';
import * as sales from '../../web/public/js/sales-attribution.js';
const { createCustomerFlow, miniAppTrialStorage } = customer;

// Independent H5 tabs share storage. All responses here are synthetic in-memory values.
function sharedStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key),
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
}

const user = { id:'A', phoneE164:'test-phone', spinTickets:0, introAvailable:false,
  purchaseTickets:0, legacyTickets:0, pendingGuestReward:false };
const challenge = { phone:user.phoneE164, challengeId:'test' };
const login = () => Promise.resolve({ token:'A', user });

test('a duplicate v1 copy must not detach a v2 login or delete an unrelated reference',async()=>{
  for(const old of ['current','other']){
    const raw=sharedStorage();
    const storage=customer.trialStorageV2(raw);
    const future=String(Math.floor(Date.now()/1000)+300);
    storage.setItem('tgg_guest_claim_token','current');
    storage.setItem('tgg_guest_expiry',future);
    const flow=createCustomerFlow({storage,api:login});
    raw.setItem('tgg_guest_claim_token',old);
    raw.setItem('tgg_guest_expiry',future);
    await flow.verify(challenge,'mock');
    assert.equal(flow.sessionCurrent(),true);
    assert.equal(flow.state.user?.id,'A');
    flow.signOut();
    assert.equal(flow.sessionCurrent(),true);
    assert.equal(raw.getItem('tgg_guest_claim_token'),old==='current'?undefined:old);
  }
});

for (const blocked of ['none','expiry','token']) test('v2 replacement never pairs an earlier expiry or token with new details: '+blocked,async()=>{
  const raw=sharedStorage();
  const legacy=blocked==='none';
  const token='tgg_guest_claim_token';
  const expiry='tgg_guest_expiry';
  const seed=legacy?raw:customer.trialStorageV2(raw);
  seed.setItem(token,'before');
  seed.setItem(expiry,legacy?'':'d');
  const write=raw.setItem;
  const expiresAt=Math.floor(Date.now()/1000)+1000;
  raw.setItem=(k,v)=>{
    if((blocked==='token'&&v==='after')||(blocked==='expiry'&&v===String(expiresAt))) return;
    write(k,v);
  };
  const api=async (path,options)=>{
    if(path.endsWith('guest-status'))return {elapsed:true,expiresAt:null,salesCode:null};
    assert.equal(options.body.previousClaimToken,'before');
    return {claimToken:'after',expiresAt,salesCode:'NEW',prize:{id:'new'}};
  };
  const flow=createCustomerFlow({storage:customer.trialStorageV2(raw),api});
  await flow.restore();
  await flow.spin('mock-browser','NEW','preview',1);
  assert.equal(flow.state.pending?.claimToken,'after');
  if(legacy) for(const k of [token,expiry,'tgg_guest_claim_prize','tgg_guest_sales'])raw.removeItem(k);
  const next=customer.trialStorageV2(raw);
  if(blocked==='token'){
    assert.equal(next.getItem(token),'before');
    assert.notEqual(next.getItem('tgg_guest_sales'),'NEW');
    assert.ok(!next.getItem('tgg_guest_claim_prize'));
    assert.notEqual(next.getItem(expiry),String(expiresAt));
  }else{
    assert.equal(next.getItem(token),'after');
    const fresh=createCustomerFlow({storage:next,api:login});
    assert.equal(fresh.state.pending?.claimToken,'after');
    assert.equal(fresh.state.pending?.salesCode,'NEW');
  }
});

test('an incomplete successful guest recovery cannot pretend to return a claim',async()=>{
  for (const invalid of [{prize:{id:'one'}},{claimToken:'new',prize:{id:'one'}},{expiresAt:123,claimToken:'new'}]){
    const flow=createCustomerFlow({storage:customer.trialStorageV2(sharedStorage()),api:async()=>invalid});
    await assert.rejects(flow.spin('mock-browser','FIRST','preview',1));
    assert.equal(flow.state.pending,null);
  }
});

test('a guest needs a compatible preview revision even on a first visit', async () => {
  for (const revision of [undefined, null, 0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER+1]) {
    const calls:string[]=[];
    const flow=createCustomerFlow({storage:sharedStorage(),api:async path=>{calls.push(path); return {};}});
    await assert.rejects(flow.spin('mock-browser','FIRST','preview',revision), {code:'GUEST_CLIENT_UPDATE_REQUIRED'});
    assert.deepEqual(calls,[]);
  }
});

test('a missing v2 handler cannot expire or advertise an unconfirmed legacy trial', async () => {
  for (const marker of [undefined, '', '?', String(Math.floor(Date.now()/1000)+300)]) {
    const storage=sharedStorage();
    storage.setItem('tgg_guest_claim_token','legacy');
    storage.setItem('tgg_guest_sales','FIRST');
    storage.setItem('tgg_guest_claim_prize',JSON.stringify({id:'old'}));
    if(marker!==undefined)storage.setItem('tgg_guest_expiry',marker);
    const flow=createCustomerFlow({storage,api:async(path,options)=>{
      if(path==='/api/wheel/v2/guest-status') throw Object.assign(Error(), {status:404});
      assert.equal(path,'/api/auth/otp/verify');
      assert.equal(options.body.guestClaimToken,'legacy');
      return login();
    }});
    await assert.rejects(flow.restore(),{code:'GUEST_CLIENT_UPDATE_REQUIRED'});
    assert.equal(flow.state.pending.uncertain,true);
    assert.equal(flow.salesCode({getCode:()=>'SECOND'}),'FIRST');
    assert.equal(flow.expireTrial(),false);
    assert.equal(storage.getItem('tgg_guest_claim_token'),'legacy');
    assert.equal(storage.getItem('tgg_guest_sales'),'FIRST');
    await assert.rejects(flow.spin('mock-browser','SECOND','preview',7),/Sahkan nombor/);
    await flow.verify(challenge,'test');
    assert.equal(flow.state.token,'A');
  }
});

test('an old tab clearing shared data while a v2 request is pending cannot reactivate the stale tab',async()=>{
  for(const late of ['status 404','spin 404','pause','reply']){
    const storage=sharedStorage();
    storage.setItem('tgg_guest_claim_token','original');
    storage.setItem('tgg_guest_expiry','');
    const requested=Promise.withResolvers<void>(), result=Promise.withResolvers<object>();
    const calls:string[]=[];
    const flow=createCustomerFlow({storage,api:async path=>{
      calls.push(path);
      if(path==='/api/wheel/v2/guest-status' && late!=='status 404')return {elapsed:true,expiresAt:null,salesCode:null};
      requested.resolve();
      return result.promise;
    }});
    const attempt=(async()=>{
      await flow.restore();
      return flow.spin('mock-browser','SECOND','preview',7);
    })();
    await requested.promise;
    // Reproduce the storage effect of legacy expiry cleanup, not a real browser action.
    storage.removeItem('tgg_guest_claim_token');
    storage.removeItem('tgg_guest_expiry');
    if(late==='reply')result.resolve({claimToken:'late',expiresAt:100,prize:{id:'late'},salesCode:null});
    else result.reject(Object.assign(Error(),late==='pause'?{status:503,code:'GUEST_TRIAL_PAUSED'}:{status:404}));
    assert.equal(await attempt,null);
    assert.equal(flow.sessionCurrent(),false);
    assert.equal(flow.state.guestAllowed,false);
    assert.equal(storage.getItem('tgg_guest_claim_token'),undefined);
    assert.equal(calls.length,late==='status 404'?1:3);
    assert.ok(calls.every(path=>path.startsWith('/api/wheel/v2/')));
  }
});

for (const failure of [
  {status:404,code:'HTTP_ERROR'},
  {status:503,code:'GUEST_TRIAL_PAUSED'},
  {status:409,code:'GUEST_CLIENT_UPDATE_REQUIRED'},
]) test('a worker change after rechecking an elapsed trial preserves its reference without fallback '+failure.status,async()=>{
  const storage=sharedStorage();
  storage.setItem('tgg_guest_claim_token','old');
  storage.setItem('tgg_guest_expiry','');
  storage.setItem('tgg_guest_sales','FIRST');
  const calls:string[]=[];
  const flow=createCustomerFlow({storage,api:async(path,opts)=>{
    calls.push(path);
    if(path==='/api/wheel/v2/guest-status') {
      assert.equal(opts.body.claimToken,'old');
      return {elapsed:true,expiresAt:null,salesCode:null};
    }
    assert.equal(path,'/api/wheel/v2/guest-spin');
    assert.equal(opts.body.guestRevision,7);
    assert.equal(opts.body.previousClaimToken,'old');
    throw Object.assign(Error(),failure);
  }});
  await flow.restore();
  await assert.rejects(flow.spin('mock-browser','SECOND','preview',7),{
    code:failure.status===404?'GUEST_CLIENT_UPDATE_REQUIRED':failure.code,
  });
  assert.deepEqual(calls,['/api/wheel/v2/guest-status','/api/wheel/v2/guest-status','/api/wheel/v2/guest-spin']);
  assert.equal(storage.getItem('tgg_guest_claim_token'),'old');
  assert.equal(flow.state.elapsed?.claimToken,'old');
  const reopened=createCustomerFlow({storage,api:async(path,opts)=>{
    if(path==='/api/wheel/v2/guest-status') return {reserved:true,expiresAt:1,salesCode:null};
    assert.equal(path,'/api/auth/otp/verify');
    assert.equal(opts.body.guestClaimToken,'old');
    return login();
  }});
  await reopened.restore();
  assert.equal(reopened.state.pending.reserved,true);
  assert.equal(reopened.salesCode({getCode:()=>'SECOND'}),'');
  await reopened.verify(challenge,'test');
  assert.equal(reopened.state.token,'A');
});

test('a stale H5 tab cannot keep using A or log B out on focus', async () => {
  const storage = sharedStorage();
  storage.setItem('tgg_user_token', 'A');
  storage.setItem('club_spin:A', 'uncertain');
  let reads = 0;
  const old = createCustomerFlow({ storage, api:async () => { ++reads; return {user}; } });
  const other = createCustomerFlow({ storage, api:async () => ({token:'B',user:{...user,id:'B'}}) });
  await old.restore();
  other.signOut();
  await other.verify(challenge, 'test');
  await old.restore();
  assert.equal(reads, 1);
  assert.equal(old.state.user, null);
  assert.equal(old.state.complete, false);
  assert.equal(old.state.guestAllowed, false);
  old.signOut();
  assert.equal(storage.getItem('tgg_user_token'), 'B');
  assert.equal(storage.getItem('club_spin:A'), 'uncertain');
});

test('explicit sign-out cannot clear another tab’s newer credential', () => {
  const storage = sharedStorage();
  storage.setItem('tgg_user_token','A');
  const old = createCustomerFlow({storage, api:login});
  storage.setItem('tgg_user_token', 'B');
  old.signOut();
  assert.equal(storage.getItem('tgg_user_token'), 'B');
  assert.equal(old.state.token, '');
});

for (const status of [200, 401, 404]) {
  test('late H5 profile response ' + status + ' leaves a new login or pending claim untouched', async () => {
    for (const next of ['member', 'trial']) {
      const storage = sharedStorage();
      storage.setItem('tgg_user_token','A');
      const reply = Promise.withResolvers<object>();
      const tab = createCustomerFlow({storage, api:() => reply.promise});
      const restoring = tab.restore();
      if (next === 'member') storage.setItem('tgg_user_token','B');
      else {
        storage.removeItem('tgg_user_token');
        storage.setItem('tgg_guest_claim_token','new-claim');
        storage.setItem('tgg_guest_sales','OTHER');
      }
      if (status === 200) reply.resolve({user});
      else reply.reject(Object.assign(new Error('expired'), {status}));
      await restoring;
      assert.equal(tab.state.user, null);
      assert.equal(tab.state.token, '');
      if (next === 'member') assert.equal(storage.getItem('tgg_user_token'), 'B');
      else {
        assert.equal(storage.getItem('tgg_guest_claim_token'), 'new-claim');
        assert.equal(storage.getItem('tgg_guest_sales'), 'OTHER');
      }
    }
  });
}

test('a stale guest deadline cannot erase a newer trial and its salesman', () => {
  const storage = sharedStorage();
  storage.setItem('tgg_guest_claim_token', 'first');
  const tab = createCustomerFlow({storage, api:login});
  storage.setItem('tgg_guest_claim_token', 'second');
  storage.setItem('tgg_guest_sales', 'SECOND');
  tab.state.pending.expiresAt = 1;
  tab.expireTrial();
  assert.equal(tab.state.pending, null);
  assert.equal(storage.getItem('tgg_guest_claim_token'), 'second');
  assert.equal(storage.getItem('tgg_guest_sales'), 'SECOND');
});

function pendingTrial() {
  const storage = sharedStorage();
  storage.setItem('tgg_guest_claim_token', 'trial');
  storage.setItem('tgg_guest_sales', 'FIRST');
  storage.setItem('tgg_guest_expiry', '2');
  return storage;
}

test('an old H5 timer cannot erase the same trial during a late successful OTP verification', async t => {
  t.mock.timers.enable({ apis:['Date'], now:1000 });
  const storage = pendingTrial();
  const old = createCustomerFlow({storage, api:login});
  const reply = Promise.withResolvers<object>();
  const other = createCustomerFlow({storage, api:() => reply.promise});
  const verifying = other.verify(challenge, 'test');
  assert.equal(storage.getItem('tgg_guest_expiry'), '');
  t.mock.timers.tick(1000);
  const expired = old.expireTrial();
  reply.resolve({token:'A', user});
  const result = await verifying;
  assert.equal(result?.token, 'A');
  assert.equal(storage.getItem('tgg_user_token'), 'A');
  assert.equal(storage.getItem('tgg_guest_claim_token'), undefined);
  assert.equal(expired, false);
  assert.ok(!old.state.pending?.expiresAt);
  assert.equal(old.sessionCurrent(), false);
});

test('a stale guest status and timer cannot re-arm or discard a claim after an uncertain OTP', async t => {
  t.mock.timers.enable({ apis:['Date'], now:1000 });
  const storage = pendingTrial();
  const status = Promise.withResolvers<object>();
  const old = createCustomerFlow({storage, api:() => status.promise});
  const restoring = old.restore();
  const other = createCustomerFlow({storage, api:async () => { throw new Error('offline'); }});
  await assert.rejects(other.verify(challenge, 'test'), /offline/);
  status.resolve({expiresAt:2, salesCode:'FIRST'});
  await restoring;
  assert.equal(storage.getItem('tgg_guest_expiry'), '');
  t.mock.timers.tick(1000);
  assert.equal(old.expireTrial(), false);
  assert.ok(!old.state.pending?.expiresAt);
  assert.equal(other.state.pending?.uncertain, true);
  assert.equal(storage.getItem('tgg_guest_claim_token'), 'trial');
  assert.equal(storage.getItem('tgg_guest_sales'), 'FIRST');
  const recovered = createCustomerFlow({storage, api:async () => ({claimed:true})});
  await recovered.restore();
  assert.equal(recovered.state.pending?.claimed, true);
});

for (const lost of [false,true]) test('a tab opened DURING OTP cannot re-arm the shared timer, lost reply=' + lost, async t => {
  t.mock.timers.enable({apis:['Date'],now:1000});
  const storage=pendingTrial();
  const reply=Promise.withResolvers<object>();
  const first=createCustomerFlow({storage,api:()=>reply.promise});
  const verifying=first.verify(challenge,'test');
  const fresh=createCustomerFlow({storage,api:async()=>({expiresAt:2,salesCode:'FIRST'})});
  await fresh.restore();
  t.mock.timers.tick(1000);
  const expired=fresh.expireTrial();
  if(lost){
    reply.reject(new Error('offline'));
    await assert.rejects(verifying,/offline/);
    assert.equal(first.state.pending?.uncertain,true);
    assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
    assert.equal(storage.getItem('tgg_guest_sales'),'FIRST');
    const recovered=createCustomerFlow({storage,api:async()=>({claimed:true})});
    await recovered.restore();
    assert.equal(recovered.state.pending?.claimed,true);
  }else{
    reply.resolve({token:'A',user});
    assert.equal((await verifying)?.token,'A');
    assert.equal(storage.getItem('tgg_user_token'),'A');
    assert.equal(fresh.sessionCurrent(),false);
  }
  assert.equal(expired,false);
});

for (const lost of [false,true]) test('a rejected OTP cannot resume another tab’s verification timer, lost reply='+lost, async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const storage=pendingTrial();
  const first=Promise.withResolvers<object>();
  const second=Promise.withResolvers<object>();
  const a=createCustomerFlow({storage,api:()=>first.promise});
  const verifyingA=a.verify(challenge,'first');
  const b=createCustomerFlow({storage,api:async path=>path.endsWith('/guest-status')?{expiresAt:2}:second.promise});
  await b.restore();
  const verifyingB=b.verify({...challenge,challengeId:'other'},'second');
  first.reject(Object.assign(new Error('invalid'),{status:401,code:'OTP_INVALID'}));
  await assert.rejects(verifyingA,/invalid/);
  const stillCurrent=b.sessionCurrent();
  const c=createCustomerFlow({storage,api:async()=>({expiresAt:2})});
  await c.restore();
  t.mock.timers.tick(1000);
  const expired=[a.expireTrial(),c.expireTrial()];
  if(lost){
    second.reject(new Error('offline'));
    await assert.rejects(verifyingB,/offline/);
    assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
    assert.equal(storage.getItem('tgg_guest_sales'),'FIRST');
    const recovery=createCustomerFlow({storage,api:async()=>({claimed:true})});
    await recovery.restore();
    assert.equal(recovery.state.pending?.claimed,true);
  }else{
    second.resolve({token:'B',user});
    assert.equal((await verifyingB)?.token,'B');
    assert.equal(storage.getItem('tgg_user_token'),'B');
  }
  assert.equal(stillCurrent,true);
  assert.deepEqual(expired,[false,false]);
});

for(const lost of [false,true]) test('failed deadline restoration cannot leave a private timer active, lost reply='+lost,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const storage=pendingTrial();
  const original=storage.setItem;
  storage.setItem=(key,value)=>{
    if(key==='tgg_guest_expiry' && value==='2'){
      if(!lost)throw Error('quota');
      return;
    }
    original(key,value);
  };
  const a=createCustomerFlow({storage,api:async()=>{
    throw Object.assign(new Error('invalid'),{status:401,code:'OTP_INVALID'});
  }});
  await assert.rejects(a.verify(challenge,'first'),/invalid/);
  storage.setItem=original;
  assert.equal(storage.getItem('tgg_guest_expiry'),'');
  const reply=Promise.withResolvers<object>();
  const b=createCustomerFlow({storage,api:async path=>path.endsWith('/guest-status')?{expiresAt:2}:reply.promise});
  await b.restore();
  const verifying=b.verify({...challenge,challengeId:'other'},'second');
  t.mock.timers.tick(1000);
  const expired=a.expireTrial();
  if(lost){
    reply.reject(new Error('offline'));
    await assert.rejects(verifying,/offline/);
    assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
    assert.equal(storage.getItem('tgg_guest_sales'),'FIRST');
  }else{
    reply.resolve({token:'B',user});
    assert.equal((await verifying)?.token,'B');
  }
  assert.equal(expired,false);
});

test('the earlier valid OTP can still finish when a second attempt is rejected',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const storage=pendingTrial();
  const first=Promise.withResolvers<object>();
  const a=createCustomerFlow({storage,api:()=>first.promise});
  const verifying=a.verify(challenge,'first');
  const b=createCustomerFlow({storage,api:async()=>{
    throw Object.assign(new Error('invalid'),{status:401,code:'OTP_INVALID'});
  }});
  await assert.rejects(b.verify({...challenge,challengeId:'other'},'other'),/invalid/);
  t.mock.timers.tick(1000);
  assert.equal(b.expireTrial(),false);
  first.resolve({token:'A',user});
  assert.equal((await verifying)?.token,'A');
});

for(const silent of [false,true]) test('cannot submit a shared claim if suspension cannot persist, silent='+silent,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const storage=pendingTrial();
  let calls=0;
  storage.setItem=()=>{
    if(!silent)throw new Error('quota');
  };
  const a=createCustomerFlow({storage,api:async()=>{calls++;return {token:'A',user};}});
  await assert.rejects(a.verify(challenge,'test'),/storan/);
  assert.equal(calls,0);
  assert.equal(a.state.pending?.expiresAt,2);
  assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
  assert.equal(storage.getItem('tgg_guest_sales'),'FIRST');
  t.mock.timers.tick(1000);
  assert.equal(a.expireTrial(),true);
});

test('a full store can suspend a deadline without creating another key', async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const storage=pendingTrial();
  const original=storage.setItem;
  let full=true;
  storage.setItem=(k,v)=>{
    if(full && storage.getItem(k)===undefined)throw Error('quota');
    original(k,v);
  };
  const reply=Promise.withResolvers<object>();
  const tab=createCustomerFlow({storage,api:()=>reply.promise});
  const verifying=tab.verify(challenge,'test');
  const fresh=createCustomerFlow({storage,api:async()=>({expiresAt:2})});
  await fresh.restore();
  t.mock.timers.tick(1000);
  const expired=fresh.expireTrial();
  full=false;
  reply.resolve({token:'A',user});
  assert.equal((await verifying)?.token,'A');
  assert.equal(expired,false);
});

test('a claimed status in another tab does not detach the original verification',async()=>{
  const storage=pendingTrial();
  storage.setItem('tgg_guest_expiry',String(Math.floor(Date.now()/1000)+600));
  const reply=Promise.withResolvers<object>();
  const first=createCustomerFlow({storage,api:()=>reply.promise});
  const verifying=first.verify(challenge,'test');
  const fresh=createCustomerFlow({storage,api:async()=>({claimed:true})});
  await fresh.restore();
  assert.equal(fresh.state.pending?.claimed,true);
  reply.resolve({token:'A',user});
  assert.equal((await verifying)?.token,'A');
});

test('legacy missing deadlines still restore, but an uncertain result waits for definitive server expiry',async t=>{
  t.mock.timers.enable({apis:['Date'], now:1000});
  const storage=pendingTrial();
  storage.removeItem('tgg_guest_expiry');
  const legacy=createCustomerFlow({storage,api:async()=>({expiresAt:2})});
  await legacy.restore();
  assert.equal(legacy.state.pending.expiresAt,2);
  const tab=createCustomerFlow({storage,api:async()=>{throw new Error('offline');}});
  await assert.rejects(tab.verify(challenge,'test'),/offline/);
  const reload=createCustomerFlow({storage,api:async()=>({expiresAt:2})});
  await reload.restore();
  assert.equal(reload.state.pending?.uncertain,true);
  const final=createCustomerFlow({storage,api:async()=>({expiresAt:null})});
  await final.restore();
  assert.equal(final.state.trialExpired,true);
  assert.equal(storage.getItem('tgg_guest_claim_token'),undefined);
});

test('a reserved claim outlives its deadline, hides old prize and sales, and keeps the original reference', async () => {
  const storage = pendingTrial();
  storage.setItem('tgg_guest_expiry', '');
  storage.setItem('tgg_guest_claim_prize', JSON.stringify({id:'old'}));
  const flow = createCustomerFlow({storage, api:async (path, opts) => {
    if (path.endsWith('guest-status')) return {reserved:true, expiresAt:2, salesCode:null};
    assert.equal(opts.body.guestClaimToken, 'trial');
    return login();
  }});
  await flow.restore();
  assert.equal(flow.state.pending?.reserved, true);
  assert.equal(flow.state.pending?.prize, null);
  assert.equal(flow.salesCode({getCode:()=>'OTHER'}), '');
  assert.equal(storage.getItem('tgg_guest_claim_prize'), undefined);
  assert.equal(storage.getItem('tgg_guest_claim_token'), 'trial');
  assert.equal(flow.expireTrial(), false);
  assert.equal((await flow.verify(challenge, 'test'))?.token, 'A');
  assert.equal(storage.getItem('tgg_guest_claim_token'), undefined);
});

for (const confirmed of [{claimed:true},{reserved:true,expiresAt:2,salesCode:null}]) {
  test('another tab confirms ownership before a lost OTP reply ' + JSON.stringify(confirmed),async t=>{
    t.mock.timers.enable({apis:['Date'], now:1000});
    const storage = pendingTrial();
    storage.setItem('tgg_guest_claim_prize',JSON.stringify({id:'hidden'}));
    const reply = Promise.withResolvers<object>();
    const old = createCustomerFlow({storage,api:()=>reply.promise});
    const verifying = old.verify(challenge,'test');
    const fresh = createCustomerFlow({storage,api:async()=>confirmed});
    await fresh.restore();
    reply.reject(new Error('offline'));
    await assert.rejects(verifying,/offline/);
    assert.equal(old.salesCode({getCode:()=>'OTHER'}),'');
    assert.equal(old.state.pending?.prize,null);
    assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
    assert.equal(old.expireTrial(),false);
  });
}

for (const lost of [false,true]) test('deadline elapses before OTP commits in another tab, lost reply=' + lost,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const storage=pendingTrial();
  const reply=Promise.withResolvers<object>();
  const original=createCustomerFlow({storage,api:()=>reply.promise});
  const verifying=original.verify(challenge,'test');
  t.mock.timers.tick(1000);
  const other=createCustomerFlow({storage,api:async()=>({elapsed:true,expiresAt:null,salesCode:null})});
  await other.restore();
  assert.equal(other.state.trialExpired,true);
  assert.equal(other.state.pending,null);
  assert.equal(storage.getItem('tgg_guest_sales'),undefined);
  assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
  if (lost) {
    reply.reject(new Error('offline'));
    await assert.rejects(verifying,/offline/);
    const recovery = createCustomerFlow({storage,api:async()=>({reserved:true,expiresAt:2,salesCode:null})});
    await recovery.restore();
    assert.equal(recovery.state.pending?.reserved,true);
  } else {
    reply.resolve({token:'A',user});
    assert.equal((await verifying)?.token,'A');
    assert.equal(storage.getItem('tgg_user_token'),'A');
    assert.equal(storage.getItem('tgg_guest_claim_token'),undefined);
  }
});

test('a verification joining an intervening suspension cannot revive the old timer',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const storage=pendingTrial();
  const reply=Promise.withResolvers<object>();
  const owner=createCustomerFlow({storage,api:async()=>{throw Object.assign(new Error('wrong'),{status:401,code:'OTP_INVALID'});}});
  const second=createCustomerFlow({storage,api:()=>reply.promise});
  // Interleave after the second tab has checked its session and local deadline.
  let verifying:Promise<unknown> | undefined;
  const get=storage.getItem;
  let reads=0;
  storage.getItem=key=>{
    if(key==='tgg_guest_expiry' && ++reads===3) verifying=owner.verify(challenge,'first');
    return get(key);
  };
  const late = second.verify(challenge,'second');
  assert.ok(verifying);
  await assert.rejects(verifying,/wrong/);
  t.mock.timers.tick(1000);
  assert.equal(owner.expireTrial(),false);
  reply.resolve({token:'A',user});
  await late;
  assert.equal(storage.getItem('tgg_user_token'),'A');
});

test('a local timer cannot preempt an outstanding server status read',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const storage=pendingTrial();
  const reply=Promise.withResolvers<object>();
  const flow=createCustomerFlow({storage,api:()=>reply.promise});
  const reading=flow.restore();
  t.mock.timers.tick(1000);
  assert.equal(flow.expireTrial(),false);
  reply.resolve({reserved:true,expiresAt:2,salesCode:null});
  await reading;
  assert.equal(flow.state.pending?.reserved,true);
});

test('a failed suspension write on unknown status cannot leave a shared timer armed',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const storage=pendingTrial();
  const old=createCustomerFlow({storage,api:login});
  storage.setItem=()=>{throw Error('full');};
  const flow=createCustomerFlow({storage,api:async()=>({uncertain:true})});
  await flow.restore();
  t.mock.timers.tick(1000);
  assert.equal(old.expireTrial(),false);
  assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
});

test('failed removal of a shared deadline cannot keep the old sales code after confirmation',async()=>{
  const storage=pendingTrial();
  storage.setItem('tgg_guest_expiry','');
  const original=storage.removeItem;
  storage.removeItem=key=>{if(key!=='tgg_guest_expiry')original(key);};
  const old=createCustomerFlow({storage,api:login});
  const sibling=createCustomerFlow({storage,api:async()=>({claimed:true})});
  await sibling.restore();
  assert.equal(old.salesCode({getCode:()=>'NEW'}),'');
  assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
});

for(const failure of ['none','throw','silent']) for(const confirmed of [{reserved:true,expiresAt:2,salesCode:null},{claimed:true}]) {
  test('a frozen tab cannot rearm after '+JSON.stringify(confirmed)+' marker failure='+failure,async t=>{
    t.mock.timers.enable({apis:['Date'],now:1000});
    const storage=pendingTrial();
    const success=Promise.withResolvers<object>();
    let offline=true;
    const a=createCustomerFlow({storage,api:async path=>{
      if(offline) throw Error('offline');
      if(path.endsWith('guest-status'))return {expiresAt:2,salesCode:'FIRST'};
      return success.promise;
    }});
    await assert.rejects(a.restore(),/offline/);
    const snapshot=Promise.withResolvers<object>();
    const frozen=createCustomerFlow({storage,api:()=>snapshot.promise});
    const oldRead=frozen.restore();
    offline=false;
    await a.restore();
    const verifying=a.verify(challenge,'test');
    const original=storage.setItem;
    storage.setItem=(key,value)=>{
      if(key==='tgg_guest_expiry' && value==='x' && failure!=='none') {
        if(failure==='throw') throw Error('quota');
        return;
      }
      original(key,value);
    };
    await createCustomerFlow({storage,api:async()=>confirmed}).restore();
    snapshot.resolve({expiresAt:2,salesCode:'FIRST'});
    await oldRead;
    t.mock.timers.tick(1000);
    assert.equal(frozen.expireTrial(),false);
    assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
    assert.equal(storage.getItem('tgg_guest_sales'),undefined);
    success.resolve({token:'A',user});
    assert.equal((await verifying)?.token,'A');
  });
}

for(const detail of ['none','sales','prize']) test('an incomplete legacy cache cannot restore a retired deadline from a stale read, cached '+detail,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const storage=pendingTrial();
  storage.removeItem('tgg_guest_expiry');
  if(detail!=='sales') storage.removeItem('tgg_guest_sales');
  if(detail==='prize') storage.setItem('tgg_guest_claim_prize',JSON.stringify({id:'first'}));
  const snapshot=Promise.withResolvers<object>();
  const old=createCustomerFlow({storage,api:async(path,opts)=>{
    if(path.endsWith('guest-status'))return snapshot.promise;
    assert.equal(opts.body.guestClaimToken,'trial');
    return login();
  }});
  const reading=old.restore();
  storage.setItem('tgg_guest_expiry','');
  const original=storage.setItem;
  storage.setItem=(key,value)=>{if(value!=='x')original(key,value);};
  await createCustomerFlow({storage,api:async()=>({claimed:true})}).restore();
  snapshot.resolve({expiresAt:2,salesCode:'FIRST'});
  await reading;
  t.mock.timers.tick(1000);
  assert.equal(old.expireTrial(),false);
  assert.equal(old.salesCode({getCode:()=>'OTHER'}),'');
  assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
  assert.equal((await old.verify(challenge,'test'))?.token,'A');
});

test('an interrupted read without any OTP resumes the ordinary deadline on a valid reply',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const storage=pendingTrial();
  let offline=true;
  const flow=createCustomerFlow({storage,api:async()=>{
    if(offline) throw new Error('offline');
    return {expiresAt:2,salesCode:'FIRST'};
  }});
  await assert.rejects(flow.restore(),/offline/);
  offline=false;
  await flow.restore();
  assert.equal(flow.state.pending?.expiresAt,2);
  assert.equal(storage.getItem('tgg_guest_expiry'),'2');
  t.mock.timers.tick(1000);
  assert.equal(flow.expireTrial(),true);
});

for (const resolved of [{claimed:true},{reserved:true,expiresAt:2,salesCode:null}]) {
  test('a provisional expiry keeps the owner reference even after a third tab sees '+JSON.stringify(resolved),async()=>{
    const storage=pendingTrial();
    storage.setItem('tgg_guest_expiry','');
    let verified=false;
    const other=createCustomerFlow({storage,api:async(path,opts)=>{
      if(path.endsWith('guest-status')) return {elapsed:true,expiresAt:null,salesCode:null};
      assert.equal(opts.body.guestClaimToken,'trial');
      verified=true;
      return login();
    }});
    await other.restore();
    const third=createCustomerFlow({storage,api:async()=>resolved});
    await third.restore();
    assert.equal(other.salesCode({getCode:()=>'OTHER'}),'');
    await other.verify(challenge,'test');
    assert.equal(verified,true);
  });
}

for (const next of ['reserved','claimed','offline','elapsed']) {
  test('a change after the H5 recheck keeps the old reference without retrying the draw: '+next,async()=>{
    const storage=pendingTrial();
    storage.setItem('tgg_guest_expiry','');
    let reads=0, attempts=0, previous;
    const flow=createCustomerFlow({storage,api:async(path,opts)=>{
      if(path.endsWith('/guest-status')){
        assert.equal(opts.body.claimToken,'trial');
        if(++reads===3){
          if(next==='reserved')return {reserved:true,expiresAt:2,salesCode:null};
          if(next==='claimed')return {claimed:true};
          if(next==='offline')throw Error('offline');
        }
        return {elapsed:true,expiresAt:null,salesCode:null};
      }
      assert.equal(path,'/api/wheel/v2/guest-spin');
      attempts++;
      previous=opts.body.previousClaimToken;
      throw Object.assign(Error('changed'),{status:409,code:'GUEST_STATUS_CHANGED'});
    }});
    await flow.restore();
    await flow.spin('mock-browser','','preview',7).catch(e=>assert.ok(e.code==='GUEST_STATUS_CHANGED'||e.message==='offline'));
    assert.equal(previous,'trial');
    assert.equal(reads,3);
    assert.equal(attempts,1);
    assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
    assert.equal(flow.salesCode({getCode:()=>'OTHER'}),'');
    if(next==='elapsed')assert.equal(flow.state.elapsed?.claimToken,'trial');
    else assert.equal(flow.state.pending?.[next==='offline'?'uncertain':next],true);
  });
}

test('an incomplete replacement cannot erase the original H5 reference, a valid one replaces it',async()=>{
  const storage=pendingTrial();
  storage.setItem('tgg_guest_expiry','');
  const valid={claimToken:'next',expiresAt:Math.floor(Date.now()/1000)+1800,prize:{id:'next-prize'},salesCode:'BRAVO',alreadySpun:false};
  let result:unknown;
  const flow=createCustomerFlow({storage,api:async(path,opts)=>{
    if(path.endsWith('guest-status'))return {elapsed:true,expiresAt:null,salesCode:null};
    assert.equal(opts.body.previousClaimToken,'trial');
    return result;
  }});
  await flow.restore();
  for(result of [{},{...valid,claimToken:undefined},{...valid,claimToken:'trial'},{...valid,prize:null},{...valid,expiresAt:0}]){
    await assert.rejects(flow.spin('mock-browser','','preview',7),/Sambungan gagal/);
    assert.equal(flow.state.elapsed?.claimToken,'trial');
    assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
  }
  result=valid;
  assert.equal((await flow.spin('mock-browser','','preview',7)).id,'next-prize');
  assert.equal(storage.getItem('tgg_guest_claim_token'),'next');
  assert.equal(flow.state.elapsed,null);
});

for(const late of ['conflict','success','other claim','during recheck','network failure']) test('conditional response isolation: '+late,async()=>{
  const storage=pendingTrial();
  storage.setItem('tgg_guest_expiry','');
  const started=Promise.withResolvers<void>(), response=Promise.withResolvers<object>();
  let reads=0;
  const flow=createCustomerFlow({storage,api:async path=>{
    if(path.endsWith('guest-status')){
      if(++reads===3){started.resolve();return response.promise;}
      return {elapsed:true,expiresAt:null,salesCode:null};
    }
    if(late==='during recheck') throw Object.assign(Error('changed'),{status:409,code:'GUEST_STATUS_CHANGED'});
    started.resolve();
    return response.promise;
  }});
  await flow.restore();
  const action=flow.spin('mock-browser','','preview',7);
  await started.promise;
  if(late==='network failure'){
    response.reject(Error('offline'));
    await assert.rejects(action,/offline/);
    assert.equal(flow.state.elapsed?.claimToken,'trial');
    assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
    assert.equal(reads,2);
    return;
  }
  if(late==='other claim')storage.setItem('tgg_guest_claim_token','other');
  else storage.setItem('tgg_user_token','B');
  if(late==='conflict')response.reject(Object.assign(Error('changed'),{status:409,code:'GUEST_STATUS_CHANGED'}));
  else if(late==='during recheck')response.resolve({claimed:true});
  else response.resolve({claimToken:'late',expiresAt:12345,prize:{id:'late'},salesCode:null});
  assert.equal(await action,null);
  assert.equal(reads,late==='during recheck'?3:2);
  if(late==='other claim')assert.equal(storage.getItem('tgg_guest_claim_token'),'other');
  else assert.equal(storage.getItem('tgg_user_token'),'B');
});

test('a new action must recheck an elapsed OTP hold before it can replace the reference',async()=>{
  const storage=pendingTrial();
  storage.setItem('tgg_guest_expiry','');
  const calls:string[]=[];
  const flow=createCustomerFlow({storage,api:async path=>{
    calls.push(path);
    if(!path.endsWith('/guest-status')) throw new Error('unexpected call');
    return calls.length===1 ? {elapsed:true,expiresAt:null,salesCode:null} : {reserved:true,expiresAt:2,salesCode:null};
  }});
  await flow.restore();
  await assert.rejects(flow.spin('synthetic'),/Sahkan nombor/);
  assert.deepEqual(calls,['/api/wheel/v2/guest-status','/api/wheel/v2/guest-status']);
  assert.equal(flow.state.pending?.reserved,true);
  assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
});

test('server expiry releases a suspended claim even if the phone clock is behind', async t => {
  t.mock.timers.enable({apis:['Date'], now:0});
  const storage = pendingTrial();
  storage.setItem('tgg_guest_expiry','0');
  const flow = createCustomerFlow({storage, api:async () => ({expiresAt:null,salesCode:null})});
  await flow.restore();
  assert.equal(flow.state.trialExpired,true);
  assert.equal(storage.getItem('tgg_guest_claim_token'),undefined);
});

test('unknown or contradictory guest status never authorizes expiry or reveals a prize',async t=>{
  t.mock.timers.enable({apis:['Date'], now:1000});
  const storage = pendingTrial();
  let result:object = {uncertain:true};
  const flow = createCustomerFlow({storage, api:async()=>result});
  await flow.restore();
  assert.equal(flow.state.pending?.uncertain,true);
  t.mock.timers.tick(1000);
  assert.equal(flow.expireTrial(),false);
  for (result of [{reserved:true,expiresAt:null},{claimed:true,expiresAt:null},{uncertain:true,expiresAt:null},
      {expiresAt:null,salesCode:'OTHER'},{reserved:false,expiresAt:null},{expiresAt:'0'},{}]) {
    await assert.rejects(flow.restore());
    assert.equal(flow.state.pending?.uncertain,true);
    assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
  }
});

test('an earlier status read cannot clear a newer reservation or an OTP verification',async t=>{
  t.mock.timers.enable({apis:['Date'], now:1000});
  for (const verify of [true,false]) {
    const storage = pendingTrial();
    const old = Promise.withResolvers<object>();
    const next = Promise.withResolvers<object>();
    let first = true;
    const flow = createCustomerFlow({storage,api:()=>{ if(first){first=false;return old.promise;} return next.promise; }});
    const reading = flow.restore();
    const newer = verify ? flow.verify(challenge,'test') : flow.restore();
    old.resolve({expiresAt:null,salesCode:null});
    await reading;
    assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
    next.resolve(verify ? {token:'A',user} : {reserved:true,expiresAt:2,salesCode:null});
    await newer;
    if (verify) assert.equal(flow.state.token,'A');
    else assert.equal(flow.state.pending?.reserved,true);
  }
});

for (const [status,code] of [[408,'TIMEOUT'],[429,'OTP_LOCKED'],[403,'USER_SUSPENDED']] as const) {
  test('ambiguous OTP failure keeps the claim recoverable ' + code,async t=>{
    t.mock.timers.enable({apis:['Date'],now:1000});
    const storage=pendingTrial();
    const flow=createCustomerFlow({storage,api:async()=>{throw Object.assign(new Error(code),{status,code});}});
    await assert.rejects(flow.verify(challenge,'test'));
    t.mock.timers.tick(1000);
    assert.equal(flow.expireTrial(),false);
    assert.equal(storage.getItem('tgg_guest_claim_token'),'trial');
    assert.equal(flow.state.pending?.uncertain,true);
  });
}

test('ordinary expiry and a definite OTP rejection both release a trial at its deadline', async t => {
  t.mock.timers.enable({ apis:['Date'], now:1000 });
  const regular = createCustomerFlow({storage:pendingTrial(), api:login});
  const storage = pendingTrial();
  const rejected = createCustomerFlow({storage, api:async () => {
    throw Object.assign(new Error('invalid'), {status:401, code:'OTP_INVALID'});
  }});
  await assert.rejects(rejected.verify(challenge, 'test'), /invalid/);
  assert.equal(storage.getItem('tgg_guest_expiry'), '2');
  t.mock.timers.tick(1000);
  assert.equal(regular.expireTrial(), true);
  assert.equal(rejected.expireTrial(), true);
  assert.equal(storage.getItem('tgg_guest_claim_token'), undefined);
  assert.equal(storage.getItem('tgg_guest_sales'), undefined);
});

test('a corrected deadline supersedes the old timer but explicit server expiry still clears the claim', async t => {
  t.mock.timers.enable({ apis:['Date'], now:1000 });
  const storage = pendingTrial();
  const old = createCustomerFlow({storage, api:login});
  const current = createCustomerFlow({storage, api:async () => ({expiresAt:3})});
  await current.restore();
  t.mock.timers.tick(1000);
  assert.equal(old.expireTrial(), false);
  assert.ok(!old.state.pending?.expiresAt);
  assert.equal(current.sessionCurrent(), true);
  assert.equal(storage.getItem('tgg_guest_expiry'), '3');
  const expired = createCustomerFlow({storage, api:async () => ({expiresAt:null})});
  await expired.restore();
  assert.equal(expired.state.trialExpired, true);
  assert.equal(storage.getItem('tgg_guest_claim_token'), undefined);
});

test('delayed phone verification cannot replace a different H5 login', async () => {
  const storage = sharedStorage();
  const reply = Promise.withResolvers<object>();
  const tab = createCustomerFlow({storage,api:()=>reply.promise});
  const verifying = tab.verify(challenge,'test');
  storage.setItem('tgg_user_token','B');
  reply.resolve({token:'A',user});
  assert.equal(await verifying,null);
  assert.equal(tab.state.complete,false);
  assert.equal(storage.getItem('tgg_user_token'),'B');
});

test('blocked H5 persistence and tab-scoped Mini App logins still work in memory', async () => {
  const unavailable = () => { throw new Error('storage disabled'); };
  for (const miniApp of [false,true]) {
    const storage = miniApp ? miniAppTrialStorage(sharedStorage())
      : {getItem:unavailable,setItem:unavailable,removeItem:unavailable};
    const flow = createCustomerFlow({storage,miniApp,api:login});
    await flow.verify(challenge,'test');
    await flow.restore();
    assert.equal(flow.state.user, user);
    assert.equal(flow.state.complete,true);
    flow.signOut();
    assert.equal(flow.state.user,null);
  }
});

test('H5 storage change hides the old member and closes vouchers without signing into B', async () => {
  const source = await readFile(new URL('../../web/public/js/app.js', import.meta.url), 'utf8');
  const localStorage = sharedStorage();
  localStorage.setItem('tgg_user_token', 'A');
  const elements: Record<string, any> = {};
  const el = (id:string):any => elements[id] ??= {
    dataset:{}, classList:{
      toggle(name:string, value:boolean) { if(name==='hidden') el(id).hidden=value; },
      add(name:string) { if(name==='hidden') el(id).hidden=true; },
      remove(name:string) { if(name==='hidden') el(id).hidden=false; },
    },
    querySelector:el, prepend(){}, reset(){},
    addEventListener(name:string, callback:Function) { this['on'+name]=callback; },
    getContext:()=>({clearRect(){}}),
  };
  let reads=0, opened=false, reloads=0;
  const waiting=Promise.withResolvers<object>();
  const window=Object.assign(el('window'),{localStorage,sessionStorage:sharedStorage()});
  await runInNewContext(source.replace(/^import .*$/gm, '').replace('void init();','init();'), {
    ...customer,...sales,window,URLSearchParams,crypto,clearTimeout,renderQrSvg(){},
    location:{search:'?view=vouchers',hash:'',reload(){++reloads;}},
    document:{getElementById:el,querySelector:el,body:el('body'),addEventListener(){}},
    message:(text:string)=>text,
    customerLanguage:()=>({set:(id:string,text:string)=>{el(id).textContent=text;}}),
    createTurnstileController:()=>({}),
    createVouchers:()=>({close(){opened=false;},load(){opened=true;}}),
    loadCustomerSetup:async()=>({config:{},prizes:[],purchasePrizes:[],legacyPrizes:[]}),
    apiRequest:async(path:string)=>{
      assert.equal(path,'/api/auth/me');
      ++reads;
      if (reads===2) return waiting.promise;
      return {user:{...user,referralCode:'EXAMPLE'}};
    },
  });
  assert.equal(el('memberCode').textContent,'EXAMPLE');
  assert.ok(opened);
  window.onstorage?.({key:'lang', storageArea:localStorage});
  assert.ok(opened);
  // The old tab's read is still outstanding when the other tab signs in.
  window.onfocus();
  assert.equal(reads,2);
  localStorage.setItem('tgg_user_token','B');
  window.onstorage?.({key:'tgg_user_token', storageArea:localStorage});
  assert.equal(el('memberCode').textContent,'');
  assert.equal(el('voucherPanel').hidden,true);
  assert.equal(opened,false);
  assert.equal(el('spinBtn').disabled,true);
  assert.equal(el('retryInitBtn').hidden,false);
  assert.equal(el('retryInitBtn').disabled,false);
  el('retryInitBtn').onclick();
  assert.equal(reloads,1);
  waiting.resolve({user});
  await new Promise<void>(r=>setImmediate(r));
  assert.equal(el('memberCode').textContent,'');
  assert.equal(reads,2);
  assert.equal(localStorage.getItem('tgg_user_token'),'B');
});
