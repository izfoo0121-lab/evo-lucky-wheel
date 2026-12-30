import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { app } from '../src/index.ts';
import { createSalesman } from '../src/services/salesman.service.ts';
import { createGrant, updateAccess } from '../src/services/ticket-grants.service.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

const read = (file:string) => readFileSync(new URL('../../web/public/'+file, import.meta.url),'utf8');
const html = read('admin.html');
const source = read('js/api.js').replace(/^export /gm,'') + '\n' + read('js/admin.js').replace(/^import .+$/gm,'');
const grant = {
  id:'a/b ?#', saleReference:'INV-001', purchaseQuantity:3, memberCode:'MEMBER_A', maskedPhone:'*******1234',
  salesmanName:'<img src=x>', salesmanCode:'SELLER_A', tickets:1, createdAt:100, reversal:null, reconciliationStatus:'PENDING',
};
const other = {...grant, id:'other', saleReference:'INV-002'};
const audit = {reason:'会员编号有误',operator:'OPERATOR_A'};
const receipt = {grant:{...grant,reversal:{...audit,createdAt:200}}, remainingTickets:2, purchaseTickets:0};
const error = (status:number,code:string) => Response.json({error:{code}}, {status});
type Handler = (path:string, init:RequestInit) => Response | Promise<Response>;

async function page(key:string = crypto.randomUUID(), route?:Handler) {
  const nodes = new Map<string,any>();
  function element(tag:string) {
    return {
      tag, value:'', textContent:'', children:[] as any[], options:[], classList:{toggle(){}},
      set innerHTML(_:string) { assert.fail('unexpected HTML'); },
      addEventListener(this:any,type:string,handler:Function) { this['on'+type]=handler; },
      replaceChildren(...children:any[]) { this.children=children; },
      append(...children:any[]) { this.children.push(...children); },
      querySelectorAll(tag:string):any[] {
        return this.children.flatMap(child=>child.tag===tag ? [child] : child.querySelectorAll(tag));
      },
      focus(){}, scrollIntoView(){}, reset(){},
    };
  }
  function get(id:string) {
    assert.ok(html.includes('id="'+id+'"'), id);
    if (!nodes.has(id)) nodes.set(id,element(id));
    return nodes.get(id);
  }
  const posts:{path:string,init:RequestInit}[] = [], reads:string[] = [], prompts:string[] = [];
  const state = {
    confirm:true,
    list:()=>Response.json({grants:[grant,other,receipt.grant],total:60}),
    post: (()=>Response.json(receipt)) as Handler,
  };
  runInNewContext(source, {
    createStaffPage:()=>({start(){},end(){}}),
    document:{getElementById:get,createElement:element}, window:new EventTarget(), clearTimeout,
    setupPoolEditor:()=>()=>{}, receiptHistory:()=>({load(){},clear(){}}), formatClubTime:(n:number)=>'time-'+n,
    confirm:(message:string)=>{prompts.push(message);return state.confirm;},
    fetch:(path:string,init:RequestInit)=>{
      if (path==='/api/admin/salesmen') return Response.json({salesmen:[],totalVerified:0});
      if (path==='/api/auth/config') return Response.json({});
      if (init.method==='POST') {
        posts.push({path,init});
        return (route ?? state.post)(path,init);
      }
      reads.push(path);
      return route ? route(path,init) : state.list();
    },
  });
  async function login(value:string) {
    get('adminKey').value=value;
    get('loginForm').onsubmit({preventDefault(){},submitter:element('button')});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(get('dashboard').hidden,false);
  }
  await login(key);
  const rows = get('allGrantRows');
  const buttons = () => rows.querySelectorAll('button');
  const form=get('reversalForm'), reason=get('reversalReason'), operator=get('reversalOperator');
  const open = (i=0)=>{
    buttons()[i].onclick();
    assert.equal(reason.value,'');
    reason.value=' '+audit.reason+' ';
    operator.value=' '+audit.operator+' ';
  };
  const submit = () => form.onsubmit({preventDefault(){}});
  return {get,rows,buttons,form,reason,operator,open,submit,login,state,posts,reads,prompts,key};
}

