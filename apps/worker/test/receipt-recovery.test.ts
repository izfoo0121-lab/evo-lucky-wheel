import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

// Pure UI fixtures only. No fetch, Worker, database, QR scanner or real transaction.
const source = async (name:string) => (await readFile(new URL('../../web/public/js/'+name+'.js', import.meta.url),'utf8'))
  .replace(/^import .+$/gm,'').replace(/^export /gm,'');
const receipts = await source('redemptions');
const seller = await source('salesman');
const admin = await source('admin');
const api = await source('api');

function view() {
  const nodes = new Map<string, any>();
  function element() {
    return {
      value:'', textContent:'', children:[] as any[], classList:{toggle(){}}, reset(){},
      addEventListener(this:any,event:string,fn:Function){this['on'+event]=fn;},
      append(...children:any[]){this.children.push(...children);},
      replaceChildren(...children:any[]){this.children=children;},
    };
  }
  const get=(id:string)=>{
    if(!nodes.has(id))nodes.set(id,element());
    return nodes.get(id);
  };
  const context:any={
    createStaffPage:()=>({start(){},end(){}}),
    document:{getElementById:get,createElement:element,querySelectorAll:()=>[],addEventListener(){}},
    window:{addEventListener(){}}, URLSearchParams, clearInterval, setInterval:()=>0,
    performance:{now:()=>0},
  };
  return {get,context};
}

const row = (i:number)=>({
  id:'demo-'+i,sale_reference:'INV-'+String(i).padStart(4,'0'),member_code:'DEMO',salesman_code:'S1',
  created_at:Date.parse('2026-12-24T16:02:00Z')/1000, stacked:0, purchase_quantity:1,
  amount_cents:5100,discount_cents:200,review:'PENDING',review_version:0,
});

function ledger(owner=true, delayPage?:Promise<void>) {
  const {get,context}=view();
  const records=Array.from({length:26},(_,i)=>row(i+1));
  const list = async (path:string,options?:unknown)=>{
    assert.equal(options,undefined);
    const q=new URLSearchParams(path.split('?')[1]);
    const offset=Number(q.get('offset'));
    if(offset>0 && delayPage)await delayPage;
    const found=records.filter(r=>(!q.get('invoice') || r.sale_reference===q.get('invoice')!.toUpperCase())
      && (!q.get('review') || r.review===q.get('review'))
      && (!q.get('salesmanId') || r.salesman_code===q.get('salesmanId')));
    return {total:found.length,discount:found.reduce((sum,r)=>sum+r.discount_cents,0),rows:found.slice(offset,offset+25)};
  };
  const book=runInNewContext(receipts+'\nreceiptHistory',context)(list,owner,()=>assert.fail());
  return {get,book,records};
}

for(const owner of [true,false]){
  test((owner?'owner':'seller')+' pagination starts at the first row when the invoice changes',async()=>{
    const {get,book}=ledger(owner);
    await book.load();
    get('usesInvoice').value=' inv-0026 ';
    await get('usesNext').onclick();
    assert.match(get('usesTotal').textContent,/共 1 笔 · 抵扣 RM 2\.00 · 第 1 页/);
    assert.equal(get('usesRows').children[0].children[1].textContent,'INV-0026 / demo-26');
    assert.equal(get('usesPrev').disabled,true);
    assert.equal(get('usesNext').disabled,true);
  });
}

test('a shrinking pending list cannot strand the owner on an empty last page',async()=>{
  const {get,book,records}=ledger();
  get('usesFilter').value='PENDING';
  await book.load();
  await get('usesNext').onclick();
  assert.equal(get('usesRows').children.length,1);
  records.pop(); // the next read sees 25 items, no review request is made
  await book.load(25);
  assert.equal(get('usesRows').children.length,25);
  assert.match(get('usesTotal').textContent,/共 25 笔 · 抵扣 RM 50\.00 · 第 1 页/);
  records.length=0;
  await book.load(25);
  assert.match(get('usesTotal').textContent,/共 0 笔 · 抵扣 RM 0\.00 · 第 1 页/);
  assert.equal(get('usesPrev').disabled,true);
});

