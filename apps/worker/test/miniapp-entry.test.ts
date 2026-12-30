import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const base = new URL('../../web/public/js/', import.meta.url);
const app = await readFile(new URL('app.js', base), 'utf8');
const customer = await import(new URL('customer-flow.js', base).href);
const sales = await import(new URL('sales-attribution.js', base).href);
const i18n = await readFile(new URL('customer-i18n.js', base), 'utf8');
const user = { id:'member', referralCode:'EXAMPLE', phoneE164:'+14155550100', spinTickets:1,
  introAvailable:true, purchaseTickets:0, legacyTickets:0, pendingGuestReward:false };
const welcome = { id:'welcome', pool:'WELCOME', preview:'welcome-preview', discountCents:100 };
const purchase = { id:'purchase', pool:'PURCHASE', preview:'purchase-preview', discountCents:200 };
const linked = {
  token:'mini-session', preferPurchase:true,
  user:{...user, telegramId:'1234', introAvailable:true, purchaseTickets:1, legacyTickets:0, pendingGuestReward:false, spinTickets:2},
};

// Run the page handlers with the real flow, URL parsing and storage boundaries.
// No Telegram, network, SMS, graphics or timer services are needed for entry.
async function launch(search:string, options:{
  telegram?:boolean,signedIn?:boolean,retry?:boolean,guest?:boolean,otpResult?:object,
  reloadPreview?:()=>Promise<object>,profileError?:401|404,reserved?:boolean,suspended?:boolean,
  login?:(request:any)=>Promise<object>, prizes?:object, hash?:string,
  loadPrizes?:()=>Promise<object>, guestStatusError?:number, guestSpinError?:object, previousTrial?:boolean,
  clock?:ReturnType<typeof motionClock>, reduced?:boolean,
  profile?:typeof user, spin?:()=>Promise<object>, previousMember?:string,
  observe?:(el:(id:string)=>any,calls:string[])=>void
}={}) {
  const storage = () => {
    const m = new Map<string,string>();
    return { getItem:(k:string)=>m.get(k), setItem:(k:string,v:string)=>m.set(k,v), removeItem:(k:string)=>m.delete(k) };
  };
  const localStorage=storage(),sessionStorage=storage();
  if (options.signedIn) localStorage.setItem('tgg_user_token','stored');
  if (options.previousMember) sessionStorage.setItem('evo_last_draw_member',options.previousMember);
  const trialStore=options.telegram?customer.miniAppTrialStorage(sessionStorage):localStorage;
  if (options.retry) trialStore.setItem('club_spin:member','retry-key');
  if (options.guest) {
    trialStore.setItem('tgg_guest_claim_token','pending');
    if(options.suspended) trialStore.setItem('tgg_guest_expiry','');
    trialStore.setItem('tgg_guest_sales','ORIGINAL');
  }
  const elements:Record<string,any>={};
  const el=(id:string):any=>elements[id]??={
    dataset:{},classList:{toggle(name:string,on:boolean){if(name==='hidden')el(id).hidden=on;},
      add(name:string){if(name==='hidden')el(id).hidden=true;},remove(name:string){if(name==='hidden')el(id).hidden=false;}},
    removeEventListener(event:string,fn:Function){if(this['on'+event]===fn)delete this['on'+event];},
    focus(){},prepend(){},querySelector:el,reset(){},setAttribute(){},
    addEventListener(event:string,fn:Function){this['on'+event]=fn;},
    // Run the real wheel renderer without a graphics backend.
    getContext(){return new Proxy({}, {get:(_,key)=> (...args:any[])=>{
      if(options.clock && id==='wheelCanvas' && key==='arc' && args[2]===420) options.clock.slice(args[3]);
      return {addColorStop(){},width:100};
    }});},
  };
  const calls:string[]=[];
  const requests:any[]=[];
  const apiRequest=async (path:string,request:any={})=>{
    calls.push(path);
    requests.push({path,...request});
    switch (path) {
      case '/api/auth/config': return {};
      case '/api/wheel/prizes':
        if(options.loadPrizes) return options.loadPrizes();
        if(options.reloadPreview && calls.includes('/api/auth/otp/verify')) return options.reloadPreview();
        return options.prizes??{prizes:[]};
      case '/api/auth/me':
        if(options.profileError) throw Object.assign(Error(),{status:options.profileError});
        return {user:structuredClone(options.profile??user)};
      case '/api/wheel/v2/guest-status':
        if(options.guestStatusError) throw Object.assign(Error(),{status:options.guestStatusError,code:'HTTP_ERROR'});
        return options.reserved ? {reserved:true,salesCode:null,expiresAt:1}
        : {salesCode:'ORIGINAL',expiresAt:Math.floor(Date.now()/1000)+600};
      case '/api/auth/otp/send':
        assert.equal(request.body.salesCode,options.reserved?undefined:options.guest||options.previousTrial?'ORIGINAL':'EVO01');
        return {challengeId:'challenge'};
      case '/api/auth/otp/verify':
        assert.equal(request.body.guestClaimToken,options.guest||calls.includes('/api/wheel/v2/guest-spin')?'pending':undefined);
        return {token:'verified',user,...options.otpResult};
      case '/api/auth/telegram/miniapp':
        if(options.login) return options.login(request);
        throw Object.assign(Error(),{status:409,code:'TG_PHONE_REQUIRED'});
      case '/api/wheel/spin': return options.spin ? options.spin() : {reward:{prize:purchase},remainingTickets:1,introAvailable:true,purchaseTickets:0,legacyTickets:0};
      case '/api/wheel/v2/guest-spin':
        if(options.guestSpinError) throw Object.assign(Error(),options.guestSpinError);
        if(options.previousTrial) return {alreadySpun:true,claimToken:'pending',expiresAt:Math.floor(Date.now()/1000)+600,prize:welcome,salesCode:'ORIGINAL'};
        return {claimToken:'pending',expiresAt:Math.floor(Date.now()/1000)+600,prize:welcome};
      default: throw Error(path);
    }
  };
  const guards:Function[]=[];
  const ctx={
    ...customer,...sales,URLSearchParams,crypto,apiRequest,
    clearTimeout:(id:number)=>options.clock?.clear(id),
    setTimeout:(fn:Function,ms:number)=>{if(ms===650) guards.push(fn);
      if(options.clock)return options.clock.timer(fn,ms);
      if(ms===1000)fn();
      return 1;},
    location:{search,hash:options.hash??(options.telegram?'#tgWebAppData=start_param%3Dsales_EVO01':'')},
    matchMedia:()=>({matches:options.reduced??true}),performance:{now:()=>options.clock?.now()??0},
    requestAnimationFrame:(fn:Function)=>options.clock ? options.clock.frame(fn) : fn(2200),
    cancelAnimationFrame:()=>options.clock?.cancel(),
    window:Object.assign(el('window'),{localStorage,sessionStorage,scrollTo(){}}),
    NodeFilter:{SHOW_TEXT:4},Path2D:class {},
    document:Object.assign(el('document'),{getElementById:el,querySelector:el,createElement:el,body:el('body'),
      documentElement:{},createTreeWalker:()=>({nextNode:()=>false})}),
    createTurnstileController:()=>({init(){},changeLanguage(){},takeToken:()=>'',finishSubmission(){}}),
    createVouchers:({getToken}:any)=>({close(){},render(){},load(){calls.push('vouchers-'+getToken());}}),
    renderQrSvg(){},
  };
  const startup=runInNewContext(i18n.replace(/^export /gm,'')+'\n'+app.replace(/^import .*$/gm,'').replace('void init();','init();'),ctx);
  options.observe?.(el,calls);
  await startup;
  function language(value:string){
    el('language').value=value;
    el('language').onchange();
  }
  async function otp(){
    el('authActionBtn').onclick();
    el('otpPhoneInput').value=user.phoneE164;
    await el('sendOtpBtn').onclick();
    el('otpCodeInput').value='123456';
    await el('otpForm').onsubmit({preventDefault(){}});
  }
  return {screen:()=>el('.shell').dataset.screen,el,calls,requests,otp,language,localStorage,sessionStorage,
    releaseGuard:()=>guards.splice(0).forEach(fn=>fn())};
}

