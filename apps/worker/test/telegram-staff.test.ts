import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { app } from '../src/index.ts';
import { signJwt, verifyJwt } from '../src/lib/crypto.ts';
import { spinWheelAuthenticated } from '../src/services/wheel.service.ts';
import { issueVoucherCode } from '../src/services/voucher-codes.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

const owner = '/api/admin/salesmen';
const seller = '/api/salesman/me';
const member = '/api/auth/me';
const access = owner + '/seller/access';
const binding = owner + '/seller/telegram';
const grant = {memberCode:'TEST01', saleReference:'DEMO-001',purchaseQuantity:1};
const password = crypto.randomUUID();
const limits = {dailyLimit:1,totalLimit:2};
const privateWords = /管理员|销售员绑定|老板|后台|工作台|\/admin|\/salesman|dashboard|admin panel/i;

function setup(t:TestContext) {
  const {db,sqlite} = createD1Shim();
  t.after(()=>sqlite.close());
  const env = createTestEnv(db);
  env.TG_OWNER_IDS = '101,103';
  env.TG_BOT_TOKEN = crypto.randomUUID();
  sqlite.exec(`INSERT INTO salesmen(id,code,name,telegram_user_id,created_at) VALUES
    ('seller','TEST','Demo','102',1),('both','BOTH','Dual','103',1);
    INSERT INTO users(id,phone_e164,display_name,referral_code,spin_tickets,status,created_at,updated_at)
    VALUES('member','+14155550123','Demo','TEST01',0,'ACTIVE',1,1)`);
  const key = {'X-Admin-Key':env.ADMIN_API_KEY!};
  const bearer = (token:string)=>({Authorization:'Bearer '+token});
  const request = (path:string, headers:Record<string,string>={},body?:unknown, method=body===undefined?'GET':'POST') =>
    app.request(path,{method,headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)},env);
  const put = (path:string,body:unknown) => request(path,key,body,'PUT');
  const proof = (id:number, age=0, token=env.TG_BOT_TOKEN!) => {
    const params = new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)-age),query_id:'test',user:JSON.stringify({id,first_name:'Demo'})});
    const secret = createHmac('sha256','WebAppData').update(token).digest();
    const check = Array.from(params,([k,v])=>k+'='+v).join('\n');
    params.set('hash',createHmac('sha256',secret).update(check).digest('hex'));
    return params.toString();
  };
  const login = (role:string, id:number) => request('/api/'+role+'/telegram-login',{}, {initData:proof(id)});
  async function auth(role:string,id:number) {
    const res = await login(role,id);
    assert.equal(res.status,200);
    assert.match(res.headers.get('Cache-Control')!,/no-store/);
    const data:any = await res.json();
    const lifetime=role==='admin'?1800:28800;
    assert.equal(data.expiresIn,lifetime);
    const claims = (await verifyJwt(data.token,env.JWT_SECRET))!;
    assert.equal(claims.exp-claims.iat,lifetime);
    return bearer(data.token);
  }
  return {env,sqlite,request,put,proof,login,auth,bearer,key};
}

