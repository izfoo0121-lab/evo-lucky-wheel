import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { app } from '../src/index.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

const pass = {
  check_status:'PASS', invoice_number:'INV-001', invoice_date:'2026-12-27',
  quantities:[{uom:'UOM_A',quantity:'10'}], issue_codes:[],
  file_sha256:'a'.repeat(64), checker_version:'CHECKER_A',
};
const review = {
  ...pass, check_status:'MANUAL_REVIEW', invoice_number:null, invoice_date:null,
  quantities:[], issue_codes:['MISSING_FIELD'], file_sha256:null,
};
const document = {file_id:'FILE_A',mime_type:'application/pdf',file_size:1024};
const message = {
  chat:{type:'private',id:42}, from:{id:42,is_bot:false}, message_id:7, date:100, document,
};
const received = '已收到，仅作核对登记。请照常在销售页发放抽奖机会。';
const base = '/api/invoice-checker/jobs';
const sellers = `INSERT INTO salesmen(id,code,name,created_at) VALUES
  ('SELLER_A','SELLER_A','SELLER_A',1),('SELLER_B','SELLER_B','SELLER_B',2)`;
const adminPath = '/api/admin/salesmen';
type Call = {url:string;init:RequestInit};
type Reply = (call:Call)=>Promise<Response>;

async function error(response: Response, status: number, code: string) {
  assert.equal(response.status,status);
  assert.equal((await response.json() as any).error.code,code);
}

async function ok(response: Response) {
  assert.equal(response.status,200);
  return await response.json() as any;
}

function setup(t: TestContext) {
  const {sqlite,db} = createD1Shim();
  t.after(()=>sqlite.close());
  let now = 1000;
  sqlite.function('unixepoch',()=>now);
  sqlite.exec(sellers);
  sqlite.exec("INSERT INTO users(id,referral_code,created_at,updated_at) VALUES('MEMBER_A','MEMBER_A',1,1)");
  const env = createTestEnv(db);
  env.TG_API_MODE = 'real';
  env.WEBAPP_PUBLIC_URL = undefined;
  env.INVOICE_CHECK_MODE = 'shadow';
  env.INVOICE_CHECKER_KEY = 'C'.repeat(32);
  const calls: Call[] = [];
  const messages: string[] = [];
  let reply: Reply = async ()=>Response.json({ok:true});
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    const call = {url,init};
    calls.push(call);
    if (url.endsWith('/sendMessage')) messages.push(JSON.parse(String(init.body)).text);
    return reply(call);
  });
  const admin = {'X-Admin-Key':env.ADMIN_API_KEY!};
  const checker = {'X-Checker-Key':env.INVOICE_CHECKER_KEY};
  const request = (path:string,body?:unknown,headers:HeadersInit=admin,method=body===undefined?'GET':'PUT') =>
    app.request(path,{method,headers,body:JSON.stringify(body)},env);
  const bind = (telegramUserId:unknown='42',seller='SELLER_A') =>
    request(adminPath+'/'+seller+'/telegram',{telegramUserId});
  const webhook = (update:object,secret=env.TG_WEBHOOK_SECRET!) =>
    request('/webhook/telegram',update,{'X-Telegram-Bot-Api-Secret-Token':secret},'POST');
  const post = (update_id:number,fields:object={}) => webhook({update_id,message:{...message,...fields}});
  const job = async (suffix='',body?:unknown,headers:HeadersInit=checker) => {
    const res = await request(base+suffix,body,headers,body===undefined?'GET':'POST');
    assert.equal(res.headers.get('Cache-Control'),'private, no-store');
    return res;
  };
  const result = (id:string,body:unknown=pass)=>job('/'+id+'/result',body);
  const seed = (id='CHECK_A',update=1,time=1000) =>
    sqlite.prepare(`INSERT INTO invoice_checks(id,update_id,salesman_id,chat_id,message_id,file_id,received_at)
      VALUES(?,?,'SELLER_A','42',7,'FILE_A',?)`).run(id,update,time);
  const rows = () => sqlite.prepare('SELECT * FROM invoice_checks ORDER BY update_id').all();
  const changes = () => sqlite.prepare('SELECT total_changes() AS n').get()!.n;
  const snapshot = () => ['ticket_grants','ticket_grant_references','ticket_grant_reversals','users','telegram_alerts']
    .map(table=>sqlite.prepare('SELECT * FROM '+table+' ORDER BY 1').all());
  const before = snapshot();
  return { sqlite,env,admin,checker,request,bind,webhook,post,job,result,seed,rows,changes,snapshot,before,
    calls,messages,respond:(fn:Reply)=>{reply=fn;},advance:(seconds:number)=>{now+=seconds;} };
}