test('H5 uses the requested member screen once authenticated, with a safe fallback for invalid links',async()=>{
  for(const [query,screen] of [['','success'],['?view=member','success'],['?view=wheel','wheel'],
    ['?view=vouchers','vouchers'],['?view=admin','success'],['?view=wheel&view=vouchers','success']]){
    const page=await launch(query,{signedIn:true});
    assert.equal(page.screen(),screen);
    assert.equal(page.calls.includes('vouchers-stored'),screen==='vouchers');
    if(screen==='vouchers') {
      assert.equal(page.el('pageStatus').textContent,'');
      page.el('voucherBack').onclick();
      assert.equal(page.screen(),'wheel');
    }
  }
});

test('a failed login keeps the menu destination, but changing accounts does not carry it over',()=>{
  const resolve=customer.createClubEntry(new URLSearchParams('view=vouchers'));
  const flow={state:{user,complete:false,token:''},hasUnresolvedSpin:()=>false};
  assert.equal(resolve(flow).screen,'wheel');
  assert.equal(resolve(flow,{afterLogin:true}).screen,'wheel');
  flow.state={user,complete:true,token:'session'};
  assert.equal(resolve(flow,{afterLogin:true}).screen,'vouchers');
  flow.state={user:{...user,id:'different'},complete:true,token:'new-session'};
  assert.equal(resolve(flow,{afterLogin:true}).screen,'success');
});

test('menu links let guests spin first and preserve seller attribution through phone login',async()=>{
  for(const [view,destination] of [['vouchers','vouchers'],['member','success'],['wheel','wheel']]){
    const page=await launch('?sales=EVO01&view='+view);
    assert.equal(page.screen(),'wheel');
    assert.deepEqual(page.calls,['/api/auth/config','/api/wheel/prizes']);
    if(view!=='wheel'){
      const hint=page.el('pageStatus').textContent;
      assert.match(hint,/Log masuk/);
      assert.equal(new Set(['ms','zh','en'].map(lang=>{
        page.language(lang);
        return page.el('pageStatus').textContent;
      })).size,3);
    }
    await page.otp();
    assert.equal(page.screen(),destination);
    assert.equal(page.calls.includes('vouchers-verified'),view==='vouchers');
  }
});

test('OTP without a claim token shows the claimed trial prize on the requested H5 or Mini App screen',async()=>{
  const previousGuestReward={prize:{id:'old',prizeType:'TICKET_BONUS'}};
  for(const telegram of [false,true]) for(const view of ['wheel','vouchers','member']){
    const page=await launch('?sales=EVO01&view='+view,{telegram,otpResult:{previousGuestReward}});
    await page.otp();
    assert.equal(page.screen(),view==='member'?'success':view);
    assert.equal(page.calls.includes('vouchers-verified'),view==='vouchers');
    assert.ok(!page.calls.some(path=>/\/(recover-guest|guest-spin|spin)$/.test(path)));
    const status=page.el(view==='member'?'claimOutcome':'pageStatus');
    assert.equal(status.textContent,'Hasil putaran percubaan yang telah dituntut: Putaran bonus');
    assert.equal(page.el(view==='member'?'successPanel':'pageStatus').hidden,false);
    page.language('zh');
    assert.equal(status.textContent,'已领取的体验奖品：额外抽奖');
    page.language('en');
    assert.equal(status.textContent,'Claimed trial prize: Bonus spin');
    if(view!=='member') page.el('authActionBtn').onclick();
    page.el('switchPhoneBtn').onclick();
    page.language('ms');
    assert.equal(page.screen(),'auth');
    assert.equal(page.el('pageStatus').textContent,'');
    assert.equal(page.el('claimOutcome').textContent,'');
  }
});

test('returning from vouchers during OTP reward reload enables a spin only after a fresh preview',async()=>{
  const previousGuestReward={prize:{id:'old',discountCents:200}};
  for(const telegram of [false,true]) for(const offline of [false,true]){
    const preview=Promise.withResolvers<object>();
    const page=await launch('?sales=EVO01&view=vouchers',{
      telegram,otpResult:{previousGuestReward,user:{...user,introAvailable:false,purchaseTickets:1}},
      reloadPreview:()=>preview.promise,
    });
    const login=page.otp();
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(page.screen(),'vouchers');
    assert.equal(page.calls.at(-1),'/api/wheel/prizes');
    page.el('voucherBack').onclick();
    assert.equal(page.screen(),'wheel');
    assert.equal(page.el('spinBtn').disabled,true);
    await page.el('spinBtn').onclick();
    if(offline) preview.reject(Error('offline'));
    else preview.resolve({purchasePrizes:[{id:'fresh',discountCents:500}]});
    await login;
    assert.equal(page.screen(),'wheel');
    assert.equal(page.el('ticketCount').textContent,'1');
    assert.equal(page.el('poolName').textContent,'Roda pembelian');
    page.releaseGuard();
    const next = telegram || offline ? 'spinBtn' : 'spinAgainBtn';
    assert.equal(page.el(next).disabled,offline);
    if (!telegram && !offline) {
      assert.equal(page.el('spinBtn').hidden,true);
      assert.equal(page.el('spinAgainBtn').hidden,false);
    }
    assert.equal(page.el('wheelCanvas').hidden,offline);
    assert.equal(page.el('retryInitBtn').hidden,!offline);
    assert.match(page.el('pageStatus').textContent,/RM 2\.00/);
    assert.ok(!page.calls.some(path=>/\/(guest-spin|spin)$/.test(path)));
  }
});

