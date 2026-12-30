import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import worker,{app} from '../src/index.ts';
import {createD1Shim,createTestEnv} from './d1-test-utils.ts';
import {bulletin,calendar} from '../src/services/weekly-data.ts';
import {act,prepareWeek,ownerView,weeklyPreference} from '../src/services/weekly-issue.ts';
import {dispatchWeekly,weeklyTick} from '../src/services/weekly-dispatch.ts';
import {setTelegramAlerts} from '../src/services/telegram-alerts.ts';

const base=Date.parse('2026-12-24T01:00:00Z')/1000;
function sample() {
  const price={date:'2026-12-24',series_type:'level',ron95_budi95:1.99,ron95:2.60,ron97:3.30,diesel:3.10,diesel_eastmsia:2.15};
  const fx={meta:{quote:'rm'},data:['IDR','NPR','INR'].map((currency_code,i)=>({
    currency_code,unit:i===2?1:100,rate:{date:price.date,middle_rate:[0.025,3.125,0.05][i]}
  }))};
  return {price,oil:[{...price,series_type:'change_weekly',ron95:0},{...price,date:'2026-12-17',ron95:9},price],fx};
}

function fixture(t:TestContext) {
  let time=base;
  const {sqlite,db}=createD1Shim();
  t.after(()=>sqlite.close());
  sqlite.function('unixepoch',()=>time);
  t.mock.method(Date,'now',()=>time*1000);
  t.mock.method(globalThis,'setTimeout',(fn:Function)=>{queueMicrotask(()=>fn());return 0;});
  const env={...createTestEnv(db),TG_WEEKLY_OWNER_IDS:'77',TG_API_MODE:'real',APP_ENV:'staging',WEBAPP_PUBLIC_URL:'https://club.example'};
  const {price,oil,fx}=sample();
  const messages:any[]=[],requests:string[]=[];
  let reply=async (_:any)=>Response.json({ok:true});
  let fail='';
  t.mock.method(globalThis,'fetch',async (url:string,opts:RequestInit)=>{
    if(url.startsWith('https://api.telegram.org/')) {
      const body=JSON.parse(String(opts.body));
      if(url.endsWith('/answerCallbackQuery'))return Response.json({ok:true});
      messages.push(body);
      return reply(body);
    }
    requests.push(url);
    if(fail==='network') throw new Error('sensitive');
    if(fail==='http') return new Response(null,{status:503});
    if(url==='https://api.data.gov.my/data-catalogue/?id=fuelprice&limit=3&sort=-date')return Response.json(oil);
    if(url==='https://api.bnm.gov.my/public/exchange-rate' && (opts.headers as any).Accept==='application/vnd.BNM.API.v1+json')
      return Response.json(fx);
    throw new Error('unexpected source');
  });
  const jobs:Promise<unknown>[]=[];
  const ctx={waitUntil:(p:Promise<unknown>)=>jobs.push(p),passThroughOnException(){}};
  let id=100;
  const post=async (payload:object)=>{
    const r=await app.request('/webhook/telegram',{method:'POST',
      headers:{'X-Telegram-Bot-Api-Secret-Token':env.TG_WEBHOOK_SECRET!},
      body:JSON.stringify({update_id:++id,...payload})},env,ctx as any);
    assert.equal(r.status,200);
    await Promise.all(jobs);
  };
  const cmd=(chat:number,text:string,extra={})=>post({message:{chat:{id:chat,type:'private'},from:{id:chat},date:time,text,...extra}});
  const callback=(data:string,chat=77,from=chat,type='private')=>post({callback_query:{
    id:'fake',from:{id:from,is_bot:false},data,message:{from:{is_bot:true},chat:{type,id:chat}}}});
  const issue=()=>sqlite.prepare('SELECT * FROM weekly_issue ORDER BY week DESC LIMIT 1').get()!;
  const button=(action:string)=>'wi:'+issue().token+':'+action;
  const row=(chat:number)=>sqlite.prepare("SELECT * FROM weekly_queue WHERE kind='customer' AND chat_id=?").get(String(chat))!;
  const member=async (chat:number,subscribe=true)=>{
    const c=String(chat);
    sqlite.prepare(`INSERT INTO users(id,telegram_id,phone_e164,referral_code,created_at,updated_at)
      VALUES(?,?,?,?,1,1)`).run('fake'+c,c,'fake-phone-'+c,'TEST'+c);
    time++;
    await setTelegramAlerts(db,c,true,++id,time);
    if (subscribe) await weeklyPreference(db,c,'mingguan',time,++id);
  };
  const customers=()=>messages.filter(m=>String(m.chat_id)!=='77'&&m.text.startsWith('<b>Info mingguan'));
  async function approved(n=1) {
    for(let i=1;i<=n;i++) await member(i);
    await weeklyTick(env,true);
    assert.equal(await act(env,'77',button('review')),true);
    await dispatchWeekly(env);
    assert.equal(await act(env,'77',button('send')),true);
  }
  return {env,db,sqlite,price,oil,fx,cmd,callback,member,customers,approved,row,issue,button,messages,requests,jobs,ctx,
    advance:(seconds:number)=>{time+=seconds;},fail:(v:string)=>{fail=v;},reply:(fn:typeof reply)=>{reply=fn;}};
}

