import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (file: string) => readFile(new URL('../../web/public/' + file, import.meta.url), 'utf8');
const source = await read('js/customer-i18n.js');
const { translate, message } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

test('customer translations preserve dynamic identifiers and localize nested wheel results', () => {
  const result = message('Keputusan direkodkan: {0}.', message('Hadiah {0}', 3));
  assert.equal(translate(result, 'ms'), 'Keputusan direkodkan: Hadiah 3.');
  assert.equal(translate(result, 'zh'), '抽奖结果：奖品 3。');
  assert.equal(translate(result, 'en'), 'Result: Prize 3.');
  const ref = message('Rujukan: {0}. Jika nombor ini layak, minta kod daripada pentadbir dalam masa 5 minit. Tiada SMS dihantar.', 'a1234567');
  for (const lang of ['ms', 'zh', 'en']) assert.match(translate(ref, lang), /a1234567/);
});

test('H5 and Mini App customer copy includes both Chinese and English translations', async () => {
  const html = await read('index.html');
  const labels = [...html.matchAll(/>([^<>]+)</g)].map(m => m[1].trim()).filter(x =>
    /^[A-Za-z]/.test(x) && !['EVO CLUB', 'Bahasa Melayu', 'English'].includes(x));
  const app = await read('js/app.js');
  const errors = [...app.matchAll(/[A-Z_]+: '([^']+)'/g)].map(m => m[1]);
  assert.ok(labels.length > 25 && errors.length > 20);
  for (const label of [...labels, ...errors]) {
    assert.match(translate(label, 'zh'), /[\u4e00-\u9fff]/, label);
    assert.notEqual(translate(label, 'en'), label);
  }
});

test('voucher states, dates, sources and wheel labels are available in all three languages', () => {
  for (const key of ['Baucar saya','Aktif','Belum bermula','Luput','Dibatalkan','Telah digunakan',
    'Baucar terdahulu','Hadiah alu-aluan','Hadiah pembelian','Bermula','Diterima','Tamat tempoh',
    'Memuatkan baucar…','Belum ada baucar.','Roda alu-aluan','Roda pembelian']) {
    assert.equal(translate(key,'ms'),key);
    assert.match(translate(key,'zh'),/[一-龥]/);
    assert.notEqual(translate(key,'en'),key);
  }
});

test('legacy money keeps the original marker and never guesses RM for unknown amounts',async () => {
  const module = await read('js/vouchers.js');
  const {legacyMoney} = await import('data:text/javascript;base64,'+Buffer.from(module).toString('base64'));
  for (const lang of ['ms','en','zh']) {
    const text = (s:string)=>translate(s,lang);
    assert.equal(legacyMoney(2000,'$5 Instant Discount',text),'$ 20.00');
    assert.equal(legacyMoney(2000,'RM2',text),'RM 20.00');
    assert.equal(legacyMoney(500,'Ujian',text),'5.00 · '+text('Mata wang tidak dinyatakan'));
    assert.doesNotMatch(legacyMoney(500,'Ujian',text),/RM/);
    for(const key of ['Roda terdahulu','Belanja minimum','Mata wang tidak dinyatakan','Syarat asal']) {
      if(lang!=='ms') assert.notEqual(text(key),key);
    }
  }
});