test('a preview failure keeps the historical result visible until the session expires',async()=>{
  const previousGuestReward={prize:{id:'old',discountCents:200}};
  const page=await launch('?sales=EVO01&view=wheel',{
    otpResult:{previousGuestReward},reloadPreview:async()=>{throw Error('offline');},profileError:401,
  });
  await page.otp();
  page.language('en');
  assert.match(page.el('pageStatus').textContent,/Claimed trial prize: RM 2\.00/);
  assert.match(page.el('pageStatus').textContent,/try again/i);
  page.el('window').onfocus();
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.ok(page.calls.includes('/api/auth/me'));
  assert.doesNotMatch(page.el('pageStatus').textContent,/RM 2\.00/);
  assert.equal(page.el('claimOutcome').textContent,'');
});

test('switching accounts clears the registration notice after a wheel or voucher signup',async()=>{
  for(const view of ['wheel','vouchers']){
    const page=await launch('?sales=EVO01&view='+view,{otpResult:{isNewMember:true}});
    await page.otp();
    assert.equal(page.screen(),view);
    assert.equal(page.el('pageStatus').textContent,'Pendaftaran berjaya');
    page.el('authActionBtn').onclick();
    page.el('switchPhoneBtn').onclick();
    assert.equal(page.screen(),'auth');
    assert.equal(page.el('pageStatus').textContent,'');
    assert.equal(page.el('pageStatus').hidden,true);
    page.language('zh');
    assert.equal(page.el('pageStatus').textContent,'');
  }
});

const menus={prizes:[welcome],purchasePrizes:[purchase],guestRevision:8,guestPaused:false};
const autoMember=async()=>structuredClone(linked);
test('a legacy preview cannot start a new guest trial, but OTP and a member purchase still work',async()=>{
  for(const prizes of [{prizes:[welcome],purchasePrizes:[purchase]}, {...menus,guestPaused:'no'}]){
    const guest=await launch('?sales=EVO01',{prizes});
    assert.equal(guest.el('spinBtn').disabled,true);
    await guest.el('spinBtn').onclick();
    assert.ok(!guest.calls.some(p=>p.endsWith('spin')));
    assert.match(guest.el('pageStatus').textContent,/versi terkini/i);
    await guest.otp();
    assert.ok(guest.calls.includes('/api/auth/otp/verify'));
    const member=await launch('?view=wheel',{telegram:true,login:autoMember,prizes});
    await member.el('spinBtn').onclick();
    assert.deepEqual(member.calls.filter(p=>p.endsWith('spin')),['/api/wheel/spin']);
  }
});
test('a rolled back status endpoint cannot erase a pending guest or block phone verification',async()=>{
  for(const telegram of [false,true]){
    const page=await launch('?sales=EVO01',{telegram,guest:true,suspended:true,guestStatusError:404,prizes:menus});
    assert.equal(page.el('spinBtn').disabled,true);
    assert.equal(page.el('authActionBtn').disabled,false);
    assert.ok(page.calls.includes('/api/wheel/v2/guest-status'));
    assert.ok(!page.calls.includes('/api/wheel/guest-status'));
    assert.ok(!page.calls.includes('/api/auth/telegram/miniapp'));
    await page.otp();
    assert.equal(page.requests.find(r=>r.path.endsWith('/verify'))?.body.guestClaimToken,'pending');
  }
});
test('guest maintenance permits existing replay, reports a blocked trial in all languages and leaves members alone',async()=>{
  const prizes={...menus,guestPaused:true};
  const page=await launch('?sales=EVO01',{prizes,guestSpinError:{status:503,code:'GUEST_TRIAL_PAUSED'}});
  assert.equal(page.el('ticketCount').textContent,'—');
  assert.match(page.el('pageStatus').textContent,/dijeda|dihentikan/);
  await page.el('spinBtn').onclick();
  assert.deepEqual(page.calls.filter(p=>p.endsWith('spin')),['/api/wheel/v2/guest-spin']);
  assert.match(page.el('pageStatus').textContent,/dijeda|dihentikan/);
  page.language('zh');
  assert.match(page.el('pageStatus').textContent,/暂停/);
  page.language('en');
  assert.match(page.el('pageStatus').textContent,/paused/i);
  const old=await launch('?sales=EVO01',{prizes,previousTrial:true});
  await old.el('spinBtn').onclick();
  assert.equal(old.localStorage.getItem('tgg_guest_claim_token'),undefined);
  // An already running v1 tab can only clear the unversioned keys it knows.
  for(const k of ['claim_token','sales','claim_prize','expiry']) old.localStorage.removeItem('tgg_guest_'+k);
  const restored=customer.trialStorageV2(old.localStorage);
  assert.equal(restored.getItem('tgg_guest_claim_token'),'pending');
  assert.equal(restored.getItem('tgg_guest_sales'),'ORIGINAL');
  old.el('window').onstorage();
  assert.equal(old.el('spinBtn').disabled,true);
  await old.otp();
  assert.equal(old.requests.find(r=>r.path.endsWith('/verify')).body.guestClaimToken,'pending');
  const member=await launch('?view=wheel',{telegram:true,login:autoMember,prizes});
  await member.el('spinBtn').onclick();
  assert.deepEqual(member.calls.filter(p=>p.endsWith('spin')),['/api/wheel/spin']);
});
test('a paused empty welcome pool still permits manual recovery of the last reserved prize',async()=>{
  for(const telegram of [false,true]) {
    const page=await launch('?sales=EVO01',{telegram,previousTrial:true,
      prizes:{...menus,prizes:[],guestPaused:true}});
    assert.equal(page.el('wheelCanvas').hidden,true);
    assert.equal(page.el('spinBtn').disabled,false);
    assert.equal(page.el('spinBtn').textContent,'Sambung putaran terakhir');
    assert.match(page.el('pageStatus').textContent,/dijeda|dihentikan/);
    assert.ok(!page.calls.some(path=>path.endsWith('spin')));
    await page.el('spinBtn').onclick();
    const requests=page.requests.filter(r=>r.path.endsWith('spin'));
    assert.equal(requests.length,1);
    assert.equal(requests[0].path,'/api/wheel/v2/guest-spin');
    assert.equal(requests[0].body.guestRevision,8);
    assert.equal(requests[0].body.preview,undefined);
    const store=customer.trialStorageV2(telegram?customer.miniAppTrialStorage(page.sessionStorage):page.localStorage);
    assert.equal(requests[0].body.guestFingerprint,store.getItem('tgg_guest_fp'));
    assert.equal(store.getItem('tgg_guest_claim_token'),'pending');
    assert.equal(store.getItem('tgg_guest_sales'),'ORIGINAL');
    assert.equal(page.el('spinBtn').disabled,true);
    await page.otp();
    assert.equal(page.requests.find(r=>r.path.endsWith('/verify')).body.guestClaimToken,'pending');
  }
});
test('empty previews without a compatible guest pause permit no guest request',async()=>{
  for(const gate of [menus,{guestPaused:true},{guestRevision:0,guestPaused:true},{guestRevision:1,guestPaused:'yes'}]){
    const page=await launch('?sales=EVO01',{prizes:{...gate,prizes:[]}});
    assert.equal(page.el('spinBtn').disabled,true);
    await page.el('spinBtn').onclick();
    assert.ok(!page.calls.some(path=>path.endsWith('spin')));
  }
});
test('a stale paused empty preview never resubmits on reopening',async()=>{
  let reads=0;
  const page=await launch('?sales=EVO01',{guestSpinError:{status:409,code:'WHEEL_CHANGED'},
    loadPrizes:async()=>++reads===1?{...menus,prizes:[],guestPaused:true}:{...menus,guestRevision:9}});
  await page.el('spinBtn').onclick();
  const attempts=page.requests.filter(r=>r.path.endsWith('spin'));
  assert.equal(attempts.length,1);
  assert.equal(attempts[0].body.guestRevision,8);
  assert.equal(reads,2);
  assert.equal(page.el('spinBtn').textContent,'Putar sekarang');
  assert.equal(page.localStorage.getItem('tgg_guest_claim_token'),undefined);
});
test('automatic entry accepts an internally reserved welcome reward without exposing a new spin',async()=>{
  const login=async()=>({...linked,user:{...linked.user,pendingGuestReward:true,spinTickets:1}});
  const page=await launch('?view=wheel',{telegram:true,login,prizes:menus});
  assert.equal(page.screen(),'success');
  assert.equal(page.el('recoverGuestBtn').hidden,false);
  assert.equal(page.el('spinBtn').disabled,true);
  assert.ok(!page.calls.some(path=>path.endsWith('spin')));
});
test('bound Mini App starts on the purchase wheel with no guest or automatic spend',async()=>{
  for(const query of ['', '?view=wheel&utm_source=tg_bot', '?sales=EVO01']){
    const page=await launch(query,{telegram:true,signedIn:true,login:autoMember,prizes:menus});
    const logins=page.requests.filter(r=>r.path.endsWith('/miniapp'));
    assert.equal(logins.length,1);
    assert.equal(logins[0].method,'POST');
    assert.equal(logins[0].token,undefined);
    assert.deepEqual({...logins[0].body},{initData:'start_param=sales_EVO01',preferPurchase:true});
    assert.equal(page.screen(),'wheel');
    assert.equal(page.el('poolName').textContent,'Roda pembelian');
    assert.equal(page.el('memberCode').textContent,user.referralCode);
    assert.equal(page.el('ticketCount').textContent,'2');
    assert.equal(page.el('spinBtn').disabled,false);
    assert.ok(!page.calls.some(p=>p.endsWith('spin')||p.endsWith('/me')));
    await page.el('spinBtn').onclick();
    const spins=page.requests.filter(r=>r.path.endsWith('spin'));
    assert.equal(spins.length,1);
    assert.equal(spins[0].path,'/api/wheel/spin');
    assert.equal(spins[0].token,'mini-session');
    assert.equal(spins[0].body.preview,purchase.preview);
    assert.ok(spins[0].headers['Idempotency-Key']);
    assert.equal(page.el('ticketCount').textContent,'1');
    assert.equal(page.localStorage.getItem('tgg_user_token'),'stored');
    assert.equal(page.sessionStorage.getItem('club:tgg_user_token'),undefined);
  }
});