test('latest level, rates per RM1, peninsular/east difference, safe Malay HTML with both dates',()=>{
  const {oil,fx,price}=sample();
  const {body}=bulletin(oil,fx,base);
  for(const text of ['BUDI95  RM1.99','RON95  RM2.60','RON97  RM3.30','Semenanjung','Malaysia Timur','IDR 4000','NPR 32.00','INR 20.00','BNM','kiriman wang','/stop','2026-12-24'])assert.ok(body.includes(text),text);
  assert.doesNotMatch(body,/BDT|MMK|9\.00/);
  price.diesel_eastmsia=price.diesel;
  assert.doesNotMatch(bulletin(oil,fx,base).body,/Malaysia Timur/);
});

test('calendar Thursday morning MYT and age cutoffs use local midnight',()=>{
  assert.ok(calendar(base).morning);
  assert.equal(calendar(base-1).morning,false);
  assert.equal(calendar(base+3*3600).morning,false);
  assert.notEqual(calendar(base-9*3600-1).week,calendar(base).week);
  const {fx,price}=sample();
  price.date='2026-12-16';
  fx.data.forEach(x=>x.rate.date='2026-12-19');
  const end=base+15*3600;
  assert.equal(bulletin([price],fx,end-1).until,end);
  assert.throws(()=>bulletin([price],fx,end),/8 hari/);
  price.date='2026-12-24';
  assert.throws(()=>bulletin([price],fx,end),/5 hari/);
});

test('missing, nonnumeric, implausible, ambiguous, future and malformed data fail closed',()=>{
  const {oil,fx,price}=sample();
  for(const v of [null,undefined,'1.99',Infinity,0,-1,100,'<b>bad']) {
    assert.throws(()=>bulletin([{...price,ron95_budi95:v}],fx,base));
    assert.throws(()=>bulletin(oil,{...fx,data:fx.data.map(x=>({...x,rate:{...x.rate,middle_rate:v}}))},base));
  }
  for(const bad of [[],[oil[0]],[price,price],[{...price,date:'2026-12-25'}],[{...price,date:'2026-02-30'}],null])assert.throws(()=>bulletin(bad,fx,base));
  for(const bad of [{...fx,meta:{quote:'usd'}},{...fx,data:fx.data.slice(1)},{...fx,data:[...fx.data,...fx.data]}])assert.throws(()=>bulletin(oil,bad,base));
  fx.data[1]!.unit=0;
  assert.throws(()=>bulletin(oil,fx,base));
});

test('off by default, malformed allowlist fails closed, private owner only, no forwarded commands',async t=>{
  const s=fixture(t);
  for (const ids of ['','77,abc','0']) {
    s.env.TG_WEEKLY_OWNER_IDS=ids;
    await weeklyTick(s.env,true);
    await s.cmd(77,'/weekly');
  }
  assert.equal(s.requests.length,0);
  s.env.TG_WEEKLY_OWNER_IDS='77';
  await s.cmd(76,'/weekly');
  await s.cmd(77,'/weekly',{forward_origin:{}});
  assert.equal(s.messages.length,0);
  await weeklyTick(s.env,true);
  const review=s.button('review');
  await s.callback(review,76);
  await s.callback(review,77,76);
  await s.callback(review,77,77,'group');
  assert.equal(s.issue().stage,'draft');
  await s.cmd(76,'/menu');
  assert.doesNotMatch(s.messages.at(-1).text,/\/weekly/);
  assert.match(s.messages.at(-1).text,/\/mingguan/);
});

