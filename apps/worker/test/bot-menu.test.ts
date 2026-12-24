import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { app } from '../src/index.ts';
import { sendTelegramMessage } from '../src/lib/telegram.ts';
import { channelUrl } from '../src/lib/telegram-menu.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

type Button = { text: string; url?: string; web_app?: {url: string} };
type Delivery = { chat_id: number; text: string; reply_markup?: {inline_keyboard: Button[][]} };

function setup(t: TestContext) {
  const { db, sqlite } = createD1Shim();
  t.after(() => sqlite.close());
  const date = Math.floor(Date.now()/1000);
  sqlite.function('unixepoch',()=>date-1);
  const env = createTestEnv(db);
  env.TG_API_MODE = 'real';
  env.WEBAPP_PUBLIC_URL = 'https://club.example/mini/';
  const messages: Delivery[] = [];
  let reply = async () => Response.json({ok:true});
  t.mock.method(globalThis, 'fetch', async (_: unknown, init: RequestInit) => {
    messages.push(JSON.parse(String(init.body)));
    return reply();
  });
  const post = (update_id: number, text: string, fields: object = {}) => app.request('/webhook/telegram', {
    method: 'POST',
    headers: {'X-Telegram-Bot-Api-Secret-Token': env.TG_WEBHOOK_SECRET!},
    body: JSON.stringify({update_id, message: {
      chat: {type:'private',id:42}, from: {id:42}, date, text, ...fields,
    }}),
  }, env);
  const buttons = () => messages.at(-1)?.reply_markup?.inline_keyboard.flat() ?? [];
  return { post, messages, buttons, env, sqlite, respond: (fn: typeof reply) => {reply=fn;} };
}

test('Malay menu keeps the default launch and all direct app views credited to the same valid link', async t => {
  const {post, messages, buttons} = setup(t);
  let id=0;
  for (const [arg,key,value] of [['sales_EVO01','sales','EVO01'],['ref_DEMO888','ref','DEMO888']] as const) {
    assert.equal((await post(++id, '/start '+arg)).status,200);
    const sent = messages.at(-1)!;
    assert.equal(sent.chat_id,42);
    assert.match(sent.text,/Selamat datang/);
    assert.match(sent.text,/30 minit/);
    assert.match(sent.text,/tidak perlu memautkan/);
    assert.match(sent.text,/\/notify/);
    assert.match(sent.text,/\/stop/);
    assert.equal(buttons()[0]!.text,'Buka EVO Club');
    const urls = buttons().filter(b=>b.web_app).map(b=>new URL(b.web_app!.url));
    assert.deepEqual(urls.map(u=>u.searchParams.get('view')), [null,'wheel','vouchers','member']);
    for (const url of urls) {
      assert.equal(url.origin+url.pathname,'https://club.example/mini/');
      assert.equal(url.searchParams.get(key),value);
      assert.equal(url.searchParams.get('utm_source'),'tg_bot');
    }
    const share = buttons().find(b=>b.text==='Kongsi EVO Club')!;
    assert.equal(new URL(share.url!).searchParams.get('url'),'https://t.me/TestGrowthBot');
    assert.ok(!share.url!.includes(value));
  }
  await post(++id, '/start sales_wrong&ref=other');
  assert.ok(buttons().filter(b=>b.web_app).every(b=>!/[?&](sales|ref)=/.test(b.web_app!.url)));
});

test('menu, direct commands, channel and help degrade safely when optional links are absent', async t => {
  const {post, messages, buttons, env}=setup(t);
  env.TG_CHANNEL_URL='https://t.me/your_official_channel';
  env.TG_SUPPORT_URL='https://wa.me/60123456789?text=other';
  let id=10;
  for (const cmd of ['/menu','/help','/channel']) {
    assert.equal((await post(++id,cmd)).status,200);
    assert.ok(buttons().every(b=>!b.text.includes('WhatsApp') && !b.text.includes('saluran')));
  }
  assert.match(messages.at(-1)!.text,/belum tersedia/);
  for (const view of ['wheel','vouchers','member']) {
    await post(++id,'/'+view+'@testgrowthbot');
    assert.equal(new URL(buttons()[0]!.web_app!.url).searchParams.get('view'),view);
  }
  env.TG_CHANNEL_URL='https://t.me/EvoClub';
  env.TG_SUPPORT_URL='https://wa.me/60123456789';
  await post(++id,'/help');
  assert.match(messages.at(-1)!.text,/Bantuan EVO Club/);
  assert.ok(buttons().some(b=>b.url===env.TG_SUPPORT_URL));
  await post(++id,'/channel');
  assert.equal(buttons()[0]!.url,env.TG_CHANNEL_URL);
});