for (const [role,id] of [['admin',101],['salesman',102]] as const) {
  test(role+' checks proof, age and bot even in mock mode and ignores client IDs',async t=>{
    const s=setup(t);
    const attempt=(body:unknown)=>s.request('/api/'+role+'/telegram-login',{},body);
    for (const body of [null,{}, {initData:''}, {initData:{}}, {mockUserId:id,initDataUnsafe:{user:{id}}},
      {initData:s.proof(id,0,'wrong')}, {initData:s.proof(id,601)}, {initData:s.proof(id,-120)},
      {initData:s.proof(104),id,telegramUserId:String(id)}, {initData:s.proof(id)+'&user=invalid'}]) {
      const res=await attempt(body);
      assert.equal(res.status,401);
      assert.doesNotMatch(await res.text(),privateWords);
    }
    await s.auth(role,id);
    const proof=s.proof(id);
    s.env.TG_BOT_TOKEN=undefined;
    assert.equal((await attempt({initData:proof})).status,401);
  });

  test(role+' admits 120 attempts from one IP per 15 minutes, including bad proofs',async t=>{
    const s=setup(t);
    const path='/api/'+role+'/telegram-login';
    let now=Date.now();
    t.mock.method(Date,'now',()=>now);
    for(let i=0;i<119;i++) assert.equal((await s.request(path,{},{})).status,401);
    assert.equal((await s.login(role,id)).status,200);
    const throttled=await s.login(role,103);
    assert.equal(throttled.status,429);
    assert.match(await throttled.text(),/RATE_LIMITED/);
    now+=900000;
    assert.equal((await s.login(role,103)).status,200);
  });

  test(role+' permits 30 launches across IPs per verified ID and resets after 15 minutes',async t=>{
    const s=setup(t);
    let now=Date.now();
    t.mock.method(Date,'now',()=>now);
    for(let i=1;i<=30;i++) {
      const res=await s.request('/api/'+role+'/telegram-login',{'CF-Connecting-IP':'192.0.2.'+i},{initData:s.proof(id)});
      assert.equal(res.status,200);
    }
    assert.equal((await s.login(role,id)).status,429);
    assert.equal((await s.login(role,103)).status,200);
    now+=899000;
    assert.equal((await s.login(role,id)).status,429);
    now+=1000;
    assert.equal((await s.login(role,id)).status,200);
  });

  test(role+' accepts the session until its exact role-specific expiration',async t=>{
    const s=setup(t);
    let now=Date.now();
    t.mock.method(Date,'now',()=>now);
    const headers=await s.auth(role,id);
    now+=(role==='admin'?1800:28800)*1000-1000;
    assert.equal((await s.request(role==='admin'?owner:seller,headers)).status,200);
    now+=1000;
    assert.equal((await s.request(role==='admin'?owner:seller,headers)).status,role==='admin'?403:401);
  });
}

test('a malformed or removed owner list closes every admin operation while the key remains valid',async t=>{
  const s=setup(t);
  const headers=await s.auth('admin',101);
  assert.equal((await s.request(owner,headers)).status,200);
  for(const value of [undefined,'',' ', '101,','101,bad','101, 103','101,00','101,0','101,9007199254740992','103']) {
    s.env.TG_OWNER_IDS=value;
    assert.equal((await s.request(owner,headers)).status,403);
    assert.equal((await s.request(binding,headers,{telegramUserId:'111'},'PUT')).status,403);
    assert.equal((await s.login('admin',101)).status,401);
    s.sqlite.exec('DELETE FROM rate_limits');
    assert.equal((await s.request(owner,s.key)).status,200);
  }
  await s.auth('salesman',102);
});

test('owner, seller and member tokens are mutually exclusive even for the same Telegram user',async t=>{
  const s=setup(t);
  s.sqlite.exec("UPDATE users SET telegram_id='103' WHERE id='member'");
  const credentials=[await s.auth('admin',103),await s.auth('salesman',103),
    s.bearer(await signJwt({role:'user',sub:'member',purchaseTelegramId:'103'},s.env.JWT_SECRET))];
  for (const [i,headers] of credentials.entries()) {
    for (const [j,path] of [owner,seller,member].entries())
      assert.equal((await s.request(path,headers)).status,i===j?200:j===0?403:401);
  }
  assert.equal((await s.login('admin',102)).status,401);
  assert.equal((await s.login('salesman',101)).status,401);
  assert.equal((await s.request(owner,{'X-Admin-Key':'wrong'})).status,403);
});

for (const change of ['disable','unbind','rebind','reset','direct']) {
  test('salesman sessions revoke immediately on '+change,async t=>{
    const s=setup(t);
    const auth=await s.auth('salesman',102);
    assert.equal((await s.request(seller,auth)).status,200);
    if (change==='disable') await s.put(owner+'/seller',{isActive:false});
    else if(change==='reset') await s.put(access,{...limits,password});
    else if(change==='direct') s.sqlite.exec("UPDATE salesmen SET telegram_user_id='111' WHERE id='seller'");
    else await s.put(binding,{telegramUserId:change==='unbind'?null:'111'});
    for (const path of [seller,'/api/salesman/grants','/api/salesman/redemptions'])
      assert.equal((await s.request(path,auth)).status,401);
    if(change==='reset'||change==='direct') return;
    assert.equal((await s.login('salesman',102)).status,401);
    await s.put(owner+'/seller',{isActive:true});
    await s.put(binding,{telegramUserId:'102'});
    assert.equal((await s.request(seller,auth)).status,401);
    await s.auth('salesman',102);
  });
}