test('hourly cron runs once on Thursday despite concurrent triggers and does not send to customers',async t=>{
  const s=fixture(t);
  await s.member(1);
  await Promise.all([prepareWeek(s.env),prepareWeek(s.env)]);
  await worker.scheduled({cron:'0 * * * *'} as ScheduledEvent,s.env,s.ctx as any);
  await Promise.all(s.jobs);
  s.advance(3600);
  await weeklyTick(s.env,true);
  assert.equal(s.requests.length,2);
  assert.equal(s.messages.length,1);
  assert.equal(s.messages[0].chat_id,'77');
  assert.equal(s.messages[0].reply_markup.inline_keyboard.flat().length,3);
  assert.equal(s.issue().stage,'draft');
});

for(const fail of ['http','network','stale','missing']) test('no approval button for '+fail+' and no stale fallback',async t=>{
  const s=fixture(t);
  await weeklyTick(s.env,true);
  const old=s.button('review');
  if(fail==='stale')s.fx.data.forEach(x=>x.rate.date='2026-12-01');
  if(fail==='missing')delete (s.price as any).diesel;
  s.fail(fail);
  await s.callback(s.button('refresh'));
  assert.equal(s.issue().stage,'error');
  assert.doesNotMatch(s.issue().body,/sensitive|BUDI95/);
  assert.equal(s.messages.at(-1).reply_markup.inline_keyboard.flat().length,2);
  assert.equal(await act(s.env,'77',old),false);
  assert.equal(await act(s.env,'77',s.button('review')),false);
  await s.callback(s.button('cancel'));
  assert.equal(s.issue().stage,'cancelled');
  assert.equal(await act(s.env,'77',s.button('refresh')),false);
});

test('existing /notify is insufficient, separate opt-in, empty list has no send button',async t=>{
  const s=fixture(t);
  await s.member(1,false);
  await s.cmd(1,'/notify');
  await s.cmd(1,'/mingguan',{forward_date:base});
  await weeklyTick(s.env,true);
  await s.callback(s.button('review'));
  assert.match(s.messages.at(-1).text,/Penerima: 0/);
  assert.equal(await act(s.env,'77',s.button('send')),false);
  await s.cmd(1,'/mingguan');
  await s.cmd(1,'/hentimingguan');
  assert.equal(s.sqlite.prepare('SELECT enabled FROM telegram_alert_settings').get()!.enabled,1);
  await s.cmd(1,'/mingguan');
  await s.callback(s.button('refresh'));
  await s.callback(s.button('review'));
  assert.match(s.messages.at(-1).text,/Penerima: 1/);
  await s.cmd(1,'/stop');
  await s.cmd(1,'/notify');
  assert.equal(s.row(1).state,'skipped');
  assert.equal(s.sqlite.prepare('SELECT * FROM weekly_audience').get(),undefined);
});

test('two confirmations are distinct, snapshot cannot grow and concurrent approvals dispatch once',async t=>{
  const s=fixture(t);
  await s.member(1);
  await weeklyTick(s.env,true);
  const review=s.button('review');
  assert.equal(await act(s.env,'77',s.button('send')),false);
  await s.callback(review);
  assert.match(s.messages.at(-1).text,/Penerima: 1/);
  await s.member(2);
  const send=s.button('send');
  await Promise.all([s.callback(send),s.callback(send)]);
  await s.callback(review);
  await Promise.all([dispatchWeekly(s.env),dispatchWeekly(s.env)]);
  assert.equal(s.customers().length,1);
  assert.equal(s.issue().stage,'done');
  assert.match(s.messages.at(-1).text,/Berjaya: 1/);
  assert.equal(s.row(2),undefined);
});

test('expiry between confirmation and send, and expiration during the queue',async t=>{
  const s=fixture(t);
  await s.member(1);
  await prepareWeek(s.env);
  await act(s.env,'77',s.button('review'));
  s.advance(6*86400);
  assert.equal(await act(s.env,'77',s.button('send')),false);
  assert.match((await ownerView(s.db,calendar(base).week)).text,/luput/);
  assert.equal(s.customers().length,0);
});