test('official channel links must be direct HTTPS handles or invitations', () => {
  for (const link of ['https://t.me/EVO_Club', 'https://t.me/+ExampleInvite_01']) assert.equal(channelUrl(link),link);
  for (const link of [undefined, '', 'http://t.me/EVO_Club','https://t.me/your_official_channel',
    'https://t.me@other.example/channel','https://t.me/channel/12','https://t.me/share/url',
    'https://t.me/channel?start=other','https://t.me/redirect#other','https://t.me/login']) {
    assert.equal(channelUrl(link),undefined);
  }
});

test('webhook ignores other chats, impersonation, bot senders and malformed commands before reserving an update', async t=>{
  const {post,messages,sqlite,env}=setup(t);
  for(const fields of [{from:undefined},{from:{id:24}},{from:{id:42,is_bot:true}},
    {chat:{id:42,type:'group'}},{chat:{id:-42,type:'private'},from:{id:-42}},{date:-1}]) {
    assert.equal((await post(42,'/notify',fields)).status,200);
  }
  for(const text of ['/start@OtherBot','/notify 42','/notifyme','/stop@OtherBot','hello']) {
    await post(42,text);
  }
  assert.equal(messages.length,0);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM telegram_updates').get()!.n,0);
  env.WEBAPP_PUBLIC_URL='https://user@example.invalid/';
  assert.equal((await post(42,'/start')).status,503);
  assert.equal(messages.length,0);
});

test('alerts require a linked member and deduplicated commands follow message order', async t=>{
  const {post,messages,sqlite,env}=setup(t);
  const date = Math.floor(Date.now()/1000);
  await post(100,'/notify',{date});
  assert.match(messages.at(-1)!.text,/pautkan akaun Telegram/);
  sqlite.prepare("UPDATE users SET telegram_id='42',phone_e164='+14155550106' WHERE id='user_demo_ref'").run();
  assert.equal((await post(101,'/notify',{date:date+1})).status,200);
  assert.match(messages.at(-1)!.text,/EVO Club aktif/);
  assert.match(messages.at(-1)!.text,/Tiada mesej promosi/);
  await post(101,'/notify',{date:date+1});
  assert.equal(messages.length,2);
  await post(103,'/stop',{date:date+3});
  assert.match(messages.at(-1)!.text,/dimatikan/);
  await post(102,'/notify',{date:date+2});
  assert.match(messages.at(-1)!.text,/dimatikan/);
  await post(90,'/notify',{date:date+4});
  assert.match(messages.at(-1)!.text,/EVO Club aktif/);
  delete env.WEBAPP_PUBLIC_URL;
  assert.equal((await post(91,'/stop',{date:date+5})).status,200);
  assert.match(messages.at(-1)!.text,/dimatikan/);
  assert.equal(sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()!.enabled,0);
});

test('a lost Bot response is deduplicated while a confirmed rejection can be retried',async t=>{
  const {post,messages,respond}=setup(t);
  respond(async()=>{throw new Error('response lost');});
  await post(301,'/notify');
  assert.equal((await post(301,'/notify')).status,200);
  assert.equal(messages.length,1);
  respond(async()=>Response.json({ok:false,error_code:503},{status:503}));
  assert.equal((await post(302,'/menu')).status,502);
  respond(async()=>Response.json({ok:true}));
  assert.equal((await post(302,'/menu')).status,200);
  assert.equal(messages.length,3);
});

test('a rate-limited /notify waits for retry_after before sending one confirmation on webhook replay',async t=>{
  const {post,respond,sqlite,messages}=setup(t);
  let clock=2000000000;
  sqlite.function('unixepoch',()=>clock);
  t.mock.method(Date,'now',()=>clock*1000);
  sqlite.exec("UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'");
  const date=clock+1;
  clock=date;
  const replay=()=>post(303,'/notify',{date});
  const enabled=()=>sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()?.enabled;
  respond(async()=>Response.json({ok:false,error_code:429,parameters:{retry_after:180}},{status:429}));
  await replay();
  assert.equal(messages.length,1);
  assert.equal(enabled(),1);
  respond(async()=>Response.json({ok:true}));
  await replay();
  await replay();
  clock+=179;
  await replay();
  assert.equal(messages.length,1);
  assert.equal(enabled(),1);
  clock++;
  await replay();
  assert.equal(messages.length,2);
  assert.match(messages.at(-1)!.text,/EVO Club aktif/);
  await replay();
  clock+=180;
  await replay();
  assert.equal(messages.length,2);
  assert.equal(enabled(),1);
});