test('history labels the action, renders hostile audit text literally and identifies the grant before confirmation', async()=>{
  const history=html.split('id="historyPanel"')[1].split('</section>')[0];
  assert.equal(history.match(/<th>/g)?.length,6);
  assert.match(history,/<form id="reversalForm"[^>]*hidden/);
  for (const id of ['reversalReason','reversalOperator']) {
    assert.ok(history.includes('for="'+id+'"'));
    assert.match(history,new RegExp('<textarea id="'+id+'"[^>]*required'));
  }
  assert.doesNotMatch(history,/maxlength/i);
  for (const text of ['1 次未使用购买机会','已使用则不会扣减','不可撤销','原单号不能重新发放','已用额度不退回']) assert.ok(history.includes(text));
  const s=await page();
  s.state.list=()=>Response.json({grants:[grant,{...other,reversal:{reason:'<b>错</b>',operator:'<script>',createdAt:201}}],total:2});
  await s.get('refreshGrantsBtn').onclick();
  const [active,done]=s.rows.children;
  assert.equal(active.children.length,6);
  assert.equal(active.children[1].textContent,'<img src=x> / SELLER_A');
  assert.match(done.children[4].textContent,/已冲正/);
  assert.equal(done.children[5].textContent,'time-201 · 原因：<b>错</b> · 操作人：<script>');
  assert.equal(s.buttons().length,1);
  const [button]=s.buttons();
  assert.equal(button.type,'button');
  assert.equal(button.textContent,'冲正');
  assert.match(button.ariaLabel,/INV-001/);
  s.open();
  assert.equal(s.form.hidden,false);
  for (const text of ['time-100',grant.salesmanName,grant.salesmanCode,grant.memberCode,grant.maskedPhone,grant.saleReference,'3 条'])
    assert.ok(s.get('reversalTarget').textContent.includes(text));
  s.state.confirm=false;
  await s.submit();
  for (const text of [grant.saleReference,grant.memberCode,audit.reason]) assert.ok(s.prompts[0].includes(text));
  assert.equal(s.posts.length,0);
  assert.equal(s.reason.value,' '+audit.reason+' ');
  assert.equal(s.operator.value,' '+audit.operator+' ');
  s.get('reversalCancel').onclick();
  assert.equal(s.form.hidden,true);
  assert.equal(s.reason.value,'');
});

test('trimmed Unicode limits and raw controls are checked before confirmation',async()=>{
  const s=await page();
  s.open();
  for (const [field,max] of [[s.reason,200],[s.operator,80]] as const) {
    const original=field.value;
    for (const value of ['','  ','😀'.repeat(max+1),'\t字','字\n','a\u0000b','a\u007fb','a\u0085b']) {
      field.value=value;
      await s.submit();
      assert.match(s.get('reversalStatus').textContent,/控制字符/);
    }
    field.value=original;
  }
  assert.equal(s.prompts.length,0);
  assert.equal(s.posts.length,0);
  const full={reason:'😀'.repeat(200),operator:'😀'.repeat(80)};
  s.reason.value=' '+full.reason;
  s.operator.value=full.operator+' ';
  s.state.post=()=>Response.json({...receipt,grant:{...grant,reversal:{...full,createdAt:200}}});
  await s.submit();
  assert.deepEqual(JSON.parse(String(s.posts[0].init.body)),full);
  assert.equal(s.form.hidden,true);
});