test('429 respects retry_after and resumes only pending recipients',async t=>{
  const s=fixture(t);
  await s.approved(2);
  s.reply(async()=>Response.json({ok:false,error_code:429,parameters:{retry_after:120}},{status:429}));
  await dispatchWeekly(s.env);
  assert.equal(s.row(1).state,'pending');
  s.advance(119);
  await dispatchWeekly(s.env);
  assert.equal(s.customers().length,1);
  s.advance(1);
  s.reply(async()=>Response.json({ok:true}));
  await Promise.all([dispatchWeekly(s.env),dispatchWeekly(s.env)]);
  assert.equal(s.customers().length,3);
  assert.equal(s.row(1).attempts,2);
  assert.equal(s.row(2).attempts,1);
  assert.equal(s.issue().stage,'done');
});

test('ambiguous replies and interrupted attempts never replay, explicit 403 blocks and 400 fails',async t=>{
  const s=fixture(t);
  await s.approved(5);
  s.sqlite.exec("UPDATE weekly_queue SET state='sending',due=unixepoch(),attempts=1 WHERE chat_id='1'");
  s.reply(async body=>{
    if(body.chat_id==='2')throw new Error('timeout');
    if(body.chat_id==='3'||body.chat_id==='4')return Response.json({ok:false,error_code:body.chat_id==='3'?403:400});
    return Response.json({ok:true});
  });
  await dispatchWeekly(s.env);
  assert.equal(s.issue().stage,'sending');
  s.advance(301);
  await dispatchWeekly(s.env);
  assert.deepEqual([1,2,3,4,5].map(c=>s.row(c).state),['unknown','unknown','blocked','failed','sent']);
  assert.equal(s.customers().length,4);
  assert.match(s.messages.at(-1).text,/Berjaya: 1 · Gagal: 1 · Disekat: 1\nTidak pasti: 2/);
  assert.equal(s.sqlite.prepare("SELECT enabled FROM telegram_alert_settings WHERE chat_id='3'").get()!.enabled,0);
});

test('stop and binding change during delivery exclude later recipients even after re-opt-in',async t=>{
  const s=fixture(t);
  await s.approved(3);
  s.reply(async body=>{
    if(body.chat_id==='1'){
      await setTelegramAlerts(s.db,'2',false,300,base+10);
      await setTelegramAlerts(s.db,'2',true,301,base+11);
      await weeklyPreference(s.db,'2','mingguan',base+12,302);
      s.sqlite.exec("UPDATE users SET telegram_id=NULL WHERE id='fake3'");
    }
    return Response.json({ok:true});
  });
  await dispatchWeekly(s.env);
  assert.equal(s.customers().length,1);
  assert.equal(s.row(2).state,'skipped');
  assert.equal(s.row(3).state,'skipped');
});

test('bounded batches resume across ticks, stale jobs expire without sending',async t=>{
  const s=fixture(t);
  await s.approved(9);
  await dispatchWeekly(s.env);
  assert.ok(s.customers().length>0 && s.customers().length<9);
  const sent=s.customers().length;
  s.advance(6*86400);
  await weeklyTick(s.env,false);
  assert.equal(s.issue().stage,'done');
  assert.equal(s.customers().length,sent);
  assert.equal(s.row(9).state,'skipped');
});

test('opt-out in flight followed by new opt-in cannot revive a 429 retry',async t=>{
  const s=fixture(t);
  await s.approved(1);
  s.reply(async body=>{
    if(body.chat_id==='1'){
      await setTelegramAlerts(s.db,'1',false,301,base+2);
      await setTelegramAlerts(s.db,'1',true,302,base+3);
      await weeklyPreference(s.db,'1','mingguan',base+4,304);
      return Response.json({ok:false,error_code:429,parameters:{retry_after:30}});
    }
    return Response.json({ok:true});
  });
  await dispatchWeekly(s.env);
  s.advance(60);
  await dispatchWeekly(s.env);
  assert.equal(s.customers().length,1);
  assert.equal(s.row(1).state,'skipped');
});

test('owner refresh invalidates prior confirm and fresh review rebuilds consent snapshot',async t=>{
  const s=fixture(t);
  await s.member(1);
  await weeklyTick(s.env,true);
  await s.callback(s.button('review'));
  const old=s.button('send');
  await s.callback(s.button('refresh'));
  await s.callback(old);
  assert.equal(s.issue().stage,'draft');
  assert.equal(s.row(1),undefined);
  assert.equal(s.customers().length,0);
});