test('private invitations stay in Bot messages and example links never reach the public config',async t=>{
  const {post,buttons,env}=setup(t);
  const config=async()=>await (await app.request('/api/auth/config',{},env)).json() as {tgChannelUrl:string|null};
  for(const url of [undefined,'https://t.me/your_official_channel','https://t.me/+ExampleInvite_02']){
    env.TG_CHANNEL_URL=url;
    assert.equal((await config()).tgChannelUrl,null);
  }
  env.TG_BOT_USERNAME='YourGrowthBot';
  await post(401,'/menu');
  assert.ok(buttons().some(b=>b.url===env.TG_CHANNEL_URL));
  assert.ok(buttons().every(b=>b.text!=='Kongsi EVO Club'));
  env.TG_CHANNEL_URL='https://t.me/EvoClub';
  assert.equal((await config()).tgChannelUrl,env.TG_CHANNEL_URL);
});

test('missing Telegram delivery mode cannot consume a real command as if sent',async t=>{
  const {post,env,sqlite}=setup(t);
  env.APP_ENV='staging';
  delete env.TG_API_MODE;
  assert.equal((await post(501,'/menu')).status,503);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM telegram_updates').get()!.n,0);
  sqlite.prepare("UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'").run();
  env.TG_API_MODE='real';
  await post(501,'/notify');
  assert.equal(sqlite.prepare('SELECT enabled FROM telegram_alert_settings').get()!.enabled,1);
  delete env.TG_BOT_TOKEN;
  assert.equal((await post(502,'/stop')).status,200);
  assert.equal(sqlite.prepare('SELECT enabled FROM telegram_alert_settings').get()!.enabled,0);
});

test('only a direct opt-in sent after the current binding can enable reminders',async t=>{
  const {post,env,sqlite,messages}=setup(t);
  const active=()=>sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()?.enabled===1;
  const linkedAt=2000000000;
  sqlite.function('unixepoch',()=>linkedAt);
  const validUrl=env.WEBAPP_PUBLIC_URL;
  delete env.WEBAPP_PUBLIC_URL;
  assert.equal((await post(600,'/notify',{date:linkedAt-1})).status,503);
  sqlite.exec("UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'");
  env.WEBAPP_PUBLIC_URL=validUrl;
  assert.equal((await post(600,'/notify',{date:linkedAt-1})).status,200);
  assert.equal(active(),false);
  // Telegram timestamps have only second precision. Resolve a tie with a fresh command.
  await post(601,'/notify',{date:linkedAt});
  assert.equal(active(),false);
  let id=602;
  for(const extra of [{date:undefined},{forward_origin:{type:'user'}},{forward_date:linkedAt},
      {via_bot:{id:601}},{is_automatic_forward:true}]) {
    await post(id++,'/notify',{date:linkedAt+1,...extra});
    assert.equal(active(),false);
  }
  await post(id++,'/notify',{date:linkedAt+2});
  assert.equal(active(),true);
  assert.match(messages.at(-1)!.text,/EVO Club aktif/);
  await post(id++,'/stop',{date:linkedAt+3});
  await post(id++,'/notify',{date:linkedAt+4,forward_origin:{type:'hidden_user'}});
  assert.equal(active(),false);
});

for(const change of [
  "UPDATE users SET phone_e164='+14155550203' WHERE telegram_id='42'",
  "UPDATE users SET status='SUSPENDED' WHERE telegram_id='42'; UPDATE users SET status='ACTIVE' WHERE telegram_id='42'",
  "UPDATE users SET telegram_id=NULL WHERE telegram_id='42'; INSERT INTO users(id,phone_e164,telegram_id,referral_code,created_at,updated_at) VALUES('replacement','+14155550201','42','REPLACED',unixepoch(),unixepoch())",
]){
  test('an old command cannot restore consent after '+change.split(' ')[3],async t=>{
    const {post,sqlite}=setup(t);
    let clock=2000000000;
    sqlite.function('unixepoch',()=>clock);
    sqlite.exec("UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'");
    const active=()=>sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()?.enabled;
    await post(700,'/notify',{date:clock+1});
    assert.equal(active(),1);
    clock+=10;
    sqlite.exec(change);
    assert.equal(active(),0);
    await post(701,'/notify',{date:clock-1});
    assert.equal(active(),0);
    await post(702,'/notify',{date:clock+1});
    assert.equal(active(),1);
  });
}

