import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test, {type TestContext} from 'node:test';
import {runInNewContext} from 'node:vm';
import {createSalesmanFlow, salesmanErrorText} from '../../web/public/js/salesman-flow.js';

// Run both UI modules together. The only API is a local fixture function.
const source = async (name:string) => (await readFile(new URL('../../web/public/js/'+name+'.js',import.meta.url),'utf8'))
  .replace(/^import .+$/gm,'').replace(/^export /gm,'');
const pageSource = 'const {setupCheckout,formatClubTime}=(()=>{'+await source('redemptions')+
  '\nreturn {setupCheckout,formatClubTime};})();\n'+await source('salesman')+'\ncheckout';
const settle = () => new Promise<void>(resolve=>setImmediate(resolve));
const submit = {preventDefault(){}};
const empty = {total:0,discount:0,rows:[]};
const account = (code:string)=>({token:code,salesman:{id:'seller-'+code,name:'Demo',code}});
const lock = {id:'use_'+'a'.repeat(24),member_code:'DEMO',phone_tail:'0000',
  now:100,expires_at:220,discount_cents:200,min_spend_cents:0,min_units:1,stackable:0};
const receipt = {id:lock.id,member_code:lock.member_code,sale_reference:'INV-DEMO',
  purchase_quantity:2,amount_cents:5100,discount_cents:200,stacked:0};
const qr = {rawValue:'EVO1:'+'b'.repeat(32)};

function page(t:TestContext) {
  const nodes = new Map<string,any>();
  const controls:Record<string,string[]> = {lockForm:['useMember','usePin'],
    useForm:['useInvoice','useQty','useAmount','useStack','useCheck'],usesSearch:['usesInvoice','usesFilter']};
  const get = (id:string) => {
    if (!nodes.has(id)) nodes.set(id,{
      textContent:'',value:'',checked:false,classList:{toggle(){}},children:[] as any[],
      addEventListener(this:any,name:string,fn:Function){this['on'+name]=fn;},
      replaceChildren(...children:any[]){this.children=children;},
      append(child:any){this.children.push(child);},
      reset(){for(const key of controls[id]??[]) Object.assign(get(key),{value:'',checked:false});},
      get valueAsNumber(){return Number(this.value);},
    });
    return nodes.get(id);
  };
  get('scanPreview').hidden=get('useForm').hidden=true;
  get('scanPreview').play=async()=>{};
  const document = Object.assign(new EventTarget(),{getElementById:get,querySelectorAll:()=>[],hidden:false});
  const prompts:string[]=[], unexpected:string[]=[], history:string[]=[], previews:string[]=[], invoices:string[]=[];
  const outcome=Promise.withResolvers<object>();
  const options={
    passwordConfigured:true,
    login:(code:string):object=>account(code),preview:():object=>({lock}),
    grant:(_body:unknown,_headers:unknown):object=>{ throw Error('Unexpected simulated grant'); },
    detect:():object=>[{rawValue:'unrelated'},qr],stops:0,allowLogout:false,
  };
  function confirm(message:string){
    prompts.push(message);
    return !message.includes('退出')||options.allowLogout;
  }
  class BarcodeDetector {detect(){return options.detect();}}
  const window = Object.assign(new EventTarget(),{confirm,BarcodeDetector});
  const navigator = {mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop(){options.stops++;}}]})}};
  function apiRequest(path:string,{body,token,method,headers}:any) {
    if(path==='/api/salesman/login') return options.login(body.code);
    if(method==='POST' && path==='/api/salesman/customer') return {customer:{memberCode:body.memberCode,maskedPhone:'*******0000'}};
    if(method==='POST' && path==='/api/salesman/grants') return options.grant(body,headers);
    if(path==='/api/salesman/me') return {salesman:{...account(token).salesman,passwordConfigured:options.passwordConfigured}};
    if(!method && path.startsWith('/api/salesman/grants?')) return {grants:[],total:0};
    if(!method && path.startsWith('/api/salesman/redemptions?')) {history.push(token);return empty;}
    if(method==='POST' && path==='/api/salesman/redemptions/lock'){
      previews.push(body.code);
      return options.preview();
    }
    if(method==='POST' && path==='/api/salesman/redemptions/'+lock.id+'/confirm'){
      invoices.push(body.saleReference);
      return outcome.promise;
    }
    unexpected.push(path);
    throw Error('Unexpected fixture call');
  }
  t.after(()=>{
    assert.deepEqual(unexpected,[]);
    assert.ok(invoices.length<=1,'never resubmit a confirmation');
  });
  const context = {createStaffPage:()=>({start(){},end(){}}),createSalesmanFlow,salesmanErrorText,apiRequest,document,window,URLSearchParams,confirm,navigator,BarcodeDetector,
    performance:{now:()=>0},clearInterval(){},setInterval:()=>1};
  const checkout=runInNewContext(pageSource,context);
  const login=(code='FIRST')=>{
    get('code').value=code;
    return get('loginForm').onsubmit({...submit,submitter:get('loginButton')});
  };
  const manual=async()=>{
    get('useMember').value='DEMO';
    get('usePin').value='000000';
    get('lockForm').onsubmit(submit);
    await settle();
    assert.deepEqual(previews,['000000']);
    assert.equal(get('usePin').value,'');
  };
  const submitInvoice=()=>{
    assert.equal(get('useForm').hidden,false);
    get('useInvoice').value=' inv-demo ';
    get('useQty').value='2';
    get('useAmount').value='51.00';
    get('useCheck').checked=true;
    const result=get('useForm').onsubmit(submit);
    assert.deepEqual(invoices,['INV-DEMO']);
    return result;
  };
  const canLeave=()=>window.dispatchEvent(new Event('beforeunload',{cancelable:true}));
  const navigateBack=()=>{
    for(const event of ['pagehide','pageshow'])window.dispatchEvent(Object.assign(new Event(event),{persisted:true}));
  };
  return {get,login,checkout,navigateBack,document,options,prompts,history,previews,manual,submitInvoice,outcome,canLeave};
}

