import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import worker, {app} from '../src/index.ts';
import {signJwt} from '../src/lib/crypto.ts';
import {createSalesman} from '../src/services/salesman.service.ts';
import {dispatchTelegramAlerts,setTelegramAlerts} from '../src/services/telegram-alerts.ts';
import {createGrant,updateAccess} from '../src/services/ticket-grants.service.ts';
import {createD1Shim,createTestEnv,wheelPreview} from './d1-test-utils.ts';

async function setup(t:TestContext) {
  const {db,sqlite}=createD1Shim();
  t.after(()=>sqlite.close());
  const env=createTestEnv(db);
  const uid='user_demo_ref';
  const subscribedAt=Math.floor(Date.now()/1000);
  sqlite.function('unixepoch',()=>subscribedAt-1);
  sqlite.prepare("UPDATE users SET telegram_id='42',intro_available=1,spin_tickets=1,purchase_tickets=0 WHERE id=?").run(uid);
  sqlite.function('unixepoch',()=>subscribedAt);
  assert.equal(await setTelegramAlerts(db,'42',true,1,subscribedAt),'enabled');
  env.WEBAPP_PUBLIC_URL='https://club.example/';
  env.TG_API_MODE='real';
  const messages:any[]=[];
  let reply=async()=>Response.json({ok:true});
  t.mock.method(globalThis,'fetch',async (_:unknown,init:RequestInit)=>{
    messages.push(JSON.parse(String(init.body)));
    return reply();
  });
  const queue=(id='demo',cents=200)=>sqlite.prepare(`INSERT INTO coupons(id,code,prize_id,title,user_id,discount_cents,status,starts_at,expires_at,created_at)
    VALUES (?,'INTERNAL-'||?,'club_1_1','private','user_demo_ref',?,'ISSUED',unixepoch(),unixepoch()+100000,unixepoch())`).run(id,id,cents);
  const state=(kind='VOUCHER')=>sqlite.prepare('SELECT state,attempts,due_at-unixepoch() AS wait FROM telegram_alerts WHERE kind=?').get(kind)!;
  const jobs:Promise<unknown>[]=[];
  const ctx={waitUntil:(p:Promise<unknown>)=>jobs.push(p),passThroughOnException(){}};
  const preview=await wheelPreview(env);
  const token=await signJwt({role:'user',sub:uid},env.JWT_SECRET);
  const spin=()=>app.request('/api/wheel/spin',{
    method:'POST',headers:{Authorization:'Bearer '+token,'Idempotency-Key':'spin-test-1'},
    body:JSON.stringify({preview}),
  },env,ctx as any);
  const cron=()=>worker.scheduled({cron:'*/5 * * * *'} as ScheduledEvent,env,ctx as any);
  return {messages,sqlite,db,env,queue,state,spin,cron,jobs,subscribedAt,respond:(fn:typeof reply)=>{reply=fn;}};
}

test('a real spin responds before the Telegram job completes; retries of the spin do not send twice',async t=>{
  const s=await setup(t);
  let release!:(value:Response)=>void;
  const paused=new Promise<Response>(resolve=>{release=resolve;});
  s.respond(()=>paused);
  const first=await s.spin();
  assert.equal(first.status,200);
  assert.equal(s.jobs.length,1);
  release(Response.json({ok:true}));
  await Promise.all(s.jobs);
  assert.equal((await s.spin()).status,200);
  await Promise.all(s.jobs);
  assert.equal(s.messages.length,1);
  assert.equal(s.state().state,'sent');
  assert.equal(s.messages[0].chat_id,'42');
  assert.match(s.messages[0].text,/Anda menerima baucar RM/);
  assert.match(s.messages[0].text,/waktu Malaysia/);
  assert.match(s.messages[0].text,/\/stop/);
  assert.equal(new URL(s.messages[0].reply_markup.inline_keyboard[0][0].web_app.url).searchParams.get('view'),'vouchers');
});

test('concurrent drains claim once; expiry notification runs once on the dedicated schedule',async t=>{
  const s=await setup(t);
  s.queue();
  await Promise.all([dispatchTelegramAlerts(s.env),dispatchTelegramAlerts(s.env)]);
  assert.equal(s.messages.length,1);
  assert.doesNotMatch(JSON.stringify(s.messages),/INTERNAL|private|user_demo_ref/);
  assert.equal(s.state('EXPIRY').state,'pending');
  s.sqlite.exec("UPDATE coupons SET expires_at=unixepoch()+36000 WHERE id='demo'; UPDATE telegram_alerts SET due_at=unixepoch() WHERE kind='EXPIRY'");
  s.env.APP_ENV='staging';
  await s.cron();
  await Promise.all(s.jobs);
  await s.cron();
  await Promise.all(s.jobs);
  assert.equal(s.messages.length,2);
  assert.match(s.messages[1].text,/Baucar RM 2.00 anda hampir tamat tempoh/);
  assert.equal(s.state('EXPIRY').state,'sent');
});