test('passwordless login permits lookup and redemption access, never grants or changes quota',async t=>{
  const s=setup(t);
  const auth=await s.auth('salesman',102);
  const before:any=await (await s.request(seller,auth)).json();
  assert.equal(before.salesman.passwordConfigured,false);
  assert.equal(before.salesman.remainingToday,0);
  assert.equal(before.salesman.remainingTotal,0);
  assert.equal((await s.request('/api/salesman/login',{}, {code:'TEST',password})).status,401);
  assert.equal((await s.request('/api/salesman/customer',auth,{memberCode:'TEST01'})).status,200);
  assert.equal((await s.request('/api/salesman/redemptions',auth)).status,200);
  assert.equal((await s.put(access,limits)).status,200);
  assert.equal((await s.request('/api/salesman/grants',{...auth,'Idempotency-Key':'demo-purchase'},grant)).status,401);
  const after:any=await (await s.request(seller,auth)).json();
  assert.equal(after.salesman.remainingToday,1);
  assert.equal(after.salesman.remainingTotal,2);
  assert.equal(s.sqlite.prepare('SELECT count(*) n FROM ticket_grants').get()!.n,0);
  const list:any=await (await s.request(owner,s.key)).json();
  assert.equal(list.salesmen.find((v:any)=>v.id==='seller').passwordConfigured,false);
  assert.doesNotMatch(JSON.stringify(list),/password_hash|password_salt|token_version/);
});

test('a newly bound account without an access record can lock and confirm a voucher',async t=>{
  const s=setup(t);
  s.sqlite.exec("UPDATE users SET spin_tickets=1,intro_available=1 WHERE id='member'");
  const {reward}=await spinWheelAuthenticated(s.env,'member','demo-spin-01');
  const pair=await issueVoucherCode(s.env,'member',reward.coupon!.id);
  const auth=await s.auth('salesman',102);
  const path='/api/salesman/redemptions/';
  const locked=await s.request(path+'lock',auth,{code:pair.pin,memberCode:'TEST01'});
  assert.equal(locked.status,200);
  const {lock}=await locked.json() as any;
  const result=await s.request(path+lock.id+'/confirm',auth,{
    memberCode:'TEST01',saleReference:'DEMO-001',quantity:1,amountCents:5200,confirmed:true,stacked:false,
  });
  assert.equal(result.status,200);
  assert.equal(s.sqlite.prepare('SELECT count(*) n FROM club_redemptions').get()!.n,1);
  assert.equal(s.sqlite.prepare('SELECT count(*) n FROM ticket_grants').get()!.n,0);
});

test('browser and Telegram share daily quota, repeats/conflicts do not revoke, password reset revokes both',async t=>{
  const s=setup(t);
  assert.equal((await s.put(access,{...limits,password})).status,200);
  const tg=await s.auth('salesman',102);
  const browser:any=await (await s.request('/api/salesman/login',{}, {code:'TEST',password})).json();
  const original=s.bearer(browser.token);
  assert.equal((await s.put(binding,{telegramUserId:'102'})).status,200);
  assert.equal((await s.put(binding,{telegramUserId:'103'})).status,409);
  assert.equal((await s.request('/api/salesman/grants',{...tg,'Idempotency-Key':'telegram-001'},grant)).status,200);
  const next=await s.request('/api/salesman/grants',{...original,'Idempotency-Key':'browser-002'},{...grant,saleReference:'DEMO-002'});
  assert.equal(next.status,409);
  assert.match(await next.text(),/QUOTA_EXCEEDED/);
  await s.put(access,{...limits,password:crypto.randomUUID()});
  for(const mode of [tg,original]) assert.equal((await s.request(seller,mode)).status,401);
});

function bot(t:TestContext) {
  const s=setup(t);
  s.env.TG_API_MODE='real';
  const messages:any[]=[];
  t.mock.method(globalThis,'fetch',async (_url:string,opts:RequestInit)=>{
    messages.push(JSON.parse(String(opts.body)));
    return Response.json({ok:true});
  });
  let update=0;
  const send=async (id:number,text='/menu',type='private',sender=id)=>{
    const count=messages.length;
    const res=await s.request('/webhook/telegram',{'X-Telegram-Bot-Api-Secret-Token':s.env.TG_WEBHOOK_SECRET!},
      {update_id:++update,message:{message_id:update,chat:{type,id},from:{id:sender},text,date:10}});
    assert.equal(res.status,200);
    return messages[count];
  };
  return {...s,send};
}