test('without a password the grant stays disabled after lookup, including a programmatic submit',async t=>{
  const {get,login,options}=page(t);
  options.passwordConfigured=false;
  let attempts=0;
  options.grant=()=>{attempts++;return {};};
  await login();
  get('memberCode').value='DEMO';
  await get('lookupForm').onsubmit(submit);
  assert.match(get('customer').textContent,/DEMO/);
  assert.equal(get('grantBtn').disabled,true);
  assert.equal(get('purchaseFields').disabled,true);
  assert.match(get('grantStatus').textContent,/请联系管理员设置备用密码后再发放/);
  get('saleReference').value='DEMO-101';
  get('purchaseQuantity').value='1';
  get('confirmed').checked=true;
  await get('grantForm').onsubmit(submit);
  assert.equal(attempts,0);
});

test('a mismatched grant never unlocks the next invoice or reports success until the original receipt is confirmed',async t=>{
  const {get,login,options,canLeave}=page(t);
  await login();
  const calls:any[]=[];
  options.grant=(body:any,headers:any)=>{
    calls.push({body,headers});
    return {grant:{...body,id:'g1',salesmanId:'seller-FIRST',tickets:1,
      saleReference:calls.length===1?'INV-OTHER':body.saleReference},replayed:calls.length>1};
  };
  get('memberCode').value='DEMO';
  await get('lookupForm').onsubmit(submit);
  get('saleReference').value=' inv-001 ';
  get('purchaseQuantity').value='2';
  get('confirmed').checked=true;
  await get('grantForm').onsubmit(submit);
  assert.equal(calls.length,1);
  assert.equal(get('receipt').textContent,'');
  assert.equal(get('nextPurchaseBtn').hidden,true);
  assert.equal(get('purchaseFields').disabled,true);
  assert.equal(get('grantBtn').disabled,false);
  assert.equal(canLeave(),false);
  assert.match(get('grantStatus').textContent,/尚未确认.*用原单据编号重试/s);
  assert.doesNotMatch(get('grantStatus').textContent,/INV-OTHER|已发放/);
  assert.doesNotMatch(get('status').textContent,/尚未确认|INV-OTHER|已发放/);
  await get('grantForm').onsubmit(submit);
  assert.equal(calls.length,2);
  assert.equal(calls[1].body.saleReference,'INV-001');
  assert.ok(calls[0].headers['Idempotency-Key']);
  assert.deepEqual(calls[0],calls[1]);
  assert.equal(get('nextPurchaseBtn').hidden,false);
  assert.match(get('grantStatus').textContent,/已发放 1 次/);
  assert.match(get('receipt').textContent,/单据编号 INV-001[\s\S]+发放编号 g1/);
  assert.equal(canLeave(),true);
});