test('Mini App shows the signed-in identity and displayed pool without enabling H5-only actions',async()=>{
  const page=await launch('?view=wheel',{telegram:true,login:autoMember,prizes:menus});
  const {el}=page;
  const initial=[...page.calls];
  for(const [lang,pool,balance] of [
    ['ms','Roda pembelian','Baki roda ini: 1'],
    ['zh','购买奖池','本池剩余 1 次'],
    ['en','Purchase wheel','Spins in this pool: 1'],
  ]){
    page.language(lang);
    assert.equal(el('wheelAccount').hidden,false);
    assert.equal(el('wheelMember').textContent,user.referralCode);
    assert.equal(el('wheelPhone').textContent,'•••• '+user.phoneE164.slice(-4));
    assert.equal(el('poolName').textContent,pool);
    assert.equal(el('poolBalance').hidden,false);
    assert.equal(el('poolBalance').textContent,balance);
    assert.equal(el('ticketCount').textContent,'2');
    assert.equal(el('wheelSwitchBtn').hidden,true);
    assert.equal(el('winActions').hidden,true);
    assert.equal(el('spinAgainBtn').hidden,true);
    assert.equal(el('spinBtn').disabled,false);
  }
  assert.deepEqual(page.calls,initial);
  assert.ok(!initial.some(path=>path.endsWith('spin')));
  await el('spinBtn').onclick();
  assert.equal(el('nextWheelBtn').hidden,false);
  assert.equal(el('poolName').textContent,'Purchase wheel');
  assert.equal(el('poolBalance').textContent,'Spins in this pool: 0');
  el('nextWheelBtn').onclick();
  assert.equal(el('poolName').textContent,'Welcome wheel');
  assert.equal(el('poolBalance').textContent,'Spins in this pool: 1');
  assert.equal(page.calls.filter(path=>path.endsWith('spin')).length,1);
});

test('Mini App guest and failed automatic login do not expose a cached H5 member',async()=>{
  for(const login of [undefined,async()=>{throw new Error('offline')}]){
    const {el}=await launch('',{telegram:true,signedIn:true,login,prizes:menus});
    assert.equal(el('wheelAccount').hidden,true);
    assert.equal(el('wheelMember').textContent,'');
    assert.equal(el('wheelPhone').textContent,'');
    assert.equal(el('poolBalance').hidden,true);
  }
});

test('identity lookup gates fast taps and duplicate initialization before a purchase-only preview',async()=>{
  let get!:(id:string)=>any, calls!:string[];
  const pending=Promise.withResolvers<object>();
  const opening=launch('?view=wheel',{telegram:true,prizes:{prizes:[],purchasePrizes:[purchase]},
    login:()=>pending.promise,observe:(el,log)=>{get=el;calls=log;}});
  await new Promise<void>(r=>setImmediate(r));
  assert.equal(get('spinBtn').disabled,true);
  assert.equal(get('wheelPanel').hidden,true);
  assert.equal(get('tgLogin').hidden,true);
  assert.equal(get('ticketCount').textContent,'—');
  assert.equal(get('wheelAccount').hidden,true);
  assert.equal(get('wheelMember').textContent,'');
  assert.equal(get('wheelPhone').textContent,'');
  await get('spinBtn').onclick();
  void get('retryInitBtn').onclick();
  get('window').onfocus();
  pending.resolve(await autoMember());
  const page=await opening;
  assert.equal(calls.filter(p=>p.endsWith('/miniapp')).length,1);
  assert.ok(!calls.some(p=>p.endsWith('spin')));
  assert.equal(page.el('poolName').textContent,'Roda pembelian');
  assert.equal(page.el('wheelPanel').hidden,false);
  assert.equal(page.el('spinBtn').disabled,false);
});