test('a second shrink during corrective pagination requests a new search, never an empty page 2',async()=>{
  const {get,context}=view();
  const counts=[51,51,51,26,25,25];
  const offsets:number[]=[];
  const book=runInNewContext(receipts+'\nreceiptHistory',context)(async(path:string)=>{
    const offset=Number(new URLSearchParams(path.split('?')[1]).get('offset'));
    offsets.push(offset);
    const total=counts.shift()!;
    return {total,discount:total*200,rows:Array.from({length:total},(_,i)=>row(i+1)).slice(offset,offset+25)};
  },true,()=>assert.fail());
  await book.load(); await get('usesNext').onclick(); await get('usesNext').onclick();
  assert.match(get('usesTotal').textContent,/第 3 页/);
  await book.load(50);
  assert.deepEqual(offsets,[0,25,50,50,25]);
  assert.match(get('usesTotal').textContent,/重新查询/);
  assert.equal(get('usesNext').disabled,true);
  assert.equal(get('usesPrev').disabled,true);
  await book.load();
  assert.equal(get('usesRows').children.length,25);
  assert.match(get('usesTotal').textContent,/第 1 页/);
});

test('a changed seller or review starts over and an old page cannot replace a newer result',async()=>{
  const delayed=Promise.withResolvers<void>();
  const {get,book,records}=ledger(true,delayed.promise);
  Object.assign(records[25]!,{salesman_code:'S2',review:'MATCHED',discount_cents:50});
  await book.load();
  const oldPage=get('usesNext').onclick();
  get('usesSeller').value='S2';
  await book.load(25);
  assert.match(get('usesTotal').textContent,/共 1 笔 · 抵扣 RM 0\.50 · 第 1 页/);
  get('usesFilter').value='PENDING';
  await book.load(25);
  delayed.resolve();
  await oldPage;
  assert.equal(get('usesRows').children.length,0);
  assert.match(get('usesTotal').textContent,/共 0 笔 · 抵扣 RM 0\.00 · 第 1 页/);
});

test('inconsistent full-page totals or missing monetary fields never display a receipt',async()=>{
  for(const page of [{discount:50,rows:[row(1)]},{discount:200,rows:[{...row(1),amount_cents:undefined}]}]){
    const {get,context}=view();
    const book=runInNewContext(receipts+'\nreceiptHistory',context)(async()=>({...page,total:1}),false,()=>assert.fail());
    await book.load();
    assert.match(get('usesTotal').textContent,/重新查询/);
    assert.equal(get('usesRows').children.length,0);
  }
});

test('the total must cover at least one cent per receipt outside the displayed page',async()=>{
  const {get,context}=view();
  const page={total:26,discount:5000,rows:Array.from({length:25},(_,i)=>row(i+1))};
  const book=runInNewContext(receipts+'\nreceiptHistory',context)(async()=>page,false,()=>assert.fail());
  await book.load();
  assert.match(get('usesTotal').textContent,/重新查询/);
  page.discount++;
  await book.load();
  assert.match(get('usesTotal').textContent,/共 26 笔 · 抵扣 RM 50\.01/);
});