test('scheduled delivery prioritizes one-hour receipts over 110 due expiry reminders without stalling reminders',async t=>{
  const s=await setup(t);
  let now=Math.floor(Date.now()/1000);
  s.sqlite.function('unixepoch',()=>now);
  // These vouchers were announced at issuance. Their 24-hour reminders become due together.
  s.sqlite.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<110)
    INSERT INTO coupons(id,code,prize_id,title,user_id,discount_cents,status,starts_at,expires_at,created_at)
    SELECT 'old-'||n,'OLD-'||n,'club_1_1','old','user_demo_ref',200,'ISSUED',unixepoch(),unixepoch()+90000,unixepoch()
    FROM ids;
    UPDATE telegram_alerts SET state='sent',attempts=1 WHERE kind='VOUCHER'`);
  now+=3600;
  assert.equal(s.sqlite.prepare("SELECT count(*) n FROM telegram_alerts WHERE kind='EXPIRY' AND state='pending' AND due_at=unixepoch()").get()!.n,110);
  s.queue();
  const {salesman}=await createSalesman(s.env,{name:'EVO',code:'EVO01'});
  await updateAccess(s.env,salesman.id,{password:crypto.randomUUID(),dailyLimit:10,totalLimit:10});
  await createGrant(s.env,salesman.id,1,{memberCode:'DEMO888',saleReference:'INV-001',purchaseQuantity:1},'grant-001');

  // At eight sends per five minutes, FIFO can only reach 96 reminders before both receipts expire.
  for (let tick=0;tick<=12;tick++) {
    await dispatchTelegramAlerts(s.env,true);
    now+=300;
  }
  assert.deepEqual(s.sqlite.prepare("SELECT state FROM telegram_alerts WHERE kind='GRANT' OR (kind='VOUCHER' AND source_id='demo')").all().map(r=>r.state),['sent','sent']);
  const firstTwo=s.messages.slice(0,2).map(m=>m.text).join('\n');
  assert.match(firstTwo,/Anda menerima baucar/);
  assert.match(firstTwo,/1 putaran baharu/);
  assert.ok(s.messages.some(m=>m.text.includes('hampir tamat tempoh')));
});

test('repeat opt-in during a 429 preserves the pending voucher and its retry_after',async t=>{
  const s=await setup(t);
  let now=s.subscribedAt+1;
  s.sqlite.function('unixepoch',()=>now);
  s.queue();
  s.respond(async()=>{
    assert.equal(await setTelegramAlerts(s.db,'42',true,2,now),'enabled');
    assert.equal(s.sqlite.prepare("SELECT update_id FROM telegram_alert_settings WHERE chat_id='42'").get()!.update_id,2);
    return Response.json({ok:false,error_code:429,parameters:{retry_after:180}},{status:429});
  });
  await dispatchTelegramAlerts(s.env);
  assert.equal(s.state().state,'pending');
  assert.equal(s.state().wait,180);
  s.respond(async()=>Response.json({ok:true}));
  now+=179;
  await dispatchTelegramAlerts(s.env);
  assert.equal(s.messages.length,1);
  now++;
  await dispatchTelegramAlerts(s.env);
  assert.equal(s.state().state,'sent');
  assert.equal(s.state().attempts,2);
  assert.equal(s.messages.length,2);
});

for (const retry of [false,true]) {
  const event=retry?'block after a 429':'same-second /stop';
  test(`late ${event} after /notify cancels only the previous subscription's voucher and expiry`,async t=>{
    const s=await setup(t);
    let now=s.subscribedAt+1;
    s.sqlite.function('unixepoch',()=>now);
    s.queue();
    if (retry) {
      s.respond(async()=>Response.json({ok:false,error_code:429,parameters:{retry_after:180}},{status:429}));
      await dispatchTelegramAlerts(s.env);
      assert.equal(s.state().wait,180);
      assert.equal(s.messages.length,1);
      s.respond(async()=>Response.json({ok:true}));
    }
    const stoppedAt=now;
    if (retry) now++;
    // Telegram recorded the stop first, but the newer /notify reached D1 first.
    assert.equal(await setTelegramAlerts(s.db,'42',true,3,now),'enabled');
    s.queue('new',500);
    await setTelegramAlerts(s.db,'42',false,2,stoppedAt);
    await setTelegramAlerts(s.db,'42',false,2,stoppedAt);
    const setting=s.sqlite.prepare("SELECT enabled,update_id FROM telegram_alert_settings WHERE chat_id='42'").get()!;
    assert.equal(setting.enabled,1);
    assert.equal(setting.update_id,3);

    now+=180;
    await dispatchTelegramAlerts(s.env,true);
    now+=86400;
    await dispatchTelegramAlerts(s.env,true);
    const delivered=s.messages.slice(retry?1:0);
    assert.equal(delivered.length,2);
    assert.match(delivered[0].text,/Anda menerima baucar RM 5\.00/);
    assert.match(delivered[1].text,/Baucar RM 5\.00 anda hampir tamat tempoh/);
    const previous=s.sqlite.prepare("SELECT state FROM telegram_alerts WHERE source_id='demo'").all();
    assert.deepEqual(previous.map(r=>r.state),['cancelled','cancelled']);
  });
}