test('voucher presentation, cancellation and purchase conditions are trilingual',()=>{
  for(const label of ["Menjana kod…","Terlalu banyak permintaan. Tunggu sebentar.","Kod tidak tersedia. Kemas kini baucar dan cuba lagi.","Kod dibatalkan.","Pembatalan belum disahkan. Cuba lagi.","Tunjukkan kepada jurujual EVO","Kod enam digit","Jana kod baharu","Batalkan kod","Penjanaan kod belum disahkan. Kod mungkin masih aktif. Jana semula untuk menggantikannya.","Status kod belum disahkan. Kod mungkin masih aktif. Semakan akan dicuba semula.","Kod tamat atau tidak aktif. Jana kod baharu.","Baki masa","Minimum {0} pek EVO (10 bungkus setiap pek)","Boleh digabungkan dengan diskaun biasa.","Tidak boleh digabungkan dengan diskaun biasa.","Tertakluk pada syarat asal semasa baucar dikeluarkan.","Tunjukkan kod","Penjanaan kod dijeda.","Kod baharu membatalkan kod sebelumnya. Jangan kongsi tangkap layar."]) {
    const value=message(label,3);
    assert.match(translate(value,'zh'),/[一-龥]/);
    assert.notEqual(translate(value,'ms'),translate(value,'en'));
    if (label.includes('{0}')) for(const lang of ['ms','zh','en']) assert.match(translate(value,lang),/3/);
  }
});

const unavailable=(status:number)=>Object.assign(new Error(),{status,code:status===409?'VOUCHER_UNAVAILABLE':undefined});
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
async function voucherScreen(t:import('node:test').TestContext){
  const source=await read('js/vouchers.js');
  const {createVouchers}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  const buttons=new Map<string,()=>Promise<void>>();
  let visible=false,notice='',resume=()=>{},tick=()=>{},posts=0;
  const element=()=>({
    classList:{contains:()=>false,add:()=>{}},querySelector:()=>null,setAttribute:()=>{},
    replaceChildren(){visible=false;buttons.clear();},
    append(...nodes:any[]){for(const node of nodes) if(node.onclick) buttons.set(node.textContent,node.onclick);}
  });
  const root=element();
  const doc={documentElement:{lang:'en'},getElementById:()=>root,createElement:element,
    addEventListener:(_:string,fn:()=>void)=>{resume=fn;}};
  Object.defineProperty(globalThis,'document',{value:doc,configurable:true});
  t.after(()=>{Reflect.deleteProperty(globalThis,'document');});
  t.mock.method(globalThis,'setInterval',(fn:()=>void)=>{tick=fn;});
  const now=Math.floor(Date.now()/1000);
  const pair={id:'vc_'+'a'.repeat(24),pin:'123456',qr:'EVO1:'+'b'.repeat(32),now,expiresAt:now+120};
  const replies:{issue:unknown,cancel:unknown,status:unknown}={issue:pair,cancel:{ok:true},status:{now,expiresAt:pair.expiresAt}};
  const view=createVouchers({getToken:()=>'member',ui:{set:(_:string,s:string)=>{notice=s;},text:(s:string)=>s},
    renderQrSvg:()=>{visible=true;return '';},
    api:async(path:string,options:{method?:string})=>{
      if(path.endsWith('/coupons'))return {now,coupons:[{id:'a',status:'ISSUED',pool:'WELCOME',codesEnabled:true,created_at:now,expires_at:now+600}]};
      if(options.method==='POST')posts++;
      const result=path.endsWith('/cancel')?replies.cancel:options.method==='POST'?replies.issue:replies.status;
      if(result instanceof Error)throw result;
      return result;
    }});
  t.after(()=>view.close());
  await view.load();
  return {buttons,replies,pair,get notice(){return notice;},get visible(){return visible;},get posts(){return posts;},
    resume:async()=>{resume();await flush();},poll:async()=>{for(let i=0;i<10;i++)tick();await flush();}};
}

test('temporary status failures hide both credentials until confirmed and keep cancellation available',async t=>{
  const v=await voucherScreen(t);
  await v.buttons.get('Tunjukkan kod')!();
  assert.ok(v.visible);
  v.replies.status=unavailable(503);
  await v.poll();
  assert.equal(v.visible,false);
  assert.match(v.notice,/belum disahkan/);
  assert.ok(v.buttons.has('Batalkan kod'));
  v.replies.status=v.pair;await v.resume();
  assert.ok(v.visible);
  assert.equal(v.posts,1);
  v.replies.status=unavailable(0);await v.resume();
  assert.equal(v.visible,false);
  assert.ok(v.buttons.has('Jana kod baharu'));
  v.replies.status=unavailable(409);await v.resume();
  assert.match(v.notice,/Kod tamat/);
  assert.equal(v.buttons.has('Batalkan kod'),false);
});