test('0017 preserves the existing rows and enforces binding, queue and completion constraints',t=>{
  const {sqlite} = createD1Shim('0017');
  t.after(()=>sqlite.close());
  sqlite.exec(sellers);
  sqlite.exec("INSERT INTO telegram_updates(update_id,received_at,sent) VALUES(1,1,1)");
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  const snapshot = () => tables.map(({name})=>sqlite.prepare('SELECT '+
    (name==='salesmen'?'id,code,name,is_active,created_at':'*')+' FROM '+name+' ORDER BY 1').all());
  const before = snapshot();
  sqlite.exec(readFileSync(new URL('../migrations/0017_invoice_shadow_checks.sql',import.meta.url),'utf8'));
  assert.deepEqual(snapshot(),before);
  assert.equal(sqlite.prepare('SELECT count(telegram_user_id) n FROM salesmen').get()!.n,0);
  const bind = sqlite.prepare("UPDATE salesmen SET telegram_user_id=? WHERE id='SELLER_A'");
  for (const bad of ['','0','-1','+1','01','1a','1 ',' 1','1.1','1'.repeat(17)]) {
    assert.throws(()=>bind.run(bad),/CHECK/);
  }
  bind.run('1'.repeat(16));
  assert.throws(()=>sqlite.prepare("UPDATE salesmen SET telegram_user_id=? WHERE id='SELLER_B'").run('1'.repeat(16)),/UNIQUE/);
  bind.run(null);
  const insert = sqlite.prepare(`INSERT INTO invoice_checks(id,update_id,salesman_id,chat_id,message_id,file_id,received_at,reference_key)
    VALUES(?,?,?,'42',7,'FILE_A',1,'INV001')`);
  insert.run('CHECK_A',1,'SELLER_A');
  insert.run('CHECK_B',2,'SELLER_B');
  assert.throws(()=>insert.run('CHECK_C',1,'SELLER_B'),/UNIQUE/);
  assert.throws(()=>insert.run('CHECK_C',3,'UNKNOWN'),/FOREIGN KEY/);
  for (const state of ['checked_at=1',"result_json='{}'","check_status='PASS'",
      "check_status='PASS',checked_at=1","check_status='OTHER',result_json='{}',checked_at=1"]) {
    assert.throws(()=>sqlite.exec('UPDATE invoice_checks SET '+state),/CHECK/);
  }
  assert.equal(sqlite.prepare("SELECT count(*) n FROM sqlite_master WHERE type='index' AND name IN ('salesmen_telegram_user','invoice_checks_pending','invoice_checks_reference')").get()!.n,3);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('only admin can bind a safe decimal ID, repeat it, transfer after unbinding or win a race',async t=>{
  const s = setup(t);
  const path = adminPath+'/SELLER_A/telegram';
  for (const headers of [{},s.checker,{Authorization:'Bearer '+s.env.ADMIN_API_KEY}]) {
    await error(await s.request(path,{telegramUserId:'42'},headers),403,'ADMIN_FORBIDDEN');
  }
  for (const body of [null,{},[],42,{telegramUserId:42},...['',true,{},[],'0','01','-1','1.2','1e2','42 ','42\n',
    '１','1'.repeat(17),String(Number.MAX_SAFE_INTEGER+1)].map(telegramUserId=>({telegramUserId}))]) {
    await error(await s.request(path,body),400,'INVALID_TELEGRAM_ID');
  }
  await error(await app.request(path,{method:'PUT',body:'{',headers:s.admin},s.env),400,'INVALID_TELEGRAM_ID');
  await error(await s.bind('42','UNKNOWN'),404,'SALESMAN_NOT_FOUND');
  const max = String(Number.MAX_SAFE_INTEGER);
  for (const id of [max,max,'42','42']) assert.equal((await ok(await s.bind(id))).salesman.telegramUserId,id);
  await error(await s.bind('42','SELLER_B'),409,'TELEGRAM_ID_IN_USE');
  assert.equal((await ok(await s.bind(null))).salesman.telegramUserId,null);
  await ok(await s.bind('42','SELLER_B'));
  const race = await Promise.all([s.bind('43'),s.bind('43','SELLER_B')]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  await error(race.find(r=>r.status===409)!,409,'TELEGRAM_ID_IN_USE');
});

test('admin projections include the binding, seller and public responses exclude it',async t=>{
  const s = setup(t);
  await ok(await s.bind());
  const path = adminPath+'/SELLER_A';
  const account = {code:'SELLER_A',password:'FIXTURE_PASSWORD'};
  const list = await ok(await s.request(adminPath));
  assert.equal(list.salesmen.find((a:any)=>a.id==='SELLER_A').telegramUserId,'42');
  for (const response of [
    await s.request(path,{isActive:true}),await s.request(path+'/acquisitions'),
    await s.request(path+'/access',{password:account.password,dailyLimit:1,totalLimit:1}),await s.request(path+'/access'),
  ]) assert.equal((await ok(response)).salesman.telegramUserId,'42');
  const login = await ok(await s.request('/api/salesman/login',account,{},'POST'));
  const auth = {Authorization:'Bearer '+login.token};
  await error(await s.request(path+'/telegram',{telegramUserId:null},auth),403,'ADMIN_FORBIDDEN');
  for (const value of [login,await ok(await s.request('/api/salesman/me',undefined,auth)),
    await ok(await s.request('/api/salesman/grants',undefined,auth)),
    await ok(await s.request('/api/wheel/prizes',undefined,{}))]) {
    assert.doesNotMatch(JSON.stringify(value),/telegramUserId|telegram_user_id/);
  }
});

test('disabled mode, bad secret, malformed or non-private updates never write or send',async t=>{
  const s = setup(t);
  await ok(await s.bind());
  const before = s.changes();
  for (const mode of [undefined,'off','SHADOW','shadow ']) {
    s.env.INVOICE_CHECK_MODE = mode;
    assert.deepEqual(await ok(await s.post(1)),{ok:true});
  }
  s.env.INVOICE_CHECK_MODE = 'shadow';
  await error(await s.webhook({update_id:1,message},'INVALID'),401,'INVALID_TG_WEBHOOK_SECRET');
  for (const update of [{update_id:1,edited_message:message},{update_id:-1,message},{update_id:1.1,message}]) {
    await ok(await s.webhook(update));
  }
  for (const fields of [
    {chat:{type:'group',id:42}},{chat:{type:'private',id:-1}},{from:{id:43}},{from:{id:42,is_bot:true}},
    {date:0},{date:'1'},{photo:[{}],document:undefined},{document:null},{document:{file_id:'FILE_A',file_name:'INV-001.pdf.exe'}},
    ...[0,-1,'1',1.5,Number.MAX_SAFE_INTEGER+1,undefined].map(message_id=>({message_id})),
    ...['',' ',null,1,'a'.repeat(513)].map(file_id=>({document:{...document,file_id}})),
    ...[-1,null,0.5,'1',Number.MAX_SAFE_INTEGER+1].map(file_size=>({document:{...document,file_size}})),
  ]) assert.deepEqual(await ok(await s.post(1,fields)),{ok:true});
  s.env.TG_BOT_TOKEN = undefined;
  await error(await s.post(1),503,'TG_CONFIG_MISSING');
  assert.equal(s.changes(),before);
  assert.equal(s.calls.length,0);
});

test('PDF intake uses server time, accepts forwards and unknown sizes, and respects the 20 MiB boundary',async t=>{
  const s = setup(t);
  await ok(await s.bind());
  const limit = 20*1024*1024;
  await ok(await s.post(1,{forward_origin:{},forward_date:1,document:{file_id:'FILE_A',file_name:'INV-001.PdF'}}));
  await ok(await s.post(2,{document:{...document,file_size:limit}}));
  await ok(await s.post(3,{document:{...document,file_size:0}}));
  await ok(await s.post(4,{document:{...document,file_size:limit+1}}));
  assert.deepEqual(s.messages.slice(0,3),[received,received,received]);
  assert.match(s.messages[3]!,/过大.*无法核对.*销售页发放/);
  assert.deepEqual(s.rows().map(r=>r.file_size),[null,limit,0]);
  const {id,...row} = s.rows()[0]!;
  assert.match(String(id),/^check_/);
  assert.deepEqual(row,{update_id:1,salesman_id:'SELLER_A',chat_id:'42',message_id:7,file_id:'FILE_A',
    file_size:null,received_at:1000,check_status:null,reference_key:null,result_json:null,checked_at:null});
  assert.deepEqual(s.snapshot(),s.before);
});

test('unbound and disabled senders receive the same neutral reply, including for oversized files',async t=>{
  const s = setup(t);
  await ok(await s.post(1));
  await ok(await s.bind());
  await ok(await s.request(adminPath+'/SELLER_A',{isActive:false}));
  await ok(await s.post(2));
  await ok(await s.post(3,{document:{...document,file_size:21*1024*1024}}));
  assert.equal(s.messages.length,3);
  assert.equal(new Set(s.messages).size,1);
  assert.equal(s.messages[0]!, 'Fail ini tidak dapat diproses. Jika tersalah hantar, abaikan mesej ini.\n此文件无法处理。如为误发，请忽略此消息。');
  assert.doesNotMatch(s.messages[0]!,/停用|SELLER|绑定|管理|销售|后台|工作台|Telegram ID|admin|jurujual|kakitangan/i);
  assert.deepEqual(s.rows(),[]);
});

test('concurrent Telegram deliveries share a claim and replies follow a durable insert',async t=>{
  const s = setup(t);
  await ok(await s.bind());
  let queuedAtSend = 0;
  s.respond(async ()=>{
    queuedAtSend = s.rows().length;
    return Response.json({ok:true});
  });
  const pair = await Promise.all([s.post(1),s.post(1)]);
  assert.ok(pair.every(r=>r.status===200 || (r.status===503 && r.headers.has('Retry-After'))));
  assert.equal(queuedAtSend,1);
  await ok(await s.post(1));
  assert.deepEqual(s.messages,[received]);
  assert.equal(s.rows().length,1);
  assert.equal(s.sqlite.prepare('SELECT sent FROM telegram_updates').get()!.sent,1);
});

test('429 and chat cooldown keep both queued documents, even after unbinding and rebinding',async t=>{
  const s = setup(t);
  await ok(await s.bind());
  s.respond(async ()=>Response.json({ok:false,error_code:429,parameters:{retry_after:15}},{status:429}));
  const first = await s.post(1);
  assert.equal(first.status,503);
  assert.equal(first.headers.get('retry-after'),'15');
  for (const id of [1,2]) assert.equal((await s.post(id)).status,503);
  const initial = s.rows();
  assert.equal(initial.length,2);
  assert.equal(s.calls.length,1);
  await ok(await s.bind(null));
  s.advance(15);
  s.respond(async ()=>Response.json({ok:true}));
  await ok(await s.post(1));
  await ok(await s.bind('42','SELLER_B'));
  await ok(await s.post(2));
  await ok(await s.post(2));
  const neutral = 'Fail telah diterima. Jika tersalah hantar, abaikan mesej ini.\n已收到文件。如为误发，请忽略此消息。';
  assert.deepEqual(s.messages,[received,neutral,neutral]);
  assert.deepEqual(s.rows(),initial);
  assert.deepEqual(s.snapshot(),s.before);
});

test('failed preparation releases the claim, and retrying a transient send failure does not requeue',async t=>{
  const s = setup(t);
  await ok(await s.bind());
  s.sqlite.exec(`CREATE TEMP TRIGGER fail_once BEFORE INSERT ON invoice_checks
    BEGIN SELECT RAISE(ABORT,'fixture failure'); END;`);
  await error(await s.post(1),502,'TG_SEND_FAILED');
  assert.equal(s.calls.length,0);
  assert.equal(s.rows().length,0);
  s.sqlite.exec('DROP TRIGGER fail_once');
  s.respond(async ()=>Response.json({ok:false,error_code:500},{status:500}));
  await error(await s.post(1),502,'TG_SEND_FAILED');
  const [original] = s.rows();
  assert.ok(original);
  s.advance(1);
  s.respond(async ()=>Response.json({ok:true}));
  await ok(await s.post(1));
  await ok(await s.post(1));
  assert.deepEqual(s.rows(),[original]);
  assert.deepEqual(s.messages,[received,received]);
  assert.deepEqual(s.snapshot(),s.before);
});

test('403 and an ambiguous timeout retain the queue and never repeat delivery',async t=>{
  const s = setup(t);
  await ok(await s.bind());
  s.respond(async ()=>Response.json({ok:false,error_code:403},{status:403}));
  await ok(await s.post(1));
  await ok(await s.post(1));
  assert.equal(s.sqlite.prepare('SELECT enabled FROM telegram_alert_settings').get()!.enabled,0);
  s.respond(async ()=>{throw new Error('timeout');});
  await ok(await s.post(2));
  s.advance(90);
  await ok(await s.post(2));
  assert.deepEqual(s.messages,[received,received]);
  assert.deepEqual(s.sqlite.prepare('SELECT sent FROM telegram_updates ORDER BY update_id').all().map(r=>r.sent),[-2,-1]);
  assert.equal(s.rows().length,2);
  assert.deepEqual(s.snapshot(),s.before);
});

test('all checker endpoints require the dedicated key and disable caching, including failures',async t=>{
  const s = setup(t);
  const initial = s.changes();
  for (const [suffix,body] of [['',undefined],['/CHECK_A/file',undefined],['/CHECK_A/result',pass]] as const) {
    const key = s.env.INVOICE_CHECKER_KEY!;
    for (const config of [undefined,'C'.repeat(31)]) {
      s.env.INVOICE_CHECKER_KEY = config;
      await error(await s.job(suffix,body),503,'CHECKER_NOT_CONFIGURED');
    }
    s.env.INVOICE_CHECKER_KEY = key;
    for (const headers of [{},s.admin,{'X-Checker-Key':'D'.repeat(32)},{Authorization:'Bearer '+key},
      {'X-Checker-Key':s.env.ADMIN_API_KEY!}]) {
      await error(await s.job(suffix,body,headers),403,'CHECKER_FORBIDDEN');
    }
  }
  const preflight = await app.request(base,{method:'OPTIONS',headers:{Origin:'https://example.invalid',
    'Access-Control-Request-Method':'GET','Access-Control-Request-Headers':'X-Checker-Key'}},s.env);
  assert.doesNotMatch(preflight.headers.get('Access-Control-Allow-Headers') || '',/X-Checker-Key/i);
  assert.equal(preflight.headers.get('Cache-Control'),'private, no-store');
  await error(await s.job('/MISSING/file'),404,'CHECK_NOT_FOUND');
  await error(await s.result('MISSING'),404,'CHECK_NOT_FOUND');
  assert.equal(s.calls.length,0);
  assert.equal(s.changes(),initial);
});

test('GET jobs is read-only, bounded, sorted by received time then ID, and projects only pending fields',async t=>{
  const s = setup(t);
  s.env.INVOICE_CHECK_MODE = undefined;
  for (let i=55;i>=1;i--) s.seed('CHECK_'+String(i).padStart(2,'0'),i,i===55?1:2);
  await ok(await s.result('CHECK_01'));
  const before = s.changes();
  for (const limit of ['','0','-1','51','1.1','1e1','0x10','%201','NaN']) {
    await error(await s.job('?limit='+limit),400,'INVALID_PAGINATION');
  }
  const jobs = (await ok(await s.job())).jobs;
  assert.equal(jobs.length,20);
  assert.deepEqual(jobs.slice(0,2),[
    {id:'CHECK_55',salesman_code:'SELLER_A',received_at:1,file_size:null},
    {id:'CHECK_02',salesman_code:'SELLER_A',received_at:2,file_size:null},
  ]);
  assert.deepEqual((await ok(await s.job('?limit=1'))).jobs,jobs.slice(0,1));
  assert.equal((await ok(await s.job('?limit=50'))).jobs.length,50);
  assert.equal(s.changes(),before);
});

test('private PDF flows from webhook to streamed review, completed jobs can be downloaded again without any grant or notification',async t=>{
  const s = setup(t);
  await ok(await s.bind());
  await ok(await s.post(1));
  s.env.INVOICE_CHECK_MODE = 'off';
  const [job] = (await ok(await s.job())).jobs;
  assert.deepEqual(job,{id:s.rows()[0]!.id,salesman_code:'SELLER_A',received_at:1000,file_size:1024});
  let upstream: ReadableStreamDefaultController<Uint8Array>;
  const info = {ok:true,result:{file_path:'documents/INV-001.pdf'}};
  s.respond(async call=>call.url.endsWith('/getFile') ? Response.json(info) :
    new Response(new ReadableStream<Uint8Array>({start(controller){
      upstream = controller;
      controller.enqueue(new Uint8Array([1,2]));
    }}),{headers:{'Content-Disposition':'FILE_A','X-Upstream':s.env.TG_BOT_TOKEN!}}));
  for (const round of [1,2]) {
    const file = await s.job('/'+job.id+'/file');
    assert.equal(file.status,200);
    assert.equal(file.headers.get('Content-Type'),'application/pdf');
    assert.equal(file.headers.get('Content-Disposition'),`attachment; filename="${job.id}.pdf"`);
    assert.equal(file.headers.get('X-Content-Type-Options'),'nosniff');
    assert.ok(!JSON.stringify([...file.headers]).includes(s.env.TG_BOT_TOKEN!));
    assert.doesNotMatch(JSON.stringify([...file.headers]),/FILE_A|api\.telegram|INV-001/);
    const [metadata,download] = s.calls.slice(-2);
    assert.match(metadata!.url,/\/getFile$/);
    assert.deepEqual(JSON.parse(String(metadata!.init.body)),{file_id:'FILE_A'});
    assert.match(download!.url,/\/documents\/INV-001\.pdf$/);
    for (const call of [metadata!,download!]) {
      assert.equal(call.init.redirect,'manual');
      assert.ok(call.init.signal);
    }
    // The second half is not available until after the caller receives the first.
    const reader = file.body!.getReader();
    assert.deepEqual((await reader.read()).value,new Uint8Array([1,2]));
    upstream!.enqueue(new Uint8Array([3]));
    upstream!.close();
    assert.deepEqual((await reader.read()).value,new Uint8Array([3]));
    assert.ok((await reader.read()).done);
    const calls = s.calls.length;
    assert.deepEqual(await ok(await s.result(job.id)),{id:job.id,check_status:'PASS',checked_at:1000,replayed:round===2});
    assert.equal(s.calls.length,calls);
    assert.deepEqual(await ok(await s.job()),{jobs:[]});
  }
  assert.deepEqual(s.messages,[received]);
  assert.deepEqual(s.snapshot(),s.before);
});

test('file errors hide upstream identifiers, reject redirects and unsafe paths and never log secrets',async t=>{
  const s = setup(t);
  s.seed();
  const file = ()=>s.job('/CHECK_A/file');
  const bot = s.env.TG_BOT_TOKEN;
  s.env.TG_BOT_TOKEN = undefined;
  await error(await file(),503,'TG_CONFIG_MISSING');
  s.env.TG_BOT_TOKEN = bot;
  s.env.TG_API_MODE = 'mock';
  await error(await file(),503,'TG_CONFIG_MISSING');
  assert.equal(s.calls.length,0);
  s.env.TG_API_MODE = 'real';
  const logs: unknown[] = [];
  for (const method of ['log','warn','error'] as const) t.mock.method(console,method,(...args:unknown[])=>logs.push(args));
  const privateText = 'api.telegram.org/'+bot+'/FILE_A';
  const info = (file_path:unknown)=>Response.json({ok:true,result:{file_path}});
  const failure = async (reply:Reply,n:number)=>{
    const count = s.calls.length;
    s.respond(reply);
    const res = await file();
    const visible = JSON.stringify([...res.headers])+await res.clone().text();
    assert.doesNotMatch(visible,/api\.telegram|FILE_A/);
    assert.ok(!visible.includes(bot!));
    await error(res,502,'TELEGRAM_FILE_UNAVAILABLE');
    assert.equal(s.calls.length-count,n);
  };
  for (const path of [null,1,'','.','..','a/../b','a..b','/a','a//b','a/./b','a/','a\\b','a?x','a#b',
    'https://example.invalid/a','//example.invalid','a/%2e%2e/b','a%3fb','a\nb']) {
    await failure(async ()=>info(path),1);
  }
  for (const failed of [
    async ()=>{throw new Error(privateText);},
    async ()=>new Response(privateText,{status:302,headers:{location:'https://example.invalid'}}),
    async ()=>new Response(privateText,{status:500}),
    async ()=>new Response(null,{status:200}),
  ]) {
    await failure(failed,1);
    await failure(async ({url})=>url.endsWith('/getFile')?info('documents/INV-001.pdf'):failed(),2);
  }
  await failure(async ()=>Response.json({ok:false,description:privateText}),1);
  await failure(async ()=>new Response(privateText),1);
  await failure(async ({url})=>url.endsWith('/getFile')?info('documents/INV-001.pdf'):
    new Response(new ReadableStream({start(c){c.error(new Error(privateText));}})),2);
  let stream: ReadableStreamDefaultController<Uint8Array>;
  s.respond(async ({url})=>url.endsWith('/getFile')?info('documents/INV-001.pdf'):
    new Response(new ReadableStream<Uint8Array>({start(c){stream=c;c.enqueue(new Uint8Array([1]));}})));
  const interrupted = await file();
  assert.equal(interrupted.status,200);
  stream!.error(new Error(privateText));
  await assert.rejects(interrupted.arrayBuffer(),/Telegram file unavailable/);
  assert.deepEqual(logs,[]);
});

test('download timeout resets for each chunk, excludes client backpressure and aborts a stalled upstream',async t=>{
  const s = setup(t);
  s.seed();
  t.mock.timers.enable({apis:['setTimeout']});
  let stream: ReadableStreamDefaultController<Uint8Array>;
  s.respond(async ({url,init})=>{
    if (url.endsWith('/getFile')) return Response.json({ok:true,result:{file_path:'documents/INV-001.pdf'}});
    return new Response(new ReadableStream<Uint8Array>({start(c){
      stream=c;
      c.enqueue(new Uint8Array([1]));
      init.signal!.addEventListener('abort',()=>c.error(new Error('timeout')));
    }}));
  });
  const file = await s.job('/CHECK_A/file');
  const signal = s.calls.at(-1)!.init.signal!;
  t.mock.timers.tick(60000);
  assert.equal(signal.aborted,false);
  const reader = file.body!.getReader();
  for (let i=1;i<=3;i++) {
    assert.deepEqual((await reader.read()).value,new Uint8Array([i]));
    // Let the stream finish the previous pull and start the next upstream read before advancing time.
    await new Promise<void>(resolve=>setImmediate(resolve));
    t.mock.timers.tick(10000);
    assert.equal(signal.aborted,false);
    stream!.enqueue(new Uint8Array([i+1]));
  }
  assert.deepEqual((await reader.read()).value,new Uint8Array([4]));
  const pending = reader.read();
  await new Promise<void>(resolve=>setImmediate(resolve));
  t.mock.timers.tick(16000);
  assert.ok(signal.aborted);
  await assert.rejects(pending,/Telegram file unavailable/);
});

test('result upload enforces the byte limit while streaming, even with a false or absent Content-Length',async t=>{
  const s = setup(t);
  s.seed();
  const upload = (body:BodyInit|null,length?:string)=>app.request(base+'/CHECK_A/result',{
    method:'POST',body,headers:{...s.checker,...(length?{'Content-Length':length}:{})},duplex:'half',
  } as RequestInit,s.env);
  const encode = (input:string)=>new TextEncoder().encode(input);
  const raw = JSON.stringify({...review,invoice_number:'示例'});
  const padded = raw+' '.repeat(16384-encode(raw).length);
  const chunks = (size:number)=>new ReadableStream({start(c){
    const bytes = encode(padded+' '.repeat(size));
    c.enqueue(bytes.subarray(0,8192));
    c.enqueue(bytes.subarray(8192));
    c.close();
  }});
  for (const data of [null,'','{','null','1','[]','"x"',new Uint8Array([255]),chunks(1)]) {
    await error(await upload(data),400,'INVALID_CHECK_RESULT');
  }
  await error(await upload(chunks(1),'1'),400,'INVALID_CHECK_RESULT');
  assert.equal(s.rows()[0]!.check_status,null);
  await ok(await upload(chunks(0)));
});

test('result rejects missing, extra and invalid fields, including nested values and temporary PASS references',async t=>{
  const s = setup(t);
  s.seed();
  const bad = (fields:object)=>errorResponse({...pass,...fields});
  const errorResponse = async (data:unknown)=>error(await s.result('CHECK_A',data),400,'INVALID_CHECK_RESULT');
  for (const key of Object.keys(pass)) await bad({[key]:undefined});
  await bad({extra:1});
  for (const check_status of ['pass','OTHER',null,1,'DUPLICATE','REJECTED','MANUAL_REVIEW']) await bad({check_status});
  for (const invoice_number of [null,'ab','\tINV-001','INV!001','tmp-001','TMP 001','tmp/001','TMP.001','TMP_001',
      'Tmp'+'f'.repeat(32)]) await bad({invoice_number});
  for (const invoice_number of [42,'','  ','x'.repeat(81),'A\u0000B','A\u007fB','A\nB']) await errorResponse({...review,invoice_number});
  for (const invoice_date of [null,'2026-02-29','2026-11-31','2024-13-01','0000-01-01','2026-1-01','2026-12-27Z',42]) await bad({invoice_date});
  for (const file_sha256 of [null,'F'.repeat(64),'a'.repeat(63),'a'.repeat(65),'z'.repeat(64),123]) await bad({file_sha256});
  for (const checker_version of ['','v1/2','a'.repeat(65),null,1]) await bad({checker_version});
  for (const quantities of [null,{},[],[null],[[]],[{}],[{quantity:'1'}],[{uom:'UOM_A'}],
      [{...pass.quantities[0],extra:0}],pass.quantities.concat(pass.quantities),
      Array.from({length:51},(_,i)=>({uom:'UOM_'+i,quantity:'1'}))]) await bad({quantities});
  for (const uom of ['',null,' ','u'.repeat(21),'U\nA','U\u0080A',1]) await bad({quantities:[{uom,quantity:'1'}]});
  for (const quantity of [null,1,'','0','0.0','-1','-0.1','+1','1e1',' 1','.1','1.','1,2','1'.repeat(65)]) {
    await bad({quantities:[{uom:'UOM_A',quantity}]});
  }
  await bad({issue_codes:['ISSUE_A']});
  for (const issue_codes of [null,{},[],['A'],['lowercase'],['1A'],['BAD-CODE'],[1],['A'.repeat(65)],
      ['ISSUE_A','ISSUE_A'],Array.from({length:31},(_,i)=>'ISSUE_'+i)]) await errorResponse({...review,issue_codes});
  assert.equal(s.rows()[0]!.check_status,null);
  assert.equal(s.calls.length,0);
});

test('valid boundaries, nullable fields and duplicate reference keys are preserved for review',async t=>{
  const s = setup(t);
  const cases = [
    {...pass,invoice_number:'A'.repeat(80),invoice_date:'2024-02-29',checker_version:'v'.repeat(64),
      quantities:Array.from({length:50},(_,i)=>({uom:('UOM_'+i).padEnd(20,'A'),quantity:'1'.repeat(64)}))},
    {...pass,invoice_number:'tmp123',quantities:[{uom:'UOM_A',quantity:'0.01'}]},
    {...review,issue_codes:['A'.repeat(64),...Array.from({length:29},(_,i)=>'ISSUE_'+i)]},
    {...review,check_status:'REJECTED',invoice_number:' -_./ ',quantities:[{uom:'UOM_A',quantity:'-0.25'}]},
    {...review,check_status:'DUPLICATE',invoice_number:'inv /001'},
    pass,
  ];
  for (const [i,data] of cases.entries()) {
    const id = 'CHECK_'+i;
    s.seed(id,i);
    assert.equal((await ok(await s.result(id,data))).check_status,data.check_status);
  }
  assert.deepEqual(s.rows().map(r=>r.reference_key),['A'.repeat(80),'TMP123',null,null,'INV001','INV001']);
  assert.deepEqual(s.snapshot(),s.before);
});

test('recording is atomic, stable across object key order and trimming, and preserves the first timestamp',async t=>{
  const s = setup(t);
  s.seed();
  s.seed('CHECK_B',2);
  const reordered = Object.fromEntries(Object.entries({...pass,invoice_number:'  INV-001 ',quantities:[{quantity:'10',uom:'UOM_A'}]}).reverse());
  const pair = await Promise.all([s.result('CHECK_A',reordered),s.result('CHECK_A')]);
  const receipts = await Promise.all(pair.map(ok));
  assert.deepEqual(receipts.map(r=>r.replayed).sort(),[false,true]);
  assert.equal(s.rows()[0]!.result_json,JSON.stringify(pass));
  s.advance(60);
  const before = s.changes();
  assert.deepEqual(await ok(await s.result('CHECK_A',reordered)),{id:'CHECK_A',check_status:'PASS',checked_at:1000,replayed:true});
  await error(await s.result('CHECK_A',{...pass,checker_version:'CHECKER_B'}),409,'CHECK_ALREADY_RECORDED');
  assert.equal(s.changes(),before);
  const race = await Promise.all([s.result('CHECK_B'),s.result('CHECK_B',review)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  await error(race.find(r=>r.status===409)!,409,'CHECK_ALREADY_RECORDED');
  const winner = await ok(race.find(r=>r.ok)!);
  assert.equal(winner.replayed,false);
  assert.equal(s.rows()[1]!.check_status,winner.check_status);
  assert.equal(s.calls.length,0);
  assert.deepEqual(s.snapshot(),s.before);
});

test('documented read-only SQL runs against 0017 and distinguishes active, mismatched, reversed and absent grants',async t=>{
  const s = setup(t);
  const doc = readFileSync(new URL('../../../docs/invoice-shadow-check.md',import.meta.url),'utf8');
  const sql = doc.match(/```sql\r?\n([\s\S]+?)```/)![1]!;
  for (let i=1;i<=5;i++) {
    const id = 'CHECK_'+i;
    s.seed(id,i);
    if (i<5) await ok(await s.result(id,{...pass,invoice_number:'INV-00'+i}));
  }
  assert.deepEqual(s.sqlite.prepare(sql).all().map(r=>r.grant_status),Array(4).fill('未发放'));
  // Feed the real 0016 view definition from read-only fixtures, without writing any grant tables.
  const view = s.sqlite.prepare("SELECT sql FROM sqlite_master WHERE name='active_ticket_grant_invoices'").get()!.sql as string;
  s.sqlite.exec(`CREATE TEMP VIEW active_ticket_grant_invoices AS
    WITH ticket_grants(id,user_id,member_code,salesman_id,purchase_quantity,created_at,sale_reference) AS (VALUES
      ('GRANT_A','MEMBER_A','MEMBER_A','SELLER_A',3,1,'inv/001'),
      ('GRANT_B','MEMBER_A','MEMBER_A','SELLER_B',10,1,'INV_002'),
      ('GRANT_C','MEMBER_A','MEMBER_A','SELLER_A',10,1,'INV-003')),
    ticket_grant_reversals(grant_id) AS (VALUES ('GRANT_C'))
    ${view.slice(view.indexOf('SELECT'))};
    PRAGMA query_only=ON;`);
  const compared = s.sqlite.prepare(sql).all();
  assert.deepEqual(compared.map(r=>r.grant_status),['已发放','销售员不一致','未发放','未发放']);
  assert.deepEqual(JSON.parse(String(compared[0]!.invoice_quantities)),pass.quantities);
  assert.deepEqual(compared.map(r=>r.granted_quantity),[3,10,null,null]);
  assert.deepEqual(s.snapshot(),s.before);
});