test('Mini App auto login keeps member and voucher destinations but never reuses H5 credentials',async()=>{
  for(const [view,screen] of [['member','success'],['vouchers','vouchers']]){
    const page=await launch('?view='+view,{telegram:true,signedIn:true,login:autoMember,prizes:menus});
    assert.equal(page.screen(),screen);
    assert.equal(page.calls.includes('vouchers-mini-session'),screen==='vouchers');
    assert.ok(!page.calls.includes('/api/auth/me'));
    assert.equal(page.localStorage.getItem('tgg_user_token'),'stored');
  }
});

test('unlinked Telegram visitors keep guest draw, seller and OTP; H5 links cannot start Telegram login',async()=>{
  for(const telegram of [false,true]){
    const page=await launch('?view=wheel&utm_source=tg_bot&sales=EVO01',{telegram,prizes:menus});
    assert.equal(page.calls.includes('/api/auth/telegram/miniapp'),telegram);
    assert.equal(page.el('wheelPanel').hidden,false);
    assert.equal(page.el('spinBtn').disabled,false);
    await page.el('spinBtn').onclick();
    const guest=page.requests.find(r=>r.path.endsWith('guest-spin'));
    assert.equal(guest.path,'/api/wheel/v2/guest-spin');
    assert.equal(guest.body.guestRevision,8);
    assert.equal('previousClaimToken' in guest.body,false);
    assert.equal(guest.body.salesCode,'EVO01');
    assert.equal(guest.body.preview,welcome.preview);
    assert.ok(!page.calls.includes('/api/wheel/spin'));
    await page.otp();
    assert.equal(page.requests.find(r=>r.path.endsWith('/verify')).body.guestClaimToken,'pending');
  }
});

test('network, invalid proof, disabled accounts and incomplete Telegram responses cannot silently enable guest spin',async()=>{
  for(const fail of [
    async()=>{throw new TypeError('offline')},
    async()=>{throw Object.assign(Error(),{status:401,code:'INVALID_TG_INIT_DATA'})},
    async()=>{throw Object.assign(Error(),{status:403,code:'USER_SUSPENDED'})},
    async()=>{throw Object.assign(Error(),{status:503,code:'TG_PHONE_REQUIRED'})},
    async()=>({...linked,token:'  '}),async()=>({token:'broken',user:{phoneE164:user.phoneE164}}),
    async()=>({...linked,preferPurchase:undefined}),async()=>({...linked,preferPurchase:false}),
    ...[{purchaseTickets:undefined},{purchaseTickets:0},{introAvailable:1},{pendingGuestReward:undefined},
      {legacyTickets:-1,purchaseTickets:2},{purchaseTickets:0.5,legacyTickets:0.5}]
      .map(fields=>async()=>({...linked,user:{...linked.user,...fields}})),
  ]){
    let failed=true;
    const page=await launch('?view=vouchers',{telegram:true,prizes:menus,login:()=>failed?fail():autoMember()});
    assert.equal(page.el('spinBtn').disabled,true);
    assert.equal(page.el('wheelPanel').hidden,true);
    assert.equal(page.el('retryInitBtn').hidden,false);
    assert.equal(page.el('authActionBtn').disabled,false);
    assert.ok(page.el('pageStatus').textContent);
    await page.el('spinBtn').onclick();
    assert.ok(!page.calls.some(p=>p.endsWith('spin')));
    failed=false;
    await page.el('retryInitBtn').onclick();
    assert.equal(page.screen(),'vouchers');
    assert.equal(page.calls.at(-1),'vouchers-mini-session');
  }
});

test('an unresolved Mini App guest OTP and an uncertain member spin have priority over a new link',async()=>{
  const guest=await launch('?view=vouchers',{telegram:true,guest:true,login:autoMember,prizes:menus});
  assert.equal(guest.el('pendingClaimCard').hidden,false);
  assert.ok(!guest.calls.includes('/api/auth/telegram/miniapp'));
  await guest.otp();
  assert.equal(guest.screen(),'success');
  const retry=await launch('?view=vouchers',{telegram:true,retry:true,login:autoMember,prizes:menus});
  assert.equal(retry.screen(),'wheel');
  assert.equal(retry.el('spinBtn').textContent,'Sambung putaran terakhir');
  await retry.el('spinBtn').onclick();
  assert.equal(retry.requests.find(r=>r.path==='/api/wheel/spin').headers['Idempotency-Key'],'retry-key');
  assert.ok(!retry.calls.some(path=>path.endsWith('guest-spin')));
});

test('expired or deliberately signed out Mini App sessions do not spend a guest trial',async()=>{
  for(const profileError of [401,undefined] as const){
    const page=await launch('?view=member',{telegram:true,prizes:menus,login:autoMember,profileError});
    assert.equal(page.el('wheelMember').textContent,user.referralCode);
    if(profileError) {
      page.el('window').onfocus();
      await new Promise<void>(r=>setImmediate(r));
    } else {
      page.el('switchPhoneBtn').onclick();
      assert.equal(page.el('retryInitBtn').hidden,true);
      await page.el('retryInitBtn').onclick();
      page.el('closeAuthBtn').onclick();
    }
    assert.equal(page.el('spinBtn').disabled,true);
    await page.el('spinBtn').onclick();
    assert.ok(!page.calls.some(p=>p.endsWith('spin')));
    assert.equal(page.calls.filter(p=>p.endsWith('/miniapp')).length,1);
    assert.equal(page.el('wheelAccount').hidden,true);
    assert.equal(page.el('wheelMember').textContent,'');
    assert.equal(page.el('wheelPhone').textContent,'');
  }
});

for(const reason of ['switch',401,404] as const) {
  test('unlinked Mini App requires login after phone verification and '+reason,async()=>{
    const page=await launch('?view=member',{
      telegram:true,prizes:menus,profileError:reason==='switch'?undefined:reason,
    });
    assert.equal(page.el('wheelPanel').hidden,false);
    assert.equal(page.el('spinBtn').disabled,false);
    await page.otp();
    assert.equal(page.screen(),'success');
    assert.equal(page.el('memberCode').textContent,user.referralCode);
    if(reason==='switch'){
      page.el('switchPhoneBtn').onclick();
      assert.equal(page.screen(),'auth');
      page.el('closeAuthBtn').onclick();
    } else {
      page.el('window').onfocus();
      await new Promise<void>(r=>setImmediate(r));
      assert.equal(page.requests.at(-1).path,'/api/auth/me');
    }
    assert.equal(page.el('memberCode').textContent,'');
    assert.equal(page.el('spinBtn').disabled,true);
    assert.equal(page.el('wheelPanel').hidden,true);
    assert.equal(page.el('ticketCount').textContent,'—');
    assert.equal(page.calls.filter(p=>p.endsWith('/miniapp')).length,1);
    assert.ok(!page.calls.some(p=>p.endsWith('spin')));
    page.el('authActionBtn').onclick();
    assert.equal(page.screen(),'auth');
  });
}