test('one confirmed POST survives double submit, another row, refresh, filter and paging, then reloads that view',async()=>{
  const s=await page();
  const pending=Promise.withResolvers<Response>();
  s.state.post=()=>pending.promise;
  s.open();
  const target=s.get('reversalTarget').textContent;
  const first=s.submit();
  assert.equal(s.get('reversalSubmit').disabled,true);
  assert.equal(s.get('reversalCancel').disabled,true);
  s.get('reversalCancel').onclick();
  s.buttons()[1].onclick();
  await s.submit();
  s.get('grantFilter').value='seller/1';
  for (const reload of [s.get('grantFilter').onchange,s.get('refreshGrantsBtn').onclick,s.get('grantNextBtn').onclick]) {
    await reload();
    assert.equal(s.buttons().length,2);
    for (const button of s.buttons()) assert.equal(button.disabled,true);
    s.buttons()[1].onclick();
    await s.submit();
    assert.equal(s.get('reversalTarget').textContent,target);
  }
  assert.equal(s.posts.length,1);
  assert.equal(s.prompts.length,1);
  const {path,init}=s.posts[0];
  assert.equal(path,'/api/admin/ticket-grants/a%2Fb%20%3F%23/reverse');
  assert.deepEqual({...init.headers},{'X-Admin-Key':s.key,'Content-Type':'application/json'});
  assert.deepEqual(JSON.parse(String(init.body)),audit);
  const last='/api/admin/ticket-grants?limit=25&offset=25&salesmanId=seller%2F1';
  assert.equal(s.reads.at(-1),last);
  s.state.list=()=>{throw new TypeError();};
  pending.resolve(Response.json(receipt));
  await first;
  assert.equal(s.reads.length,5);
  assert.equal(s.reads.at(-1),last);
  assert.equal(s.form.hidden,true);
  assert.match(s.get('grantsSummary').textContent,/加载失败/);
  assert.match(s.get('reversalResult').textContent,/INV-001 已冲正.*剩余 2 次/);
});

for (const [status,code,message] of [
  [400,'INVALID_GRANT_REVERSAL',/冲正原因.*操作人/],
  [409,'GRANT_TICKET_SPENT',/已使用.*未做任何扣减.*人工处理/],
  [409,'GRANT_ALREADY_REVERSED',/已冲正.*刷新/],
  [404,'GRANT_NOT_FOUND',/找不到.*刷新/],
  [403,'ADMIN_FORBIDDEN',/管理密钥/],
] as const) test('definite reversal response '+code,async()=>{
  const s=await page();
  s.state.post=()=>error(status,code);
  s.open();
  await s.submit();
  assert.equal(s.reason.readOnly,false);
  if (status===403) {
    assert.equal(s.get('dashboard').hidden,true);
    assert.equal(s.form.hidden,true);
    assert.equal(s.operator.value,'');
    assert.match(s.get('status').textContent,message);
  } else {
    assert.match(s.get('reversalStatus').textContent,message);
    assert.equal(s.get('reversalSubmit').disabled,false);
    assert.equal(s.buttons()[1].disabled,false);
  }
});

test('unknown outcomes lock the original request until replay or explicit close',async()=>{
  const s=await page();
  s.open();
  for (const respond of [
    ()=>{throw new TypeError();}, ()=>new Response('{'), ()=>error(503,'ADMIN_FORBIDDEN'),
    ()=>Response.json({error:{code:['GRANT_TICKET_SPENT']}},{status:409}),
    ()=>Response.json({...receipt,grant:{...receipt.grant,memberCode:'MEMBER_B'}}),
    ()=>Response.json({...receipt,remainingTickets:null}), ()=>Response.json({...receipt,grant:other}),
    ()=>Response.json({...receipt,grant:{...receipt.grant,id:'other'}}), ()=>new Response('',{status:409}),
  ]) {
    s.state.post=respond;
    await s.submit();
    assert.equal(s.reason.readOnly,true);
    assert.equal(s.operator.readOnly,true);
    assert.equal(s.reason.value,audit.reason);
    assert.equal(s.operator.value,audit.operator);
    assert.match(s.get('reversalStatus').textContent,/结果未知.*刷新.*核对/);
    assert.doesNotMatch(s.get('reversalStatus').textContent,/失败/);
    assert.equal(s.get('reversalSubmit').textContent,'用原内容重试');
    assert.equal(s.get('reversalSubmit').disabled,false);
    assert.equal(s.get('reversalCancel').disabled,false);
    await s.get('refreshGrantsBtn').onclick();
    s.buttons()[1].onclick();
    assert.match(s.get('reversalTarget').textContent,/INV-001/);
    assert.deepEqual(s.posts.at(-1),s.posts[0]);
    s.reason.value=s.operator.value='changed';
  }
  s.get('reversalCancel').onclick();
  assert.equal(s.form.hidden,true);
  assert.match(s.get('reversalResult').textContent,/INV-001.*刷新/);
  assert.equal(s.buttons()[1].disabled,false);
  s.open(1);
  assert.equal(s.operator.readOnly,false);
});