test('pagehide clears old seller status and pagination on history navigation', async t=>{
  const {get,login,navigateBack}=page(t);
  await login();
  assert.equal(get('dashboard').hidden,false);
  assert.match(get('status').textContent,/登录成功/);
  navigateBack();
  assert.equal(get('dashboard').hidden,true);
  assert.doesNotMatch(get('status').textContent,/登录成功/);
  assert.equal(get('pageLabel').textContent,'');
});

test('leaving during login allows immediate sign-in on return, even before the old login replies',async t=>{
  const {get,login,navigateBack,options}=page(t);
  const loginReply=Promise.withResolvers<object>();
  const next=Promise.withResolvers<object>();
  options.login=code=>code==='FIRST'?loginReply.promise:next.promise;
  const first=login();
  assert.equal(get('loginButton').disabled,true);
  navigateBack();
  assert.equal(get('loginButton').disabled,false);
  const second=login('NEXT');
  loginReply.resolve(account('FIRST'));
  await first;
  assert.equal(get('loginButton').disabled,true);
  assert.equal(get('dashboard').hidden,true);
  next.resolve(account('NEXT'));
  await second;
  assert.equal(get('loginButton').disabled,false);
  assert.match(get('identity').textContent,/NEXT/);
});

test('synthetic QR scan stops its stream and preserves the invoice after a lost confirmation',async t=>{
  const {get,login,options,checkout,previews,submitInvoice,outcome,prompts,canLeave}=page(t);
  await login();
  assert.equal(canLeave(),true);
  await get('scanVoucher').onclick();
  assert.deepEqual(previews,[qr.rawValue]);
  assert.equal(options.stops,1);
  assert.equal(get('scanPreview').srcObject,null);
  assert.match(get('useDetails').textContent,/DEMO/);
  const pending=submitInvoice();
  assert.equal(canLeave(),false);
  assert.equal(get('useSubmit').disabled,true);
  assert.equal(checkout.pendingReference(),'INV-DEMO');
  outcome.reject(new TypeError('offline'));
  await pending;
  assert.equal(get('useSubmit').disabled,false);
  assert.equal(get('useFields').disabled,true);
  assert.equal(get('unlockBtn').disabled,true);
  assert.match(get('useStatus').textContent,/未确认.*INV-DEMO.*查询核销记录/);
  assert.match(get('useStatus').className,/unknown/);
  get('logoutBtn').onclick();
  assert.match(prompts.at(-1)!,/核销.*INV-DEMO/);
  assert.equal(get('dashboard').hidden,false);
  assert.equal(checkout.pendingReference(),'INV-DEMO');
  assert.equal(canLeave(),false);
  options.allowLogout=true;
  get('logoutBtn').onclick();
  assert.equal(checkout.pendingReference(),undefined);
  assert.equal(get('useInvoice').value,'');
  assert.equal(canLeave(),true);
});

test('pagehide forgets an unanswered invoice and its late receipt cannot reach another seller',async t=>{
  const {get,login,manual,submitInvoice,navigateBack,checkout,outcome,history,canLeave}=page(t);
  await login();
  await manual();
  const pending=submitInvoice();
  navigateBack();
  assert.equal(checkout.pendingReference(),undefined);
  assert.equal(get('useForm').hidden,true);
  assert.equal(get('useDetails').textContent,'');
  assert.equal(get('useStatus').textContent,'');
  assert.doesNotMatch(get('status').textContent,/INV-DEMO/);
  assert.match(get('status').textContent,/核销记录/);
  assert.equal(canLeave(),true);
  await login('NEXT');
  outcome.resolve({receipt});
  await pending;
  assert.deepEqual(history,['FIRST','NEXT']);
  assert.equal(get('useStatus').textContent,'');
  assert.match(get('identity').textContent,/NEXT/);
});

test('a late scanner result is ignored after visibility loss and a new seller login',async t=>{
  const {get,login,options,document,previews}=page(t);
  await login();
  const found=Promise.withResolvers<object>();
  options.detect=()=>found.promise;
  const scanning=get('scanVoucher').onclick();
  await settle();
  assert.ok(get('scanPreview').srcObject);
  document.hidden=true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(options.stops,1);
  assert.equal(get('scanPreview').hidden,true);
  document.hidden=false;
  get('logoutBtn').onclick();
  await login('NEXT');
  found.resolve([qr]);
  await scanning;
  assert.deepEqual(previews,[]);
  assert.equal(get('useForm').hidden,true);
});