test('explicit rate rejection respects retry_after, then succeeds without duplicating the event',async t=>{
  const s=await setup(t);
  s.queue();
  s.respond(async()=>Response.json({ok:false,error_code:429,parameters:{retry_after:180}},{status:429}));
  await dispatchTelegramAlerts(s.env);
  assert.equal(s.state().state,'pending');
  assert.ok(Number(s.state().wait)>100);
  await dispatchTelegramAlerts(s.env);
  assert.equal(s.messages.length,1);
  s.sqlite.function('unixepoch',()=>s.subscribedAt+180);
  s.respond(async()=>Response.json({ok:true}));
  await dispatchTelegramAlerts(s.env);
  assert.equal(s.state().state,'sent');
  assert.equal(s.state().attempts,2);
});

test('ambiguous transport failures never retry a possibly delivered message or roll back a reward',async t=>{
  const s=await setup(t);
  s.respond(async()=>{throw new Error('lost response');});
  assert.equal((await s.spin()).status,200);
  await Promise.all(s.jobs);
  assert.equal(s.state().state,'unknown');
  await dispatchTelegramAlerts(s.env,true);
  assert.equal(s.messages.length,1);
  assert.equal(s.sqlite.prepare("SELECT COUNT(*) AS n FROM coupons WHERE user_id='user_demo_ref'").get()!.n,1);
});

test('a blocked bot disables further reminders; opt-out during retry cannot revive a notification',async t=>{
  const s=await setup(t);
  s.queue();
  s.respond(async()=>Response.json({ok:false,error_code:403},{status:403}));
  await dispatchTelegramAlerts(s.env);
  assert.equal(s.state().state,'failed');
  assert.equal(s.state('EXPIRY').state,'cancelled');
  assert.equal(s.sqlite.prepare('SELECT enabled FROM telegram_alert_settings').get()!.enabled,0);
  await setTelegramAlerts(s.db,'42',true,2,s.subscribedAt+1);
  s.respond(async()=>{
    await setTelegramAlerts(s.db,'42',false,3,s.subscribedAt+2);
    return Response.json({ok:false,error_code:429},{status:429});
  });
  assert.equal((await s.spin()).status,200);
  await Promise.all(s.jobs);
  assert.equal(s.sqlite.prepare("SELECT count(*) AS n FROM telegram_alerts WHERE state='pending'").get()!.n,0);
});

test('no dispatch for unconfigured bots, expired deadlines, or suspended recipients',async t=>{
  const s=await setup(t);
  s.queue();
  await dispatchTelegramAlerts({...s.env,TG_API_MODE:'mock'});
  await dispatchTelegramAlerts({...s.env,TG_BOT_TOKEN:undefined});
  assert.equal(s.state().attempts,0);
  s.sqlite.exec("UPDATE telegram_alerts SET deadline=unixepoch() WHERE kind='VOUCHER'");
  await dispatchTelegramAlerts(s.env,true);
  assert.equal(s.state().state,'cancelled');
  s.sqlite.exec("UPDATE users SET status='SUSPENDED' WHERE telegram_id='42'");
  await dispatchTelegramAlerts(s.env,true);
  assert.equal(s.state('EXPIRY').state,'cancelled');
  assert.equal(s.messages.length,0);
});

test('stop and opt back in between claim and delivery cannot revive a previous subscription',async t=>{
  const s=await setup(t);
  s.queue();
  s.sqlite.exec(`CREATE TRIGGER change_subscription AFTER UPDATE OF state ON telegram_alerts
    WHEN NEW.state='sending' BEGIN
      UPDATE telegram_alert_settings SET enabled=0,update_id=2 WHERE chat_id='42';
      UPDATE telegram_alert_settings SET enabled=1,update_id=3 WHERE chat_id='42';
    END;`);
  await dispatchTelegramAlerts(s.env);
  assert.equal(s.messages.length,0);
  assert.equal(s.state().state,'cancelled');
  assert.equal(s.state('EXPIRY').state,'cancelled');
});