for (const logout of [true,false]) test('late POST cannot affect a new session after '+(logout?'logout':'key change'),async()=>{
  const s=await page();
  const pending=Promise.withResolvers<Response>();
  s.state.post=()=>pending.promise;
  s.open();
  const first=s.submit();
  if (logout) s.get('logoutBtn').onclick();
  await s.login(crypto.randomUUID());
  assert.equal(s.form.hidden,true);
  assert.equal(s.get('reversalTarget').textContent,'');
  assert.equal(s.reason.value,'');
  assert.equal(s.operator.value,'');
  s.open(1);
  pending.resolve(logout ? Response.json(receipt) : error(403,'ADMIN_FORBIDDEN'));
  await first;
  assert.equal(s.reads.length,2);
  assert.equal(s.form.hidden,false);
  assert.match(s.get('reversalTarget').textContent,/INV-002/);
  assert.equal(s.get('reversalResult').textContent,'');
  assert.equal(s.get('dashboard').hidden,false);
});

test('real admin route replays the UI request after a lost response with only one debit',async t=>{
  const {sqlite,db}=createD1Shim();
  t.after(()=>sqlite.close());
  const env=createTestEnv(db);
  const {salesman}=await createSalesman(env,{name:'Club',code:'SELLER_A'});
  await updateAccess(env,salesman.id,{password:crypto.randomUUID(),dailyLimit:10,totalLimit:10});
  sqlite.exec("UPDATE users SET spin_tickets=0,purchase_tickets=0,intro_available=0 WHERE id='user_demo_ref'");
  await createGrant(env,salesman.id,1,{memberCode:'DEMO888',saleReference:'INV-001',purchaseQuantity:3},'request-001');
  const receipts:any[]=[];
  const s=await page(env.ADMIN_API_KEY!,async(path,init)=>{
    const response=await app.request(path,init,env);
    if (init.method==='POST') {
      receipts.push(await response.clone().json());
      if (receipts.length===1) throw new TypeError();
    }
    return response;
  });
  s.open();
  await s.submit();
  assert.match(s.get('reversalStatus').textContent,/结果未知/);
  s.reason.value=s.operator.value='changed';
  await s.submit();
  assert.equal(s.posts.length,2);
  assert.deepEqual(s.posts[0],s.posts[1]);
  assert.deepEqual(receipts[1],receipts[0]);
  assert.equal(receipts[0].grant.reversal.reason,audit.reason);
  assert.equal(receipts[0].grant.reversal.operator,audit.operator);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM ticket_grant_reversals').get()!.n,1);
  assert.deepEqual({...sqlite.prepare("SELECT spin_tickets,purchase_tickets FROM users WHERE id='user_demo_ref'").get()},
    {spin_tickets:0,purchase_tickets:0});
  assert.match(s.get('reversalResult').textContent,/INV-001 已冲正.*剩余 0 次/);
  assert.equal(s.buttons().length,0);
  assert.match(s.rows.children[0].children[5].textContent,/会员编号有误.*OPERATOR_A/);
});
