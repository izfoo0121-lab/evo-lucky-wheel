import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const base = new URL('../../web/public/js/', import.meta.url);
const app = await readFile(new URL('app.js', base), 'utf8');
const customer = await import(new URL('customer-flow.js', base).href);
const sales = await import(new URL('sales-attribution.js', base).href);
const i18n = await readFile(new URL('customer-i18n.js', base), 'utf8');
const user = { id:'member', referralCode:'EXAMPLE', phoneE164:'+14155550100', spinTickets:1 };

// Run the page handlers with the real flow, URL parsing and storage boundaries.
// No Telegram, network, SMS, graphics or timer services are needed for entry.
async function launch(search:string, options:{
  telegram?:boolean,signedIn?:boolean,retry?:boolean,guest?:boolean,otpResult?:object,
  reloadPreview?:()=>Promise<object>,expiredSession?:boolean
}={}) {
  const storage = () => {
    const m = new Map<string,string>();
    return { getItem:(k:string)=>m.get(k), setItem:(k:string,v:string)=>m.set(k,v), removeItem:(k:string)=>m.delete(k) };
  };
  const localStorage=storage(),sessionStorage=storage();
  if (options.signedIn) localStorage.setItem('tgg_user_token','stored');
  if (options.retry) localStorage.setItem('club_spin:member','retry-key');
  if (options.guest) {
    localStorage.setItem('tgg_guest_claim_token','pending');
    localStorage.setItem('tgg_guest_sales','ORIGINAL');
  }
  const elements:Record<string,any>={};
  const el=(id:string):any=>elements[id]??={
    dataset:{},classList:{toggle(name:string,on:boolean){if(name==='hidden')el(id).hidden=on;},add(){},remove(){}},
    focus(){},prepend(){},querySelector:el,reset(){},setAttribute(){},
    addEventListener(event:string,fn:Function){this['on'+event]=fn;},
    // Run the real wheel renderer without a graphics backend.
    getContext(){return new Proxy({}, {get:()=>()=>({addColorStop(){},width:100})});},
  };
  const calls:string[]=[];
  const apiRequest=async (path:string,request:any={})=>{
    calls.push(path);
    switch (path) {
      case '/api/auth/config': return {};
      case '/api/wheel/prizes':
        if(options.reloadPreview && calls.includes('/api/auth/otp/verify')) return options.reloadPreview();
        return {prizes:[]};
      case '/api/auth/me':
        if(options.expiredSession) throw Object.assign(Error(),{status:401});
        return {user};
      case '/api/wheel/guest-status': return {salesCode:'ORIGINAL',expiresAt:Date.now()/1000+600};
      case '/api/auth/otp/send':
        assert.equal(request.body.salesCode,options.guest?'ORIGINAL':'EVO01');
        return {challengeId:'challenge'};
      case '/api/auth/otp/verify':
        assert.equal(request.body.guestClaimToken,options.guest?'pending':undefined);
        return {token:'verified',user,...options.otpResult};
      case '/api/auth/telegram/miniapp': return {token:'verified',user};
      default: throw Error(path);
    }
  };
  const ctx={
    ...customer,...sales,URLSearchParams,crypto,apiRequest,clearTimeout,setTimeout:()=>1,
    location:{search,hash:options.telegram?'#tgWebAppData=start_param%3Dsales_EVO01':''},
    window:Object.assign(el('window'),{localStorage,sessionStorage,scrollTo(){}}),
    NodeFilter:{SHOW_TEXT:4},Path2D:class {},
    document:{getElementById:el,querySelector:el,createElement:el,body:el('body'),addEventListener(){},
      documentElement:{},createTreeWalker:()=>({nextNode:()=>false})},
    createTurnstileController:()=>({init(){},changeLanguage(){},takeToken:()=>'',finishSubmission(){}}),
    createVouchers:({getToken}:any)=>({close(){},render(){},load(){calls.push('vouchers-'+getToken());}}),
    renderQrSvg(){},
  };
  await runInNewContext(i18n.replace(/^export /gm,'')+'\n'+app.replace(/^import .*$/gm,'').replace('void init();','init();'),ctx);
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
  return {screen:()=>el('.shell').dataset.screen,el,calls,otp,language,localStorage};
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
      telegram,otpResult:{previousGuestReward,user:{...user,purchaseTickets:1}},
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
    assert.equal(page.el('spinBtn').disabled,offline);
    assert.equal(page.el('wheelCanvas').hidden,offline);
    assert.equal(page.el('retryInitBtn').hidden,!offline);
    assert.match(page.el('pageStatus').textContent,/RM 2\.00/);
    assert.ok(!page.calls.some(path=>/\/(guest-spin|spin)$/.test(path)));
  }
});

test('a preview failure keeps the historical result visible until the session expires',async()=>{
  const previousGuestReward={prize:{id:'old',discountCents:200}};
  const page=await launch('?sales=EVO01&view=wheel',{
    otpResult:{previousGuestReward},reloadPreview:async()=>{throw Error('offline');},expiredSession:true,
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

test('Mini App ignores another H5 session, opening vouchers only after explicit login',async()=>{
  const page=await launch('?view=vouchers',{telegram:true,signedIn:true});
  assert.equal(page.screen(),'wheel');
  assert.deepEqual(page.calls,['/api/auth/config','/api/wheel/prizes']);
  page.el('tgLogin').onclick();
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(page.screen(),'vouchers');
  assert.equal(page.calls.at(-1),'vouchers-verified');
  assert.equal(page.localStorage.getItem('tgg_user_token'),'stored');
  const byPhone=await launch('?view=member',{telegram:true});
  await byPhone.otp();
  assert.equal(byPhone.screen(),'success');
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