test('only a current unlinked Telegram response can grant Mini App guest access',async()=>{
  const unlinked=()=>Object.assign(Error(),{status:409,code:'TG_PHONE_REQUIRED'});
  const pending=Promise.withResolvers<object>();
  let delayed=false;
  const flow=customer.createCustomerFlow({miniApp:true,api:async(path:string)=>{
    if(path==='/api/auth/otp/verify') return {token:'verified',user};
    assert.equal(path,'/api/auth/telegram/miniapp');
    if(delayed) return pending.promise;
    throw unlinked();
  }});
  const lookup=()=>flow.telegram('init',false,{automatic:true});
  await lookup();
  assert.equal(flow.state.guestAllowed,true);
  flow.signOut();
  assert.equal(flow.state.guestAllowed,false);
  await lookup();
  assert.equal(flow.state.guestAllowed,true);
  await flow.verify({phone:user.phoneE164,challengeId:'challenge'},'123456');
  assert.equal(flow.state.guestAllowed,false);
  flow.signOut();
  delayed=true;
  const late=lookup();
  await flow.verify({phone:user.phoneE164,challengeId:'next'},'123456');
  pending.reject(unlinked());
  await late;
  assert.equal(flow.state.token,'verified');
  assert.equal(flow.state.guestAllowed,false);
});

test('a failed Telegram recheck revokes the previous guest decision when the wheel recovers',async()=>{
  let offline=false;
  const page=await launch('?view=wheel',{telegram:true,
    loadPrizes:async()=>offline?menus:{prizes:[]},
    login:async()=>{
      if(offline) throw new TypeError('offline');
      throw Object.assign(Error(),{status:409,code:'TG_PHONE_REQUIRED'});
    },
  });
  assert.equal(page.el('retryInitBtn').hidden,false);
  offline=true;
  await page.el('retryInitBtn').onclick();
  assert.equal(page.el('spinBtn').disabled,true);
  assert.equal(page.el('retryInitBtn').hidden,false);
  await page.el('spinBtn').onclick();
  assert.ok(!page.calls.some(p=>p.endsWith('spin')));
});

test('the Telegram button retries a failed automatic login with the original purchase preference',async()=>{
  let offline=true;
  const page=await launch('?view=wheel',{telegram:true,prizes:menus,login:async()=>{
    if(offline) throw new TypeError('offline');
    return autoMember();
  }});
  assert.equal(page.el('tgLogin').hidden,false);
  offline=false;
  await page.el('tgLogin').onclick();
  await new Promise<void>(r=>setImmediate(r));
  assert.equal(page.requests.filter(r=>r.path.endsWith('/miniapp')).length,2);
  assert.equal(page.requests.at(-1).body.preferPurchase,true);
  assert.equal(page.el('poolName').textContent,'Roda pembelian');
  assert.equal(page.el('spinBtn').disabled,false);
});

test('a stalled Telegram lookup times out and a late response cannot overwrite the next session',async()=>{
  let timeout!:()=>void;
  const flowSource=await readFile(new URL('customer-flow.js',base),'utf8');
  const makeFlow=runInNewContext(flowSource.replace(/^export /gm,'')+'\ncreateCustomerFlow',{
    setTimeout:(fn:()=>void,ms:number)=>{assert.ok(ms>0 && ms<=15000);timeout=fn;return 1;},
    clearTimeout(){},
  });
  const pending=Promise.withResolvers<object>();
  let stalled=true;
  const flow=makeFlow({miniApp:true,api:()=>stalled?pending.promise:autoMember()});
  const first=flow.telegram('init',false,{automatic:true});
  assert.equal(typeof timeout,'function');
  timeout();
  await assert.rejects(first);
  assert.equal(flow.state.guestAllowed,false);
  stalled=false;
  await flow.telegram('init',false,{automatic:true});
  pending.resolve({...linked,token:'old-session'});
  await new Promise<void>(r=>setImmediate(r));
  assert.equal(flow.state.token,'mini-session');
});

test('empty Telegram proof cannot expose an H5 session or offer a guest draw',async()=>{
  const page=await launch('?view=wheel',{hash:'#tgWebAppData=&tgWebAppVersion=8.0',signedIn:true,prizes:menus});
  assert.equal(page.el('spinBtn').disabled,true);
  assert.equal(page.el('retryInitBtn').hidden,false);
  assert.ok(!page.calls.includes('/api/auth/me'));
  assert.equal(page.localStorage.getItem('tgg_user_token'),'stored');
});

test('unavailable or empty member pools never replace zero tickets with a free guest draw',async()=>{
  const page=await launch('?view=wheel',{telegram:true,prizes:menus,
    login:async()=>({...linked,user:{...linked.user,introAvailable:false,purchaseTickets:0,spinTickets:0}})});
  assert.equal(page.el('ticketCount').textContent,'0');
  assert.equal(page.el('spinBtn').disabled,true);
  assert.equal(page.el('tgLogin').hidden,true);
  assert.ok(!page.calls.some(p=>p.endsWith('spin')));
});

for (const telegram of [false,true]) test('reserved prize uses original phone, no new attribution, in three languages ' + telegram, async()=>{
  const page=await launch('?sales=OTHER',{telegram,guest:true,reserved:true,prizes:menus});
  assert.equal(page.el('spinBtn').disabled,true);
  assert.equal(page.el('salesBanner').hidden,true);
  for(const [lang,pattern] of [['ms',/dikhaskan/],['en',/Prize reserved/],['zh',/奖品已预留/]] as const){
    page.language(lang);
    assert.match(page.el('pendingClaimText').textContent,pattern);
  }
  await page.otp();
  assert.equal(page.screen(),'success');
  assert.equal(page.calls.filter(path=>path.endsWith('/otp/verify')).length,1);
  assert.ok(!page.calls.some(path=>path.endsWith('spin') || path.endsWith('/miniapp')));
});

for(const first of ['storage','focus','login']) test('a sibling retires the original H5 invitation on ' + first,async()=>{
  const page=await launch('?sales=OTHER',{guest:true,suspended:true});
  assert.equal(page.el('salesBanner').hidden,false);
  page.localStorage.removeItem('tgg_guest_sales');
  if(first==='storage') page.localStorage.setItem('tgg_guest_expiry','x');
  else page.localStorage.removeItem('tgg_guest_expiry');
  if(first==='login') page.localStorage.setItem('tgg_user_token','B');
  if(first==='focus') await page.el('window').onfocus();
  page.el('window').onstorage();
  assert.equal(page.el('salesBanner').hidden,true);
  assert.ok(!page.calls.some(path=>path.includes('/otp/')));
});