test('invalid issue payloads never render and manual retry can replace an unseen code',async t=>{
  const v=await voucherScreen(t);
  for(const bad of [null,{},...[{id:'bad'},{pin:123456},{pin:'12345'},{qr:'wrong'},{now:null},
    {expiresAt:v.pair.now},{expiresAt:v.pair.now+301}].map(fields=>({...v.pair,...fields}))]){
    v.replies.issue=bad;
    await v.buttons.get('Tunjukkan kod')!();
    assert.equal(v.visible,false);
    assert.match(v.notice,/mungkin masih aktif/);
  }
  v.replies.issue=v.pair;
  await v.buttons.get('Tunjukkan kod')!();
  assert.ok(v.visible);
  v.replies.issue={};v.replies.status={};
  await v.buttons.get('Jana kod baharu')!();await flush();
  assert.equal(v.visible,false);
  v.replies.status=unavailable(409);await v.resume();
  assert.match(v.notice,/mungkin masih aktif/);
  assert.ok(v.buttons.has('Tunjukkan kod'));
});

test('ambiguous cancellation needs valid status before redisplay and explicit success on retry',async t=>{
  const v=await voucherScreen(t);
  await v.buttons.get('Tunjukkan kod')!();
  for(const bad of [{},{ok:'true'},{ok:false},null,unavailable(503)]){
    v.replies.cancel=bad;v.replies.status={};
    await v.buttons.get('Batalkan kod')!();await flush();
    assert.equal(v.visible,false);
    assert.ok(v.buttons.has('Batalkan kod'));
    assert.match(v.notice,/belum disahkan/);
    v.replies.status=v.pair;await v.resume();
    assert.ok(v.visible);
    assert.match(v.notice,/Pembatalan belum disahkan/);
  }
  v.replies.cancel={ok:true};
  await v.buttons.get('Batalkan kod')!();
  assert.match(v.notice,/Kod dibatalkan/);
  assert.equal(v.visible,false);
});

test('lost cancellation acknowledgement immediately checks status without issuing a new code',async t=>{
  const v=await voucherScreen(t);
  await v.buttons.get('Tunjukkan kod')!();
  v.replies.cancel=unavailable(503);v.replies.status=unavailable(409);
  await v.buttons.get('Batalkan kod')!();await flush();
  assert.equal(v.visible,false);
  assert.match(v.notice,/Kod tamat/);
  assert.equal(v.posts,2);
  assert.ok(v.buttons.has('Tunjukkan kod'));
});

test('rate-limited rotation keeps the old pair visible and rechecks without a second POST',async t=>{
  const v=await voucherScreen(t);
  await v.buttons.get('Tunjukkan kod')!();
  v.replies.issue=Object.assign(new Error(),{status:429,code:'RATE_LIMITED'});
  await v.buttons.get('Jana kod baharu')!();await flush();
  assert.match(v.notice,/Terlalu banyak/);
  assert.ok(v.visible);
  assert.equal(v.posts,2);
  v.replies.status=unavailable(409);
  await v.buttons.get('Jana kod baharu')!();await flush();
  assert.equal(v.visible,false);
  assert.match(v.notice,/Kod tamat/);
});

for(const operation of ['poll','cancel']) test('redeemed voucher cannot regenerate after '+operation,async t=>{
  const v=await voucherScreen(t);
  await v.buttons.get('Tunjukkan kod')!();
  const used=Object.assign(new Error(),{status:409,code:'VOUCHER_REDEEMED'});
  if(operation==='poll'){v.replies.status=used;await v.poll();}
  else {v.replies.cancel=used;await v.buttons.get('Batalkan kod')!();}
  assert.equal(v.visible,false);
  assert.equal(v.notice,'Telah digunakan');
  assert.equal(v.buttons.has('Tunjukkan kod'),false);
});