test('private menus preserve every customer button and add only the sender’s current roles',async t=>{
  const s=bot(t);
  const normal=await s.send(104);
  assert.doesNotMatch(JSON.stringify(normal),privateWords);
  const keyboard=(msg:any)=>msg.reply_markup.inline_keyboard;
  for (const [id,paths] of [[101,['admin']],[102,['salesman']],[103,['admin','salesman']]] as const) {
    const reply=await s.send(id);
    assert.equal(reply.text,normal.text);
    assert.deepEqual(keyboard(reply).slice(0,keyboard(normal).length),keyboard(normal));
    assert.deepEqual(keyboard(reply).slice(keyboard(normal).length),paths.map(path=>[
      {text:path==='admin'?'老板后台':'销售员工作台',web_app:{url:'http://127.0.0.1:8788/'+path}}
    ]));
  }
  for(const ids of [undefined,'','101,bad','103']){
    s.env.TG_OWNER_IDS=ids;
    assert.deepEqual(keyboard(await s.send(101)),keyboard(normal));
  }
  await s.put(owner+'/seller',{isActive:false});
  assert.deepEqual(keyboard(await s.send(102)),keyboard(normal));
  await s.put(owner+'/seller',{isActive:true});
  await s.put(binding,{telegramUserId:null});
  assert.deepEqual(keyboard(await s.send(102)),keyboard(normal));
  s.sqlite.exec('ALTER TABLE salesmen RENAME COLUMN telegram_user_id TO missing');
  assert.deepEqual(keyboard(await s.send(103)),keyboard(normal));
});

test('private /id is neutral, only returns the sender’s ID and needs no app URL or role lookup',async t=>{
  const s=bot(t);
  s.env.WEBAPP_PUBLIC_URL=undefined;
  for(const id of [101,102,103,104]) {
    assert.deepEqual(await s.send(id,'/id'),{chat_id:id,text:'Telegram ID: '+id,parse_mode:'HTML'});
    assert.equal((await s.send(id,'/id@TestGrowthBot')).text,'Telegram ID: '+id);
    assert.equal(await s.send(id,'/id 123'),undefined);
  }
});

test('no group, mismatched sender or other command can expose a staff link or ID',async t=>{
  const s=bot(t);
  for(const command of ['/id','/menu','/start','/help','/unknown']){
    for(const type of ['group','supergroup','channel']) assert.equal(await s.send(103,command,type),undefined);
    assert.equal(await s.send(104,command,'private',103),undefined);
  }
  for(const id of [103,104]){
    assert.equal(await s.send(id,'/unknown'),undefined);
    for(const command of ['/start','/start sales_TEST','/help','/member','/wheel','/vouchers','/channel','/notify','/stop']) {
      const reply=await s.send(id,command);
      assert.ok(reply);
      assert.doesNotMatch(JSON.stringify(reply),privateWords);
      if(command==='/start sales_TEST')assert.match(JSON.stringify(reply),/sales=TEST/);
    }
  }
});

test('customer pages, translations and scripts contain no staff entry and both staff pages start concealed',()=>{
  const read=(name:string)=>readFileSync(new URL('../../web/public/'+name,import.meta.url),'utf8');
  for(const name of ['index.html','js/app.js','js/customer-flow.js','js/customer-i18n.js','js/qr.js','js/api.js',
    'js/sales-attribution.js','js/vouchers.js','js/turnstile.js','js/daily-wheel.js','js/daily-wheel-flow.js'])
    assert.doesNotMatch(read(name),/\/(?:admin|salesman)\b|老板后台|销售员工作台/);
  for(const name of ['admin.html','salesman.html']){
    const html=read(name);
    assert.match(html,/noindex/);
    assert.match(html,/<title>EVO Club<\/title>/);
    assert.match(html,/<main hidden/);
    assert.match(html,/id="entryNotice".*href="\/">返回首页/);
  }
});