test('permanent webhook refusal stops the subscription, cancels queued alerts and acknowledges duplicate updates',async t=>{
  const {post,respond,sqlite,messages}=setup(t);
  sqlite.exec("UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'");
  await post(801,'/notify');
  sqlite.exec(`INSERT INTO coupons(id,code,prize_id,title,user_id,discount_cents,status,starts_at,expires_at,created_at)
      VALUES ('receipt','TEMP','club_1_1','demo','user_demo_ref',200,'ISSUED',unixepoch(),unixepoch()+90000,unixepoch())`);
  assert.equal(sqlite.prepare("SELECT count(*) n FROM telegram_alerts WHERE state='pending'").get()!.n,2);
  respond(async()=>Response.json({ok:false,error_code:403},{status:403}));
  for (let n=0;n<3;n++) assert.equal((await post(802,'/notify')).status,200);
  assert.equal(messages.length,2);
  assert.equal(sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()!.enabled,0);
  assert.equal(sqlite.prepare("SELECT count(*) n FROM telegram_alerts WHERE state='cancelled'").get()!.n,2);
  respond(async()=>Response.json({ok:true}));
  await post(803,'/notify');
  assert.equal(sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()!.enabled,1);
  assert.equal(sqlite.prepare("SELECT count(*) n FROM telegram_alerts WHERE state='cancelled'").get()!.n,2);
});

test('other terminal client errors end the command once without revoking a valid subscription',async t=>{
  const {post,respond,sqlite,messages}=setup(t);
  sqlite.exec("UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'");
  await post(850,'/notify');
  respond(async()=>Response.json({ok:false,error_code:400},{status:400}));
  for (let n=0;n<2;n++) assert.equal((await post(851,'/menu')).status,200);
  assert.equal(messages.length,2);
  assert.equal(sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()!.enabled,1);
});

test('403 on a delayed /menu first dispatched after opt-in stops reminders without a block update',async t=>{
  const {post,respond,sqlite,messages}=setup(t);
  let clock=2000000000;
  sqlite.function('unixepoch',()=>clock);
  t.mock.method(Date,'now',()=>clock*1000);
  sqlite.exec("UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'");
  const menuDate=clock+1;
  clock+=2;
  await post(892,'/notify',{date:clock});
  const enabled=()=>sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()?.enabled;
  assert.equal(enabled(),1);
  sqlite.exec(`INSERT INTO coupons(id,code,prize_id,title,user_id,discount_cents,status,starts_at,expires_at,created_at)
      VALUES ('receipt','TEMP','club_1_1','demo','user_demo_ref',200,'ISSUED',unixepoch(),unixepoch()+90000,unixepoch())`);
  const states=()=>sqlite.prepare("SELECT state FROM telegram_alerts WHERE chat_id='42'").all().map(row=>row.state);
  assert.deepEqual(states(),['pending','pending']);
  clock+=5;
  respond(async()=>Response.json({ok:false,error_code:403},{status:403}));
  assert.equal((await post(891,'/menu',{date:menuDate})).status,200);
  assert.equal(messages.length,2);
  assert.deepEqual({enabled:enabled(),states:states()},{enabled:0,states:['cancelled','cancelled']});
});

test('late 403 for an earlier menu cannot revoke a newer explicit opt-in',async t=>{
  const {post,respond,sqlite}=setup(t);
  sqlite.exec("UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'");
  respond(async()=>{
    respond(async()=>Response.json({ok:true}));
    await post(902,'/notify');
    return Response.json({ok:false,error_code:403},{status:403});
  });
  assert.equal((await post(901,'/menu')).status,200);
  assert.equal(sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()!.enabled,1);
});

test('blocking the Bot stops reminders, unblocking is never an opt-in and older block events are ignored',async t=>{
  const {env,sqlite,post,messages}=setup(t);
  sqlite.exec("UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'");
  const date=Math.floor(Date.now()/1000);
  const changed=(update_id:number,status:string)=>app.request('/webhook/telegram',{
    method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':env.TG_WEBHOOK_SECRET!},
    body:JSON.stringify({update_id,my_chat_member:{date,from:{id:42},chat:{type:'private',id:42},
      new_chat_member:{status,user:{is_bot:true}}}}),
  },env);
  const active=()=>sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()!.enabled;
  await post(1001,'/notify',{date});
  assert.equal(active(),1);
  assert.equal((await changed(1002,'kicked')).status,200);
  await changed(1003,'member');
  assert.equal(active(),0);
  assert.equal(messages.length,1);
  await post(1004,'/notify',{date});
  await changed(1002,'kicked');
  assert.equal(active(),1);
});