test('expired lease after interruption resumes only unattempted customers across batches',async t=>{
  const s=fixture(t);
  await s.approved(12);
  s.sqlite.exec("UPDATE weekly_dispatch SET holder='interrupted',lease_until=unixepoch()+90");
  await dispatchWeekly(s.env);
  assert.equal(s.customers().length,0);
  s.advance(91);
  for(let i=0;i<4;i++)await weeklyTick(s.env,false);
  assert.equal(s.customers().length,12);
  assert.equal(new Set(s.customers().map(x=>x.chat_id)).size,12);
  assert.equal(s.issue().stage,'done');
});

test('no sendable draft on timed-out source, no stale button after week rollover',async t=>{
  const s=fixture(t);
  t.mock.method(AbortSignal,'timeout',()=>AbortSignal.abort());
  s.fail('network');
  await weeklyTick(s.env,true);
  assert.match(s.issue().body,/masa tamat/);
  s.advance(7*86400);
  assert.equal(await act(s.env,'77',s.button('refresh')),false);
});

test('a fresh /notify does not undo a late older /stop for weekly deliveries',async t=>{
  const s=fixture(t);
  await s.member(1);
  s.advance(4);
  await s.cmd(1,'/notify');
  await s.cmd(1,'/stop',{date:base+3});
  assert.equal(s.sqlite.prepare('SELECT enabled FROM telegram_alert_settings').get()!.enabled,1);
  assert.equal(s.sqlite.prepare('SELECT * FROM weekly_audience').get(),undefined);
});

test('0014 upgrade preserves 0013 subscribers and account data without enrolling anyone',async t=>{
  const {sqlite,db}=createD1Shim('0014');
  t.after(()=>sqlite.close());
  sqlite.exec("PRAGMA foreign_keys=ON; UPDATE users SET telegram_id='42' WHERE id='user_demo_ref'");
  const date=Math.floor(Date.now()/1000)+2;
  assert.equal(await setTelegramAlerts(db,'42',true,1,date),'enabled');
  const snapshot=()=>['users','telegram_alert_settings','telegram_alerts','coupons','wheel_spins'].map(table=>
    sqlite.prepare('SELECT * FROM '+table).all());
  const before=snapshot();
  sqlite.exec(readFileSync(new URL('../migrations/0014_weekly_info.sql',import.meta.url),'utf8'));
  assert.deepEqual(snapshot(),before);
  assert.equal(sqlite.prepare('SELECT * FROM weekly_audience').get(),undefined);
  await weeklyPreference(db,'42','mingguan',date+1,2);
  assert.equal(sqlite.prepare('SELECT chat_id FROM weekly_audience').get()!.chat_id,'42');
  await setTelegramAlerts(db,'42',false,3,date+2);
  assert.equal(sqlite.prepare('SELECT * FROM weekly_audience').get(),undefined);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('expired approval buttons are inert even when the next week already has a draft',async t=>{
  const s=fixture(t);
  await s.member(1);
  await weeklyTick(s.env,true);
  await s.callback(s.button('review'));
  const old=s.button('send');
  s.advance(7*86400);
  s.price.date='2026-12-31';
  s.fx.data.forEach(item=>item.rate.date='2026-12-31');
  await weeklyTick(s.env,true);
  await s.callback(old);
  assert.equal(s.issue().stage,'draft');
  assert.equal(s.customers().length,0);
});

test('owner 429 defers the preview and a later owner command can read the same draft',async t=>{
  const s=fixture(t);
  s.reply(async()=>Response.json({ok:false,error_code:429,parameters:{retry_after:90}}));
  await weeklyTick(s.env,true);
  const token=s.issue().token;
  s.advance(89);
  await weeklyTick(s.env,false);
  assert.equal(s.messages.length,1);
  s.advance(1);
  s.reply(async()=>Response.json({ok:true}));
  await weeklyTick(s.env,false);
  await s.cmd(77,'/weekly');
  assert.equal(s.messages.length,3);
  assert.equal(s.issue().token,token);
  assert.deepEqual(s.messages[1].reply_markup,s.messages[2].reply_markup);
  assert.equal(s.requests.length,2);
});