test('guest reward and unresolved member spin take priority over voucher links',async()=>{
  const guest=await launch('?view=vouchers&sales=OTHER',{guest:true});
  assert.equal(guest.screen(),'wheel');
  await guest.otp();
  assert.equal(guest.screen(),'success');
  assert.ok(guest.calls.includes('/api/auth/otp/verify'));
  assert.ok(!guest.calls.includes('vouchers-verified'));
  const retry=await launch('?view=vouchers',{signedIn:true,retry:true});
  assert.equal(retry.screen(),'wheel');
  assert.equal(retry.localStorage.getItem('club_spin:member'),'retry-key');
  assert.deepEqual(retry.calls,['/api/auth/config','/api/wheel/prizes','/api/auth/me']);
});

const paidProfile = { ...user, introAvailable:false, spinTickets:2, purchaseTickets:2 };
const paidReward = (n:number) => ({ reward:{prize:purchase},remainingTickets:n,
  introAvailable:false, purchaseTickets:n, legacyTickets:0 });
const memberLink = '?view=wheel&sales=EVO01';

test('H5 shows the restored member, masked phone, pool and cost, then switches without a draw', async () => {
  const p=await launch(memberLink,{signedIn:true,profile:paidProfile,prizes:menus});
  const {el}=p;
  assert.equal(el('wheelAccount').hidden,false);
  assert.equal(el('wheelMember').textContent,'EXAMPLE');
  assert.equal(el('wheelPhone').textContent,'•••• 0100');
  assert.equal(el('poolName').textContent,'Roda pembelian');
  assert.equal(el('ticketCount').textContent,'2');
  assert.match(el('spinBtn').textContent,/1.*pembelian/i);
  p.language('zh');
  assert.match(el('spinBtn').textContent,/1 次购买/);
  assert.equal(el('poolName').textContent,'购买奖池');
  assert.equal(el('wheelMember').textContent,'EXAMPLE');
  el('wheelSwitchBtn').onclick();
  assert.equal(p.screen(),'auth');
  assert.equal(p.localStorage.getItem('tgg_user_token'),undefined);
  assert.equal(el('wheelAccount').hidden,true);
  assert.equal(el('wheelMember').textContent,'');
  assert.equal(el('wheelPhone').textContent,'');
  assert.equal(el('ticketCount').textContent,'1');
  assert.ok(!p.calls.some(path=>path.endsWith('spin')));
  await p.otp();
  assert.equal(p.requests.find(r=>r.path.endsWith('/otp/send')).body.salesCode,'EVO01');
});

test('H5 two purchase chances require a separate Spin again action, even after a language or voucher change',async()=>{
  let n=2;
  const p=await launch(memberLink,{signedIn:true,profile:paidProfile,prizes:menus,spin:async()=>paidReward(--n)});
  const {el}=p;
  const original=el('spinBtn');
  await Promise.all([original.onclick(),original.onclick()]);
  assert.equal(n,1);
  await original.onclick();
  assert.equal(n,1,'the original spin target must never pay for the next draw');
  assert.equal(original.hidden,true);
  assert.equal(el('ticketCount').textContent,'1');
  assert.ok(el('drawResult').textContent.includes('RM 2.00'));
  assert.equal(el('spinAgainBtn').hidden,false);
  await el('spinAgainBtn').onclick();
  assert.equal(n,1,'guard a trailing tap');
  p.releaseGuard();
  for (const [lang,label] of [['ms','Putar lagi'],['zh','再抽一次'],['en','Spin again']]) {
    p.language(lang);
    assert.match(el('spinAgainBtn').textContent,new RegExp(label));
    assert.match(el('spinAgainBtn').textContent,/1/);
  }
  el('resultVouchers').onclick();
  assert.equal(p.screen(),'vouchers');
  el('voucherBack').onclick();
  await original.onclick();
  assert.equal(n,1);
  await Promise.all([el('spinAgainBtn').onclick(),el('spinAgainBtn').onclick()]);
  assert.equal(n,0);
  assert.equal(el('ticketCount').textContent,'0');
  assert.equal(el('spinAgainBtn').hidden,true);
  assert.equal(el('spinBtn').disabled,true);
  assert.equal(el('resultVouchers').hidden,false);
  const keys=p.requests.filter(r=>r.path==='/api/wheel/spin').map(r=>r.headers['Idempotency-Key']);
  assert.equal(new Set(keys).size,2);
});

test('H5 preview changes the pool without rearming the first button, even after a restored result',async()=>{
  for (const retry of [false,true]) {
    const p=await launch(memberLink,{signedIn:true,retry,profile:paidProfile,prizes:menus});
    const {el}=p;
    await el('spinBtn').onclick();
    assert.equal(el('nextWheelBtn').hidden,false);
    assert.equal(el('spinAgainBtn').hidden,true);
    el('nextWheelBtn').onclick();
    assert.equal(el('poolName').textContent,'Roda alu-aluan');
    await el('spinAgainBtn').onclick();
    p.releaseGuard();
    await el('spinBtn').onclick();
    assert.equal(p.calls.filter(x=>x.endsWith('/spin')).length,1);
    assert.equal(el('spinAgainBtn').hidden,false);
    assert.match(el('spinAgainBtn').textContent,/alu-aluan/i);
    p.localStorage.setItem('tgg_user_token','different');
    el('window').onstorage();
    assert.equal(el('wheelPhone').textContent,'');
    assert.equal(el('spinAgainBtn').hidden,true);
    await el('spinAgainBtn').onclick();
    assert.equal(p.calls.filter(x=>x.endsWith('/spin')).length,1);
  }
});

test('H5 repeat choice survives same-tab restoration but does not transfer to a different account or guest',async()=>{
  for(const [signedIn,id,repeat] of [[true,'member',true],[true,'new-member',false],[false,'member',false]] as const){
    const p=await launch(memberLink,{signedIn,previousMember:'member',profile:{...paidProfile,id},prizes:menus});
    assert.equal(p.el('spinAgainBtn').hidden,!repeat);
    assert.equal(p.el('spinBtn').hidden,repeat);
    assert.equal(p.el('wheelAccount').hidden,!signedIn);
    assert.ok(!p.calls.some(path=>path.endsWith('spin')));
  }
});

test('H5 loss of a repeat reply only retries the unresolved key, never a third purchase',async()=>{
  let count=0;
  const p=await launch(memberLink,{signedIn:true,profile:paidProfile,prizes:menus,spin:async()=>{
    if(++count===2) throw new TypeError('offline');
    return paidReward(count===1?1:0);
  }});
  await p.el('spinBtn').onclick();
  assert.equal(p.sessionStorage.getItem('evo_last_draw_member'),'member');
  p.releaseGuard();
  await p.el('spinAgainBtn').onclick();
  assert.equal(p.el('spinAgainBtn').hidden,true);
  assert.equal(p.el('spinBtn').textContent,'Sambung putaran terakhir');
  await p.el('spinBtn').onclick();
  const keys=p.requests.filter(r=>r.path==='/api/wheel/spin').map(r=>r.headers['Idempotency-Key']);
  assert.equal(keys.length,3);
  assert.notEqual(keys[0],keys[1]);
  assert.equal(keys[1],keys[2]);
  assert.equal(p.el('ticketCount').textContent,'0');
  assert.equal(p.el('spinAgainBtn').hidden,true);
});