test('grant and receipt dates refer to the same Malaysian day even on a UTC device',async()=>{
  const {context,get}=view();
  context.Date=class extends Date{
    toLocaleString(locale?:string,options?:Intl.DateTimeFormatOptions){
      return super.toLocaleString(locale,{timeZone:'UTC',...options});
    }
  };
  const grant={createdAt:row(1).created_at,saleReference:row(1).sale_reference,purchaseQuantity:1,tickets:1};
  context.setupPoolEditor=()=>()=>{};
  context.readGrants=async()=>({grants:[grant],total:1});
  const loadGrants=runInNewContext(
    'const {formatDateTime}=(()=>{'+api+';return {formatDateTime};})();'+
    'Object.assign(globalThis,(()=>{'+receipts+
    ';return {receiptHistory,formatClubTime};})());'+
    'const apiRequest=readGrants;\n'+admin+'\nloadGrants',context);
  await loadGrants();
  const timestamp=get('allGrantRows').children[0].children[0].textContent;
  const {book,get:history}=ledger();
  await book.load();
  assert.equal(timestamp,history('usesRows').children[0].children[0].textContent.split(' · ')[0]);
  assert.match(timestamp,/2026\/12\/25 00:02:00 MYT$/);
  assert.equal(get('allGrantRows').children[0].children[3].textContent,'INV-0001 / 1 条');
  const s=view();
  s.context.Date=context.Date;
  const salesman={name:'Sales',code:'S1',dailyLimit:10,remainingToday:9,dailyUsed:1,
    totalLimit:100,remainingTotal:91,totalUsed:9};
  s.context.createSalesmanFlow=()=>({state:{token:'demo',salesman},current:()=>1,isCurrent:()=>true,
    request:async(path:string)=>path==='/me'?{salesman}:{grants:[grant],total:1}});
  s.context.apiRequest=()=>assert.fail();
  const refresh=runInNewContext('const {formatClubTime,setupCheckout}=(()=>{'+receipts+
    ';return {formatClubTime,setupCheckout};})();\n'+seller+'\nrefresh',s.context);
  await refresh(0);
  assert.equal(s.get('grantRows').children[0].children[0].textContent,timestamp+' / INV-0001');
  assert.match(s.get('quota').textContent,/MYT/);
  grant.createdAt=Date.parse('2026-12-24T15:59:59Z')/1000;
  await refresh(0);
  assert.match(s.get('grantRows').children[0].children[0].textContent,/2026\/12\/24 23:59:59 MYT/);
  Object.assign(grant,{reversedAt:grant.createdAt,reversal:{createdAt:grant.createdAt}});
  await loadGrants();
  await refresh(0);
  assert.equal(get('allGrantRows').children[0].children[4].textContent,'1 次 / 已冲正');
  assert.equal(s.get('grantRows').children[0].children[3].textContent,'已冲正');
});

function sellerSession(invoice:string, grant='',telegram=false){
  const {context,get}=view();
  const state:any={token:'synthetic',pending:grant?{body:{saleReference:grant}}:null};
  const prompts:string[]=[],notices:string[]=[];
  context.createStaffPage=()=>({telegram,start(){},end(text:string){notices.push(text);},
    ask(message:string){prompts.push(message);return true;}});
  let expired!:()=>void;
  context.window.confirm=(value:string)=>{prompts.push(value);return false;};
  context.createSalesmanFlow=()=>({state,logout(){state.token='';state.pending=null;}});
  context.apiRequest=()=>assert.fail('Unexpected network call');
  context.crypto={randomUUID:()=>'example'};
  context.formatClubTime=()=>assert.fail();
  context.fetch=()=>assert.fail();
  context.setupCheckout=(_:unknown,callback:()=>void)=>{
    expired=callback;
    return {pendingReference:()=>invoice,reset(){invoice='';}};
  };
  runInNewContext(seller,context);
  return {get,state,prompts,notices,expired,reference:()=>invoice};
}

test('Telegram session expiry preserves pending references once, warns even on a clean session and never resubmits',()=>{
  for(const invoice of ['','INV-01']) for (const grant of ['','GRANT-02']){
    const f=sellerSession(invoice,grant,true);
    f.expired();
    assert.equal(f.state.token,'');
    assert.equal(f.state.pending,null);
    assert.equal(f.reference(),'');
    assert.equal(f.prompts.length,0);
    assert.equal(f.notices.length,1);
    const notice=f.notices[0]!;
    assert.match(notice,/过期.*Telegram/);
    assert.match(notice,/先查核销记录和发放记录，切勿重复发放或抵扣/);
    assert.equal(/核销.*INV-01/.test(notice),!!invoice);
    assert.equal(/发放.*GRANT-02/.test(notice),!!grant);
    assert.doesNotMatch(notice,/undefined|synthetic/);
  }
});