test('a delayed /notify cannot cross a later 403 for a prior command',async t=>{
  const {post,env,respond,sqlite}=setup(t);
  let clock=2000000000;
  sqlite.function('unixepoch',()=>clock);
  sqlite.exec("UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'");
  const active=()=>sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()!.enabled;
  const url=env.WEBAPP_PUBLIC_URL;
  delete env.WEBAPP_PUBLIC_URL;
  const oldDate=clock+2;
  assert.equal((await post(1102,'/notify',{date:oldDate})).status,503);
  env.WEBAPP_PUBLIC_URL=url;
  clock+=5;
  respond(async()=>Response.json({ok:false,error_code:403},{status:403}));
  assert.equal((await post(1101,'/notify',{date:oldDate-1})).status,200);
  assert.equal(active(),0);
  respond(async()=>Response.json({ok:true}));
  await post(1102,'/notify',{date:oldDate});
  assert.equal(active(),0);
  await post(1103,'/notify',{date:clock+1});
  assert.equal(active(),1);
});

test('Bot delivery works on the pinned Worker runtime and never follows or trusts redirects',async t=>{
  const {db,sqlite}=createD1Shim();
  t.after(()=>sqlite.close());
  const env=createTestEnv(db);
  env.TG_API_MODE='real';
  const modes:Array<RequestRedirect|undefined>=[];
  t.mock.method(globalThis,'fetch',async (_:unknown,init:RequestInit)=>{
    modes.push(init.redirect);
    if(init.redirect==='error') throw new TypeError('unsupported by the pinned workerd compatibility date');
    if(modes.length===1) return Response.json({ok:true});
    return Response.json({ok:false,error_code:403},{status:307,headers:{Location:'https://example.invalid/'}});
  });
  await sendTelegramMessage(42,'Ujian',env);
  await assert.rejects(sendTelegramMessage(42,'Ujian',env),/delivery not confirmed/);
  assert.deepEqual(modes,['manual','manual']);
});

test('chat cooldown allows immediate opt-out and leaves other chats independent',async t=>{
  const {post,respond,sqlite,messages}=setup(t);
  let clock=2000000000;
  sqlite.function('unixepoch',()=>clock);
  sqlite.exec("UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'");
  clock+=2;
  const first=clock;
  respond(async()=>Response.json({ok:false,error_code:429,parameters:{retry_after:180}},{status:429}));
  await post(1200,'/notify',{date:first});
  assert.equal(sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()!.enabled,1);
  respond(async()=>Response.json({ok:true}));
  await post(1201,'/stop',{date:++clock});
  assert.equal(sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()!.enabled,0);
  assert.equal(messages.length,1);
  await post(1202,'/menu',{date:clock,from:{id:66},chat:{type:'private',id:66}});
  assert.deepEqual(messages.map(m=>m.chat_id),[42,66]);
  clock=first+180;
  await Promise.all([post(1200,'/notify',{date:first}),post(1200,'/notify',{date:first})]);
  assert.equal(sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()!.enabled,0);
  assert.equal(messages.length,3);
  assert.match(messages.at(-1)!.text,/dimatikan/);
});

test('three explicit rate-limit responses end a command without more send attempts',async t=>{
  const {post,respond,sqlite,messages}=setup(t);
  let clock=2000000000;
  sqlite.function('unixepoch',()=>clock);
  respond(async()=>Response.json({ok:false,error_code:429,parameters:{retry_after:40}},{status:429}));
  for(let n=0;n<5;n++) {
    const r=await post(1210,'/menu',{date:2000000000});
    if(n<2) assert.equal(r.headers.get('Retry-After'),'40');
    else assert.equal(r.status,200);
    clock+=40;
  }
  assert.equal(messages.length,3);
});

test('a concurrent stop cannot erase the refusal time for delayed opt-ins on the command path',async t=>{
  const {post,respond,sqlite}=setup(t);
  let clock=2000000000;
  sqlite.function('unixepoch',()=>clock);
  sqlite.exec("UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'");
  const active=()=>sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='42'").get()!.enabled;
  clock+=10;
  await post(1301,'/notify',{date:clock-5});
  respond(async()=>{
    respond(async()=>{throw Error('unconfirmed stop reply');});
    await post(1303,'/stop',{date:clock-3});
    return Response.json({ok:false,error_code:403},{status:403});
  });
  await post(1302,'/menu',{date:clock-4});
  assert.equal(active(),0);
  respond(async()=>Response.json({ok:true}));
  await post(1304,'/notify',{date:clock-2});
  assert.equal(active(),0);
  await post(1305,'/notify',{date:++clock});
  assert.equal(active(),1);
});