test('a delayed preview cannot populate another seller’s form after logout',async t=>{
  const {get,login,manual,options}=page(t);
  await login();
  const preview=Promise.withResolvers<object>();
  options.preview=()=>preview.promise;
  await manual();
  assert.equal(get('lockBtn').disabled,true);
  get('logoutBtn').onclick();
  await login('NEXT');
  preview.resolve({lock});
  await settle();
  assert.equal(get('useForm').hidden,true);
  assert.equal(get('useDetails').textContent,'');
  assert.equal(get('lockBtn').disabled,false);
});

for(const stale of [true,false]) {
  test(stale?'a late 401 cannot log the next seller out':'an active 401 clears the invoice and directs lookup',async t=>{
    const {get,login,manual,submitInvoice,outcome,options,checkout,canLeave}=page(t);
    await login();
    await manual();
    const pending=submitInvoice();
    if(stale){
      options.allowLogout=true;
      get('logoutBtn').onclick();
      await login('NEXT');
    }
    outcome.reject(Object.assign(Error('expired'),{status:401}));
    await pending;
    assert.equal(checkout.pendingReference(),undefined);
    assert.equal(canLeave(),true);
    assert.equal(get('dashboard').hidden,!stale);
    assert.doesNotMatch(get('status').textContent,/INV-DEMO/);
    if(stale) assert.match(get('identity').textContent,/NEXT/);
    else assert.match(get('status').textContent,/登录.*核销记录/);
  });
}

for(const matches of [false,true]) {
  test(matches?'matching receipt clears the pending invoice':'an unrelated receipt never reports success',async t=>{
    const {get,login,manual,submitInvoice,outcome,checkout,history,canLeave}=page(t);
    await login();
    await manual();
    const pending=submitInvoice();
    outcome.resolve({receipt:matches?receipt:{...receipt,sale_reference:'OTHER'}});
    await pending;
    assert.equal(checkout.pendingReference(),matches?undefined:'INV-DEMO');
    assert.equal(canLeave(),matches);
    assert.equal(get('useForm').hidden,matches);
    assert.equal(get('useSubmit').hidden,matches);
    assert.equal(get('unlockBtn').hidden,matches);
    assert.equal(get('lockBtn').hidden,!matches);
    assert.equal(history.length,matches?2:1);
    assert.match(get('useStatus').textContent,matches?/核销成功.*INV-DEMO.*49\.00/:/未确认.*INV-DEMO/);
    assert.doesNotMatch(get('useStatus').textContent,/OTHER/);
    assert.match(get('useStatus').className,matches?/success/:/unknown/);
  });
}

async function grantView(t:TestContext){
  const p=page(t),{get}=p;
  await p.login();
  get('memberCode').value='DEMO';
  await get('lookupForm').onsubmit(submit);
  get('saleReference').value='demo-order';
  get('purchaseQuantity').value='2';
  get('confirmed').checked=true;
  return p;
}

test('a duplicate has one local warning, never a receipt or an instruction to create a new reference',async t=>{
  const {get,options}=await grantView(t);
  const reply=Promise.withResolvers<object>();
  let calls=0;
  options.grant=()=>{calls++;return reply.promise;};
  const top=get('status').textContent;
  const pending=get('grantForm').onsubmit(submit);
  assert.match(get('grantStatus').textContent,/正在发放/);
  assert.match(get('grantStatus').className,/busy/);
  await get('grantForm').onsubmit(submit);
  assert.equal(calls,1);
  reply.reject(Object.assign(Error(),{code:'SALE_REFERENCE_EXISTS',status:409}));
  await pending;
  assert.match(get('grantStatus').textContent,/已发放过.*本次没有再发.*不要换单号重发/s);
  assert.match(get('grantStatus').className,/error/);
  assert.equal(get('status').textContent,top);
  assert.equal(get('receipt').textContent,'');
  assert.equal(get('purchaseFields').disabled,false);
  await get('refreshBtn').onclick();
  assert.match(get('grantStatus').textContent,/不要换单号重发/);
  get('logoutBtn').onclick();
  assert.doesNotMatch(get('grantStatus').textContent,/已发放/);
});