test('Telegram manual exit stays short unless a transaction remains unconfirmed',async()=>{
  const clean=sellerSession('','',true);
  await clean.get('logoutBtn').onclick();
  assert.deepEqual(clean.notices,['已退出。']);
  assert.equal(clean.prompts.length,0);
  const pending=sellerSession('INV-01','GRANT-02',true);
  await pending.get('logoutBtn').onclick();
  assert.equal(pending.prompts.length,1);
  assert.match(pending.notices[0]!,/已退出。.*INV-01.*GRANT-02/s);
});

test('cancelling logout preserves an uncertain receipt, including a simultaneous pending grant',()=>{
  for(const grant of ['', 'GRANT-02']){
    const f=sellerSession('INV-01',grant);
    f.get('logoutBtn').onclick();
    assert.equal(f.prompts.length,1);
    assert.match(f.prompts[0],/核销.*INV-01/);
    if(grant)assert.match(f.prompts[0],/GRANT-02/);
    assert.equal(f.reference(),'INV-01');
    assert.ok(f.state.token);
  }
});

test('expired seller session clears the receipt and shows a lookup hint without exposing an invoice',()=>{
  const f=sellerSession('INV-PRIVATE');
  f.expired();
  assert.equal(f.state.token,'');
  assert.equal(f.reference(),'');
  assert.match(f.get('status').textContent,/登录.*核销记录/);
  assert.match(f.get('status').textContent,/正式 AutoCount 单据编号.*发放记录.*勿另/);
  assert.doesNotMatch(f.get('status').textContent,/临时/);
  assert.doesNotMatch(f.get('status').textContent,/INV-PRIVATE/);
  assert.equal(f.prompts.length,0);
});

test('ordinary seller logout has no unnecessary confirmation',()=>{
  const f=sellerSession('');
  f.get('logoutBtn').onclick();
  assert.equal(f.prompts.length,0);
  assert.equal(f.state.token,'');
});

test('seller enters a formal AutoCount reference and edits invalidate confirmation',async()=>{
  const html=await readFile(new URL('../../web/public/salesman.html',import.meta.url),'utf8');
  assert.match(html,/for="saleReference">正式 AutoCount 单据编号/);
  assert.doesNotMatch(html+seller,/temporaryBtn|临时编号/);
  const f=sellerSession('');
  f.get('confirmed').checked=true;
  f.get('saleReference').oninput();
  assert.equal(f.get('confirmed').checked,false);
});

// Supply a fixed local display model. No form confirmation or request transport exists.
async function displayPreview(overrides:Record<string,unknown>){
  const {context,get}=view();
  const lock={id:'use_'+'a'.repeat(24),member_code:'DEMO',phone_tail:'0000',
    now:100,expires_at:220,discount_cents:200,min_spend_cents:0,min_units:1,stackable:0,...overrides};
  const checkout=runInNewContext(receipts+'\nsetupCheckout',context)(async()=>({lock}),()=>assert.fail());
  get('useMember').value=' demo ';
  get('lockForm').onsubmit({preventDefault(){}});
  await new Promise<void>(r=>setImmediate(r));
  return {get,checkout};
}

test('manual voucher preview never accepts a different member or treats truncated terms as a legacy coupon',async()=>{
  for (const patch of [{member_code:'OTHER'},{phone_tail:'unknown'},{min_spend_cents:undefined},
      {min_units:undefined,stackable:undefined},{min_units:null,stackable:1},{stackable:undefined}]){
    const {get}=await displayPreview(patch);
    assert.equal(get('useForm').hidden,true,JSON.stringify(patch));
    assert.equal(get('useDetails').textContent,'');
  }
});

test('valid historical and current preview models retain their separate conditions',async()=>{
  const current=await displayPreview({min_units:2,min_spend_cents:5100});
  assert.match(current.get('useDetails').textContent,/至少 2 条 · 不可叠加普通折扣/);
  assert.equal(current.get('useAmount').min,'51.00');
  const legacy=await displayPreview({min_units:null,stackable:null});
  assert.match(legacy.get('useDetails').textContent,/旧券，请核实原条款/);
  assert.equal(legacy.get('useAmount').min,'2.00');
});