test('a delayed opt-in from before a delivery 403 cannot restore reminders even without a block update',async t=>{
  const s=await setup(t);
  let now=s.subscribedAt+10;
  s.sqlite.function('unixepoch',()=>now);
  s.queue();
  s.respond(async()=>Response.json({ok:false,error_code:403},{status:403}));
  await dispatchTelegramAlerts(s.env);
  const refusedAt=now;
  now+=10;
  assert.equal(await setTelegramAlerts(s.db,'42',true,2,refusedAt-1),'disabled');
  assert.equal(await setTelegramAlerts(s.db,'42',true,3,refusedAt),'disabled');
  assert.equal(s.state('EXPIRY').state,'cancelled');
  assert.equal(await setTelegramAlerts(s.db,'42',true,4,now),'enabled');
  assert.equal(s.state('EXPIRY').state,'cancelled');
});

test('a 429 cannot bring back a sending voucher across a real stop and new opt-in',async t=>{
  const s=await setup(t);
  s.queue();
  s.respond(async()=>{
    assert.equal(await setTelegramAlerts(s.db,'42',false,2,s.subscribedAt+1),'disabled');
    assert.equal(await setTelegramAlerts(s.db,'42',true,3,s.subscribedAt+2),'enabled');
    return Response.json({ok:false,error_code:429,parameters:{retry_after:180}},{status:429});
  });
  await dispatchTelegramAlerts(s.env);
  assert.equal(s.state().state,'cancelled');
  assert.equal(s.state('EXPIRY').state,'cancelled');
  assert.equal(s.messages.length,1);
});

test('a 429 on one receipt also delays other jobs for that chat without spending attempts',async t=>{
  const s=await setup(t);
  let now=s.subscribedAt+1;
  s.sqlite.function('unixepoch',()=>now);
  s.queue();
  s.queue('other',300);
  s.respond(async()=>Response.json({ok:false,error_code:429,parameters:{retry_after:90}},{status:429}));
  await dispatchTelegramAlerts(s.env,true);
  assert.equal(s.messages.length,1);
  assert.equal(s.sqlite.prepare("SELECT attempts FROM telegram_alerts WHERE source_id='other' AND kind='VOUCHER'").get()!.attempts,0);
  s.respond(async()=>Response.json({ok:true}));
  now+=89;
  await dispatchTelegramAlerts(s.env,true);
  assert.equal(s.messages.length,1);
  now++;
  await dispatchTelegramAlerts(s.env,true);
  assert.equal(s.messages.length,3);
  assert.equal(s.sqlite.prepare("SELECT count(*) n FROM telegram_alerts WHERE state='sent'").get()!.n,2);
});

test('a rate limit registered between claim and send defers the job without spending an attempt',async t=>{
  const s=await setup(t);
  let clock=s.subscribedAt+1;
  s.sqlite.function('unixepoch',()=>clock);
  s.queue();
  s.sqlite.exec(`CREATE TRIGGER late_cooldown AFTER UPDATE OF state ON telegram_alerts
    WHEN NEW.state='sending' BEGIN
      INSERT INTO telegram_chat_limits(chat_id,retry_at) VALUES (NEW.chat_id,unixepoch()+180);
    END;`);
  await dispatchTelegramAlerts(s.env);
  assert.equal(s.messages.length,0);
  assert.equal(s.state().state,'pending');
  assert.equal(s.state().attempts,0);
  s.sqlite.exec('DROP TRIGGER late_cooldown');
  clock+=180;
  await dispatchTelegramAlerts(s.env,true);
  assert.equal(s.messages.length,1);
  assert.equal(s.state().attempts,1);
  assert.equal(s.state().state,'sent');
});

test('403 after a concurrent stop still rejects pre-refusal opt-ins on the alert path',async t=>{
  const s=await setup(t);
  const now=s.subscribedAt+10;
  s.sqlite.function('unixepoch',()=>now);
  s.queue();
  s.respond(async()=>{
    await setTelegramAlerts(s.db,'42',false,2,now-3);
    return Response.json({ok:false,error_code:403},{status:403});
  });
  await dispatchTelegramAlerts(s.env);
  assert.equal(await setTelegramAlerts(s.db,'42',true,3,now-2),'disabled');
  assert.equal(s.state().state,'cancelled');
  assert.equal(await setTelegramAlerts(s.db,'42',true,4,now+1),'enabled');
});