test('temporary numbers stay local and a reversed receipt resolves an uncertain grant without success',async t=>{
  const {get,options}=await grantView(t);
  let calls=0;
  options.grant=()=>{
    if(++calls===1)throw new TypeError('offline');
    throw Object.assign(Error(),{code:'GRANT_REVERSED',status:409});
  };
  get('saleReference').value=' tmp/001 ';
  await get('grantForm').onsubmit(submit);
  assert.equal(calls,0);
  assert.equal(get('grantStatus').textContent,'暂不支持临时单号发放，请使用正式单号');
  get('saleReference').value='INV-001';
  await get('grantForm').onsubmit(submit);
  assert.match(get('grantStatus').className,/unknown/);
  assert.equal(get('purchaseFields').disabled,true);
  await get('grantForm').onsubmit(submit);
  assert.equal(calls,2);
  assert.equal(get('grantStatus').textContent,'这笔发放已冲正，请联系管理员');
  assert.match(get('grantStatus').className,/error/);
  assert.equal(get('receipt').textContent,'');
  assert.equal(get('purchaseFields').disabled,false);
  assert.doesNotMatch(get('grantBtn').textContent,/重试/);
  assert.equal(get('nextPurchaseBtn').hidden,true);
});

test('lost grant and subsequent conflict stay uncertain, then only the matching receipt confirms success',async t=>{
  const {get,options}=await grantView(t);
  const requests:any[]=[];
  options.grant=(body:any,headers:any)=>{
    requests.push({body,headers});
    if(requests.length===1)throw new TypeError('offline');
    if(requests.length===2)throw Object.assign(Error(),{code:'SALE_REFERENCE_EXISTS',status:409});
    return {grant:{...body,id:'demo',salesmanId:'seller-FIRST',tickets:1},replayed:true};
  };
  for(let i=0;i<2;i++){
    await get('grantForm').onsubmit(submit);
    assert.match(get('grantStatus').className,/unknown/);
    assert.match(get('grantStatus').textContent,/尚未确认.*用原单据编号重试.*不要换单号/s);
    assert.doesNotMatch(get('grantStatus').textContent,/没有再发|发放成功/);
    assert.equal(get('purchaseFields').disabled,true);
    assert.equal(get('grantBtn').disabled,false);
  }
  await get('grantForm').onsubmit(submit);
  assert.equal(requests.length,3);
  assert.deepEqual(requests[0],requests[1]);
  assert.deepEqual(requests[1],requests[2]);
  assert.match(get('grantStatus').className,/success/);
  assert.match(get('grantStatus').textContent,/发放成功/);
  assert.equal(get('grantBtn').disabled,true);
  get('nextPurchaseBtn').onclick();
  assert.doesNotMatch(get('grantStatus').textContent,/发放成功/);
  assert.equal(get('receipt').textContent,'');
});

test('checkout and grant feedback remain independent, including a definite invoice rejection',async t=>{
  const {get,options,manual,submitInvoice,outcome}=await grantView(t);
  options.grant=()=>{throw Object.assign(Error(),{code:'QUOTA_EXCEEDED',status:409});};
  await get('grantForm').onsubmit(submit);
  assert.match(get('grantStatus').textContent,/额度不足/);
  assert.match(get('grantStatus').className,/error/);
  await manual();
  assert.match(get('useStatus').textContent,/已锁券.*尚未抵扣/);
  const confirmation=submitInvoice();
  assert.match(get('useStatus').className,/busy/);
  outcome.reject(Object.assign(Error(),{code:'INVOICE_CONFLICT',status:409}));
  await confirmation;
  assert.match(get('useStatus').className,/error/);
  assert.match(get('useStatus').textContent,/单据已抵扣/);
  assert.match(get('grantStatus').textContent,/额度不足/);
  assert.doesNotMatch(get('status').textContent,/额度不足|单据已抵扣/);
});

test('each action has one mounted live status, the static receipt is not a second announcer',async()=>{
  const html=await readFile(new URL('../../web/public/salesman.html',import.meta.url),'utf8');
  assert.match(html,/id="grantStatus"[^>]*role="status"[^>]*aria-atomic="true"[^>]*>[^<]*<\/div>\s*<button id="grantBtn"/);
  assert.match(html,/id="useStatus"[^>]*role="status"[^>]*aria-atomic="true"/);
  assert.match(html,/<p id="receipt"><\/p>/);
  assert.match(html,/form="lockForm"[^>]+id="lockBtn"/);
  assert.match(html,/form="useForm"[^>]+id="useSubmit"/);
});