function motionClock(){
  let time=0,id=0,frame:Function|undefined;
  const timers=new Map<number,{at:number,fn:Function}>();
  const angles:number[]=[];
  return {
    now:()=>time,angles,failPaint:false,
    slice(angle:number){if(this.failPaint)throw Error('canvas unavailable');angles.push(angle);},
    timer(fn:Function,ms:number){timers.set(++id,{at:time+ms,fn});return id;},
    clear(key:number){timers.delete(key);},
    frame(fn:Function){frame=fn;return 1;},
    cancel(){frame=undefined;},
    tick(ms:number){
      time+=ms;
      for(const [key,timer] of timers)if(timer.at<=time){timers.delete(key);timer.fn();}
      const callback=frame;frame=undefined;callback?.(time);
    },
  };
}

const flushDraw=()=>new Promise<void>(resolve=>setImmediate(resolve));
const quietMenus={...menus,prizes:[{...welcome,id:'other'},welcome],purchasePrizes:[{...purchase,id:'other-paid'},purchase]};
for(const [locale,progress,result] of [
  ['ms','Cabutan sedang berlangsung…','Hasil cabutan'],
  ['zh','正在抽奖…','抽奖结果'],
  ['en','Drawing your prize…','Draw result'],
]){
  test('quiet wheel announces once and shows the selected slice for guest/member, H5/Mini App in '+locale,async()=>{
    for(const telegram of [false,true])for(const member of [false,true]){
      const clock=motionClock();
      const p=await launch(memberLink,{clock,telegram,signedIn:member&&!telegram,profile:paidProfile,
        login:member?async()=>structuredClone(linked):undefined,prizes:quietMenus,spin:async()=>paidReward(1)});
      p.language(locale);
      const {el}=p,changes:string[]=[];
      const status=el('drawResult');
      let current=status.textContent;
      Object.defineProperty(status,'textContent',{get:()=>current,set:value=>{current=value;if(value)changes.push(value);}});
      clock.angles.length=0;
      const run=el('spinBtn').onclick();
      await flushDraw();
      assert.equal(status.textContent,progress);
      assert.equal(el('spinBtn').disabled,true);
      await el('spinBtn').onclick();
      await el('spinAgainBtn').onclick();
      clock.tick(999);await flushDraw();
      assert.deepEqual(changes,[progress]);
      assert.equal(clock.angles.length,0);
      clock.tick(1);await run;
      assert.equal(changes.length,2);
      assert.ok(current.startsWith(result)&&current.includes(member?'RM 2.00':'RM 1.00'));
      assert.equal(p.calls.filter(x=>x.endsWith('spin')).length,1);
      assert.equal(clock.angles.length,2,'only one final paint of the two slices');
      assert.ok(Math.abs(clock.angles[1]-Math.PI)<1e-7,'second slice centered under pointer');
      if(!member){
        assert.equal(el('pendingClaimCard').hidden,false);
        assert.ok(el('pendingClaimText').textContent.includes('30'));
        assert.ok(!el('pendingClaimText').textContent.includes('RM'));
      }
      p.releaseGuard();
      assert.equal(changes.length,2);
    }
  });
}

test('standard motion still uses 2200ms and ends on the awarded slice',async()=>{
  const clock=motionClock();
  const {el}=await launch('?sales=DEMO1',{prizes:quietMenus,reduced:false,clock});
  const run=el('spinBtn').onclick();await flushDraw();
  clock.tick(500);const first=clock.angles.at(-1);
  clock.tick(1699);await flushDraw();
  assert.notEqual(clock.angles.at(-1),first);
  assert.equal(el('spinBtn').disabled,true);
  assert.equal(el('pendingClaimCard').hidden,true);
  clock.tick(1);await run;
  assert.equal(el('pendingClaimCard').hidden,false);
  assert.match(el('pendingClaimText').textContent,/RM 1.00/);
  assert.ok(Math.abs(clock.angles.at(-1)!-Math.PI)<1e-7);
});

test('background, failed paint and missing animation frames release the wheel with a receipt',async()=>{
  for(const mode of ['quiet-hide','hide','error','quiet-error','lost-frame','pagehide']){
    const clock=motionClock();
    const {el,calls}=await launch(memberLink,{signedIn:true,profile:paidProfile,prizes:quietMenus,
      spin:async()=>paidReward(1),clock,reduced:mode.startsWith('quiet')});
    const run=el('spinBtn').onclick();await flushDraw();
    if(mode.endsWith('hide')&&mode!=='pagehide'){
      el('document').hidden=true;el('document').onvisibilitychange();
    }else if(mode==='pagehide')el('window').onpagehide();
    else if(mode.endsWith('error')){clock.failPaint=true;clock.tick(1000);}
    else clock.tick(2500);
    await run;
    assert.match(el('drawResult').textContent,/RM 2.00/);
    assert.equal(el('ticketCount').textContent,'1');
    assert.equal(el('resultVouchers').disabled,false);
    assert.equal(calls.filter(x=>x.endsWith('spin')).length,1);
    clock.tick(8500);
    assert.match(el('drawResult').textContent,/RM 2.00/);
  }
});

test('quiet wheel counts request time, drops late feedback across sessions and preserves offline recovery',async()=>{
  for(const mode of ['slow','offline','switch']){
    const clock=motionClock();
    let calls=0,resolve!:(v:object)=>void,reject!:(e:Error)=>void;
    const reply=new Promise<object>((yes,no)=>{resolve=yes;reject=no;});
    const p=await launch(memberLink,{signedIn:true,profile:paidProfile,prizes:quietMenus,clock,
      spin:async()=>++calls===1?reply:paidReward(1)});
    const {el}=p;
    const run=el('spinBtn').onclick();await flushDraw();
    clock.tick(mode==='offline'?8000:900);
    if(mode==='offline'){
      assert.match(el('drawResult').textContent,/Menunggu/);
      reject(new TypeError('offline'));await run;
      assert.equal(el('drawResult').textContent,'');
      assert.equal(el('spinBtn').disabled,false);
      assert.match(el('spinBtn').textContent,/Sambung/);
      await el('spinBtn').onclick();
      const draws=p.requests.filter(r=>r.path.endsWith('/spin'));
      assert.equal(draws.length,2);
      assert.equal(draws[0].headers['Idempotency-Key'],draws[1].headers['Idempotency-Key']);
      assert.match(el('drawResult').textContent,/RM 2.00/);
    }else{
      resolve(paidReward(1));await flushDraw();
      if(mode==='switch'){p.localStorage.setItem('tgg_user_token','another');el('window').onstorage();}
      clock.tick(119);await flushDraw();assert.doesNotMatch(el('drawResult').textContent,/RM/);
      clock.tick(1);await run;
      assert.equal(el('drawResult').textContent.includes('RM'),mode==='slow');
    }
  }
});
