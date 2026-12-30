import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { app } from '../src/index.ts';
import { signJwt } from '../src/lib/crypto.ts';
import { normalizeSaleReference, singaporeDay } from '../src/services/ticket-grants.service.ts';
import { createSalesmanFlow, salesmanErrorText } from '../../web/public/js/salesman-flow.js';
import { createD1Shim, createTestEnv, wheelPreview } from './d1-test-utils.ts';

const variants = ['INV-001','INV001','inv 001','INV_001','INV/001','INV.001'];
const hex='0123456789abcdef'.repeat(2);
const temporaryReferences=['tmp-001','TMP_001','Tmp.001','TMP/001','tMp 001','TMP'+hex,'TMP-00000000-0000-0000-0000-000000000001'];
const audit = { reason:'会员编号有误', operator:'OPERATOR_A' };
const purchase = { memberCode:'MEMBER_A', saleReference:'INV-001', purchaseQuantity:3 };

async function expectError(response:Response, status:number, code:string) {
  assert.equal(response.status,status);
  const {error} = await response.json() as any;
  assert.equal(error.code,code);
  return error.message as string;
}

async function ok(response:Response) {
  assert.equal(response.status,200);
  return await response.json() as any;
}

async function fixture(t:TestContext, beforeMigration?:string) {
  const {sqlite,db} = createD1Shim(beforeMigration);
  t.after(()=>sqlite.close());
  const env = createTestEnv(db);
  sqlite.exec(`
    INSERT INTO salesmen(id,code,name,created_at) VALUES('SELLER_A','SELLER_A','SELLER_A',1);
    INSERT INTO salesman_access(salesman_id,password_hash,daily_limit,total_limit)
      VALUES('SELLER_A','FIXTURE',20,20);
    INSERT INTO users(id,phone_e164,referral_code,spin_tickets,created_at,updated_at)
      VALUES('MEMBER_A','+10000000001','MEMBER_A',0,1,1),('MEMBER_B','+10000000002','MEMBER_B',0,1,1);
    INSERT INTO telegram_alert_settings(chat_id,user_id,enabled,command_date,update_id)
      VALUES('CHAT_A','MEMBER_A',1,1,1);
  `);
  const seller = await signJwt({sub:'SELLER_A',role:'salesman',salesmanVersion:1},env.JWT_SECRET);
  const member = await signJwt({sub:'MEMBER_A',role:'user'},env.JWT_SECRET);
  const request = (path:string,body?:unknown,token=seller,key='') => app.request('/api'+path,{
    method:body===undefined?'GET':'POST',
    headers:{'Content-Type':'application/json','Idempotency-Key':key,
      ...(token==='admin'?{'X-Admin-Key':env.ADMIN_API_KEY!}:{Authorization:'Bearer '+token})},
    body:JSON.stringify(body),
  },env);
  const grant = (saleReference='INV-001',key='request-001',changes={}) =>
    request('/salesman/grants',{...purchase,saleReference,...changes},seller,key);
  const reverse = async (id:string,body:unknown=audit,token='admin') => {
    const result = await request('/admin/ticket-grants/'+id+'/reverse',body,token);
    assert.equal(result.headers.get('Cache-Control'),'private, no-store');
    return result;
  };
  const spin = async () => request('/wheel/spin',{preview:await wheelPreview(env,'PURCHASE')},member,'draw-001');
  const balance = () => sqlite.prepare("SELECT spin_tickets,purchase_tickets,intro_available,updated_at FROM users WHERE id='MEMBER_A'").get()!;
  const snapshot = () => ['users','ticket_grants','ticket_grant_references','ticket_grant_reversals','telegram_alerts','wheel_spins']
    .map(table=>sqlite.prepare('SELECT * FROM '+table+' ORDER BY 1,2').all());
  const voucherSnapshot = () => ['club_redemptions','coupons','voucher_codes','club_locks']
    .map(table=>sqlite.prepare('SELECT * FROM '+table+' ORDER BY id').all());
  const count = (table:string) => sqlite.prepare('SELECT count(*) n FROM '+table).get()!.n;
  const notification = (id:string) => sqlite.prepare("SELECT state FROM telegram_alerts WHERE kind='GRANT' AND source_id=?").get(id)?.state;
  const lock = async (id='COUPON_A') => {
    sqlite.prepare(`INSERT INTO coupons(id,code,prize_id,title,user_id,discount_cents,expires_at,created_at)
      VALUES(?,?,'club_0_0','COUPON','MEMBER_A',200,unixepoch()+900,unixepoch())`).run(id,id);
    sqlite.prepare('UPDATE coupon_terms SET min_units=2 WHERE coupon_id=?').run(id);
    const code = await ok(await request('/wheel/coupons/'+id+'/code',{},member));
    const {lock} = await ok(await request('/salesman/redemptions/lock',{code:code.qr}));
    return (saleReference:string, quantity=3) => request('/salesman/redemptions/'+lock.id+'/confirm',{
      memberCode:'MEMBER_A',quantity,saleReference,amountCents:5100,stacked:false,confirmed:true
    });
  };
  return {sqlite,db,env,request,grant,reverse,spin,lock,balance,count,notification,snapshot,voucherSnapshot,seller,member};
}

test('temporary references are rejected before submission or mutation, with the same message',async t=>{
  const s=await fixture(t);
  const before=s.snapshot();
  const message='暂不支持临时单号发放，请使用正式单号';
  const flow=createSalesmanFlow({key:()=>assert.fail('unexpected request key'),api:()=>assert.fail('unexpected post')});
  for(const ref of temporaryReferences){
    const saleReference='  '+ref+'  ';
    assert.equal(await expectError(await s.grant(saleReference),400,'TEMPORARY_REFERENCE_NOT_ALLOWED'),message);
    await assert.rejects(flow.grant({...purchase,saleReference}),{message});
    assert.equal(flow.state.pending,null);
  }
  await expectError(await s.grant('TMP-001','request-001',{purchaseQuantity:0}),400,'INVALID_PURCHASE_QUANTITY');
  await expectError(await s.grant('TMP-001','request-001',{memberCode:'NO_MEMBER'}),400,'TEMPORARY_REFERENCE_NOT_ALLOWED');
  assert.deepEqual(s.snapshot(),before);
  for(const ref of ['TMPL-001','ATMP-001','TMP'+hex.slice(1),'TMP'+hex.slice(1)+'G']){
    const result=await ok(await s.grant(ref,'request-'+ref));
    assert.equal(result.grant.saleReference,ref.toUpperCase());
  }
  const rejected=createSalesmanFlow({key:()=>'request-002',api:async(path:string)=>{
    if(path.endsWith('/login'))return {token:'TOKEN_A',salesman:{id:'SELLER_A'}};
    throw Object.assign(Error(),{status:400,code:'TEMPORARY_REFERENCE_NOT_ALLOWED'});
  }});
  await rejected.login('SELLER_A','FIXTURE');
  await assert.rejects(rejected.grant({...purchase,saleReference:'TMPL-001'}),(e:Error)=>salesmanErrorText(e)===message);
  assert.equal(rejected.state.pending,null);
});

for(const race of [false,true]){
  test('only one normalized invoice can commit '+(race?'concurrently':'serially'),async t=>{
    const s=await fixture(t);
    const send=(ref:string,i:number)=>s.grant(ref,'request-00'+i);
    const responses:Response[]=[];
    if(race)responses.push(...await Promise.all(variants.map(send)));
    else for(const [i,ref] of variants.entries())responses.push(await send(ref,i));
    assert.equal(responses.filter(r=>r.ok).length,1);
    for(const r of responses.filter(r=>!r.ok))await expectError(r,409,'SALE_REFERENCE_EXISTS');
    const index=responses.findIndex(r=>r.ok);
    const {grant}=await ok(responses[index]!);
    assert.equal(grant.saleReference,variants[index]!.toUpperCase());
    assert.equal(s.balance().spin_tickets,1);
    assert.equal(s.balance().purchase_tickets,1);
    for(const table of ['ticket_grants','ticket_grant_references','telegram_alerts'])assert.equal(s.count(table),1);
    assert.equal(s.notification(grant.id),'pending');
    const before=s.snapshot();
    await expectError(await send(variants[(index+1)%variants.length]!,index),409,'IDEMPOTENCY_CONFLICT');
    assert.equal((await ok(await send(' '+variants[index]!.toLowerCase()+' ',index))).replayed,true);
    // Bypass the service to exercise the trigger's own unique constraint and rollback.
    for(const mode of ['INSERT','INSERT OR IGNORE','INSERT OR REPLACE']){
      assert.throws(()=>s.sqlite.exec(`${mode} INTO ticket_grants(id,request_key,salesman_id,token_version,user_id,
        member_code,masked_phone,sale_reference,purchase_quantity,created_at,singapore_day)
        SELECT 'GRANT_B','request-direct',salesman_id,token_version,user_id,member_code,masked_phone,
          'I/N-V.0_0 1',purchase_quantity,created_at,singapore_day FROM ticket_grants`),/SALE_REFERENCE_EXISTS/);
      assert.deepEqual(s.snapshot(),before);
    }
  });
}

test('0016 preserves every old table, reserves earliest (time, id), and replays temporary history',async t=>{
  const s=await fixture(t,'0016');
  const insert=s.sqlite.prepare(`INSERT INTO ticket_grants(id,request_key,salesman_id,token_version,user_id,
    member_code,masked_phone,sale_reference,purchase_quantity,created_at,singapore_day)
    VALUES(?,?,'SELLER_A',1,?,?,'*******0001',?,3,?,?)`);
  function history(id:string,ref:string,when:number,member='MEMBER_A'){
    insert.run(id,'request-'+id,member,member,ref,when,singaporeDay(when));
  }
  history('A','INV001',200);
  history('C','INV-001',100,'MEMBER_B');
  history('B','INV_001',100);
  history('D','TMP-001',90);
  const tables=s.sqlite.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  const snapshot=()=>tables.map(({name})=>s.sqlite.prepare('SELECT * FROM "'+name+'"').all());
  const before=snapshot();
  s.sqlite.exec(readFileSync(new URL('../migrations/0016_ticket_grant_integrity.sql',import.meta.url),'utf8'));
  assert.deepEqual(snapshot(),before);
  assert.deepEqual(s.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(s.count('ticket_grant_references'),2);
  assert.equal(s.sqlite.prepare("SELECT grant_id FROM ticket_grant_references WHERE reference_key='INV001'").get()!.grant_id,'B');
  const migrated=s.snapshot();
  for(const ref of variants)await expectError(await s.grant(ref),409,'SALE_REFERENCE_EXISTS');
  const replay=await ok(await s.grant(' tmp-001 ','request-D'));
  assert.equal(replay.replayed,true);
  assert.equal(replay.grant.id,'D');
  await expectError(await s.grant('TMP-001','request-D',{purchaseQuantity:2}),409,'IDEMPOTENCY_CONFLICT');
  await expectError(await s.grant('TMP-001','request-new'),400,'TEMPORARY_REFERENCE_NOT_ALLOWED');
  assert.deepEqual(s.snapshot(),migrated);
  // C mismatches even though B owns the key. Reversing B alone cannot hide C.
  const confirm=await s.lock();
  await expectError(await confirm('INV/001'),409,'INVOICE_CONFLICT');
  await ok(await s.reverse('B'));
  await expectError(await confirm('INV/001'),409,'INVOICE_CONFLICT');
  await ok(await s.reverse('C'));
  await ok(await confirm('INV/001'));
  await expectError(await s.grant('INV.001'),409,'SALE_REFERENCE_EXISTS');
});

test('SQLite keys match TypeScript and both directions of the invoice lookup are indexed',async t=>{
  const s=await fixture(t);
  for(const [index,reference] of [' INV/ -_0.02  ',' ab_cd-E.1 /2 ',' a..//--_ 3 ','1_2 3','TMPL-001'].entries()){
    const {grant}=await ok(await s.grant(reference,'request-'+index));
    assert.equal(grant.saleReference,reference.trim().toUpperCase());
    const row=s.sqlite.prepare('SELECT reference_key FROM ticket_grant_references WHERE grant_id=?').get(grant.id)!;
    assert.equal(row.reference_key,normalizeSaleReference(reference));
    assert.equal(s.sqlite.prepare('SELECT id FROM active_ticket_grant_invoices WHERE reference_key=?').get(row.reference_key)!.id,grant.id);
  }
  for(const ref of variants)assert.equal(normalizeSaleReference(ref),'INV001');
  const plan=(query:string)=>s.sqlite.prepare('EXPLAIN QUERY PLAN '+query).all().map(r=>r.detail).join('\n');
  const lookup = (view:string) => plan(`SELECT user_id,salesman_id,purchase_quantity FROM ${view} WHERE reference_key='INV001'`);
  assert.match(lookup('active_ticket_grant_invoices'),/SEARCH g USING (?:COVERING )?INDEX ticket_grants_invoice_key/);
  assert.match(lookup('club_redemption_invoices'),/SEARCH club_redemptions USING (?:COVERING )?INDEX club_redemptions_invoice_key_unique/);
});

test('one redemption and one matching grant share a normalized invoice, but a second coupon cannot',async t=>{
  const s=await fixture(t);
  const confirm=await s.lock();
  const first=await ok(await confirm(' inv/001 '));
  assert.equal(first.receipt.sale_reference,'INV/001');
  assert.equal(first.replayed,false);
  assert.deepEqual(await ok(await confirm(' inv/001 ')),{...first,replayed:true});
  await expectError(await confirm('INV001'),409,'INVOICE_CONFLICT');
  const before=s.snapshot();
  await expectError(await s.grant('INV_001','request-001',{purchaseQuantity:4}),409,'INVOICE_CONFLICT');
  await expectError(await s.grant('INV001','request-001',{memberCode:'MEMBER_B'}),409,'INVOICE_CONFLICT');
  assert.deepEqual(s.snapshot(),before);
  await ok(await s.grant(' inv 001 '));
  const second=await s.lock('COUPON_B');
  const locked=s.voucherSnapshot();
  await expectError(await second('INV.001',4),409,'INVOICE_CONFLICT');
  for(const ref of [...variants,' i/N-V.0_0 1 '])await expectError(await second(ref),409,'INVOICE_CONFLICT');
  assert.deepEqual(s.voucherSnapshot(),locked);
  await ok(await s.grant('INV-002','request-002'));
  await ok(await second('INV002'));
});

for(const before of ['0018',undefined]){
  test('concurrent redemption spellings spend exactly one coupon '+(before?'before 0018':'after 0018'),async t=>{
    const s=await fixture(t,before);
    const first=await s.lock();
    const second=await s.lock('COUPON_B');
    const responses=await Promise.all([first('INV-001'),second('inv001')]);
    assert.equal(responses.filter(r=>r.ok).length,1);
    await expectError(responses.find(r=>!r.ok)!,409,'INVOICE_CONFLICT');
    assert.equal(s.count('club_redemptions'),1);
    const pending=s.sqlite.prepare(`SELECT l.coupon_id FROM live_club_locks l
      JOIN coupons c ON c.id=l.coupon_id WHERE c.status='ISSUED'`).all();
    assert.deepEqual(pending.map(r=>r.coupon_id),[responses[0]!.ok?'COUPON_B':'COUPON_A']);
  });
}

test('redemption rejects temporary references without spending the coupon or releasing the lock',async t=>{
  const s=await fixture(t);
  const confirm=await s.lock();
  const locked=s.voucherSnapshot();
  for(const ref of temporaryReferences)await expectError(await confirm(' '+ref+' '),400,'INVALID_REDEMPTION');
  assert.deepEqual(s.voucherSnapshot(),locked);
  await ok(await confirm('TMPL-001'));
});

async function redemptionUpgrade(t:TestContext){
  const s=await fixture(t,'0018');
  // Simulate a pre-upgrade writer, bypassing confirmVoucher's own checks.
  const insert=s.sqlite.prepare(`INSERT INTO club_redemptions
    (id,coupon_id,salesman_id,user_id,member_code,sale_reference,purchase_quantity,amount_cents,discount_cents,stacked)
    SELECT id,coupon_id,salesman_id,user_id,'MEMBER_A',?,3,5100,200,0 FROM live_club_locks WHERE coupon_id=?`);
  const migrate=()=>s.sqlite.exec(readFileSync(new URL('../migrations/0018_redemption_invoice_key.sql',import.meta.url),'utf8'));
  const duplicates=()=>s.sqlite.prepare(`SELECT COUNT(*) AS duplicate_groups FROM (
    SELECT 1 FROM club_redemption_invoices GROUP BY reference_key HAVING COUNT(*)>1
  )`).get()!.duplicate_groups;
  return {...s,insert,migrate,duplicates};
}

test('0017 to 0018 preserves historical TMP receipts and enforces the key for direct writes',async t=>{
  const s=await redemptionUpgrade(t);
  const retry=await s.lock();
  s.insert.run('TMP-001','COUPON_A');
  const original=s.sqlite.prepare('SELECT id FROM club_redemptions').get()!;
  const confirm=await s.lock('COUPON_B');
  await ok(await confirm('INV-001'));
  await s.lock('COUPON_C');
  const before=s.voucherSnapshot();
  assert.equal(s.duplicates(),0);
  s.migrate();
  const indexes=s.sqlite.prepare("PRAGMA index_list('club_redemptions')").all();
  assert.equal(indexes.some(i=>i.name==='club_redemptions_invoice_key'),false);
  assert.equal(indexes.find(i=>i.name==='club_redemptions_invoice_key_unique')?.unique,1);
  assert.deepEqual(s.voucherSnapshot(),before);
  const result=await ok(await retry(' tmp-001 '));
  assert.equal(result.replayed,true);
  assert.equal(result.receipt.id,original.id);
  assert.equal(result.receipt.sale_reference,'TMP-001');
  await expectError(await retry('TMP-001',4),409,'INVOICE_CONFLICT');
  assert.throws(()=>s.insert.run(' i/N-V.0_0 1 ','COUPON_C'),/UNIQUE constraint failed/);
  assert.deepEqual(s.voucherSnapshot(),before);
  assert.deepEqual(s.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('0018 fails on duplicate historical spellings without changing data or dropping the old index',async t=>{
  const s=await redemptionUpgrade(t);
  await s.lock();
  s.insert.run('INV-001','COUPON_A');
  await s.lock('COUPON_B');
  s.insert.run('INV001','COUPON_B');
  const before=s.voucherSnapshot();
  const indexes=()=>s.sqlite.prepare("PRAGMA index_list('club_redemptions')").all();
  const existing=indexes();
  assert.equal(s.duplicates(),1);
  assert.throws(s.migrate,/UNIQUE constraint failed/);
  assert.deepEqual(s.voucherSnapshot(),before);
  assert.deepEqual(indexes(),existing);
});

test('reversal removes an incorrect member from both voucher checks without freeing the invoice',async t=>{
  const s=await fixture(t);
  const {grant}=await ok(await s.grant('INV-001','request-001',{memberCode:'MEMBER_B'}));
  const confirm=await s.lock();
  await expectError(await confirm('INV001'),409,'INVOICE_CONFLICT');
  await ok(await s.reverse(grant.id));
  await expectError(await confirm('INV001',1),400,'INVALID_REDEMPTION');
  await ok(await confirm('INV001'));
  await expectError(await s.grant('INV.001','request-new',{memberCode:'MEMBER_B'}),409,'SALE_REFERENCE_EXISTS');
  assert.equal(s.count('club_redemptions'),1);
});

test('admin-only reversal validates inputs and cannot be invoked with any bearer role',async t=>{
  const s=await fixture(t);
  const {grant}=await ok(await s.grant());
  const before=s.snapshot();
  const agent=await signJwt({sub:'AGENT_A',role:'agent'},s.env.JWT_SECRET);
  const telegram=await signJwt({sub:'MEMBER_A',role:'user',purchaseTelegramId:'CHAT_A'},s.env.JWT_SECRET);
  for(const token of ['',s.member,s.seller,agent,telegram])
    await expectError(await s.reverse(grant.id,audit,token),403,'ADMIN_FORBIDDEN');
  await expectError(await s.reverse('MISSING'),404,'GRANT_NOT_FOUND');
  for(const body of [null,[],true])await expectError(await s.reverse(grant.id,body),400,'INVALID_BODY');
  for(const [field,max] of [['reason',200],['operator',80]] as const){
    for(const value of [null,undefined,1,'','  ','X'.repeat(max+1),'a\nb','\tb','a\u0000b','a\u007fb','a\u0085b']){
      await expectError(await s.reverse(grant.id,{...audit,[field]:value}),400,'INVALID_GRANT_REVERSAL');
    }
  }
  assert.deepEqual(s.snapshot(),before);
  const full={reason:'字'.repeat(200),operator:'人'.repeat(80)};
  const receipt=await ok(await s.reverse(grant.id,{reason:' '+full.reason+' ',operator:' '+full.operator+' '}));
  assert.equal(receipt.grant.reversal.reason,full.reason);
  assert.equal(receipt.grant.reversal.operator,full.operator);
});

test('reversal is immutable, preserves quotas and reference, and keeps audit fields private',async t=>{
  const s=await fixture(t);
  s.sqlite.exec(`UPDATE users SET spin_tickets=2,intro_available=1 WHERE id='MEMBER_A';
    UPDATE salesman_access SET daily_limit=1,total_limit=1;`);
  const {grant}=await ok(await s.grant());
  const original=s.sqlite.prepare('SELECT * FROM ticket_grants').get();
  const admin=async()=> (await ok(await s.request('/admin/ticket-grants?salesmanId=SELLER_A',undefined,'admin'))).grants[0];
  const sales=async()=> (await ok(await s.request('/salesman/grants?viewer=admin'))).grants[0];
  assert.deepEqual(await admin(),{...grant,reversal:null});
  assert.deepEqual(await sales(),{...grant,reversedAt:null});
  const quota=await ok(await s.request('/salesman/me'));
  assert.equal(quota.salesman.dailyUsed,1);
  assert.equal(quota.salesman.totalUsed,1);
  s.sqlite.exec("UPDATE users SET updated_at=1 WHERE id='MEMBER_A'");
  const receipt=await ok(await s.reverse(grant.id,{reason:' '+audit.reason,operator:audit.operator+' '}));
  const time=receipt.grant.reversal.createdAt;
  assert.ok(time>1);
  assert.deepEqual(receipt,{grant:{...grant,reversal:{...audit,createdAt:time}},remainingTickets:2,purchaseTickets:0});
  assert.deepEqual({...s.balance()},{spin_tickets:2,purchase_tickets:0,intro_available:1,updated_at:time});
  assert.deepEqual(await admin(),receipt.grant);
  assert.deepEqual(await sales(),{...grant,reversedAt:time});
  assert.equal(s.notification(grant.id),'cancelled');
  assert.deepEqual(await ok(await s.request('/salesman/me')),quota);
  assert.deepEqual(s.sqlite.prepare('SELECT * FROM ticket_grants').get(),original);
  const reversed=s.snapshot();
  assert.deepEqual(await ok(await s.reverse(grant.id)),receipt);
  for(const change of [{operator:'OPERATOR_B'},{reason:'原因有误'}])
    await expectError(await s.reverse(grant.id,{...audit,...change}),409,'GRANT_ALREADY_REVERSED');
  assert.equal(await expectError(await s.grant(),409,'GRANT_REVERSED'),'这笔发放已冲正，请联系管理员');
  await expectError(await s.grant('INV001'),409,'IDEMPOTENCY_CONFLICT');
  for(const ref of variants)await expectError(await s.grant(ref,'request-002'),409,'SALE_REFERENCE_EXISTS');
  await expectError(await s.grant('INV-002','request-002'),409,'QUOTA_EXCEEDED');
  assert.throws(()=>s.sqlite.exec("UPDATE ticket_grant_reversals SET reason='B'"),/GRANT_REVERSAL_IMMUTABLE/);
  assert.throws(()=>s.sqlite.exec('DELETE FROM ticket_grant_reversals'),/GRANT_REVERSAL_IMMUTABLE/);
  assert.throws(()=>s.sqlite.exec('INSERT OR REPLACE INTO ticket_grant_reversals SELECT * FROM ticket_grant_reversals'),/GRANT_ALREADY_REVERSED/);
  assert.deepEqual(s.snapshot(),reversed);
});

test('concurrent identical requests debit once, competing content conflicts, retries keep original balance',async t=>{
  const s=await fixture(t);
  const first=(await ok(await s.grant())).grant;
  const second=(await ok(await s.grant('INV-002','request-002'))).grant;
  s.sqlite.prepare("UPDATE telegram_alerts SET state='sending' WHERE source_id=?").run(first.id);
  const receipts=await Promise.all(Array.from({length:5},async()=>ok(await s.reverse(first.id))));
  for(const reply of receipts)assert.deepEqual(reply,receipts[0]);
  assert.equal(receipts[0].remainingTickets,1);
  assert.equal(s.balance().purchase_tickets,1);
  assert.equal(s.count('ticket_grant_reversals'),1);
  assert.equal(s.notification(first.id),'cancelled');
  assert.equal(s.notification(second.id),'pending');
  s.sqlite.prepare("UPDATE telegram_alerts SET state='sent' WHERE source_id=?").run(second.id);
  s.sqlite.exec("UPDATE users SET status='SUSPENDED' WHERE id='MEMBER_A'");
  const results=await Promise.all([s.reverse(second.id),s.reverse(second.id,{...audit,operator:'OPERATOR_B'})]);
  assert.equal(results.filter(r=>r.ok).length,1);
  await expectError(results.find(r=>!r.ok)!,409,'GRANT_ALREADY_REVERSED');
  assert.equal(s.balance().purchase_tickets,0);
  assert.equal(s.balance().spin_tickets,0);
  assert.equal(s.notification(second.id),'sent');
  assert.deepEqual(await ok(await s.reverse(first.id)),receipts[0]);
});

test('spent purchase credit leaves unrelated tickets, alerts and grant untouched',async t=>{
  const s=await fixture(t);
  const {grant}=await ok(await s.grant());
  await ok(await s.spin());
  s.sqlite.exec("UPDATE users SET spin_tickets=2,intro_available=1 WHERE id='MEMBER_A'");
  const before=s.snapshot();
  const message=await expectError(await s.reverse(grant.id),409,'GRANT_TICKET_SPENT');
  assert.match(message,/机会已使用.*人工处理.*未做任何扣减/);
  assert.deepEqual(s.snapshot(),before);
  assert.equal(s.notification(grant.id),'pending');
  assert.equal((await ok(await s.grant())).replayed,true);
});

test('failure cancelling the alert rolls back the debit and audit together',async t=>{
  const s=await fixture(t);
  const {grant}=await ok(await s.grant());
  const before=s.snapshot();
  s.sqlite.exec(`CREATE TRIGGER fail_cancel BEFORE UPDATE OF state ON telegram_alerts
    WHEN NEW.state='cancelled' BEGIN SELECT RAISE(ABORT,'injected cancellation failure'); END;`);
  await expectError(await s.reverse(grant.id),500,'INTERNAL_ERROR');
  assert.deepEqual(s.snapshot(),before);
  s.sqlite.exec('DROP TRIGGER fail_cancel');
  await ok(await s.reverse(grant.id));
});

test('a racing purchase draw and reversal can consume the final ticket only once',async t=>{
  const s=await fixture(t);
  const {grant}=await ok(await s.grant());
  const [draw,reverse]=await Promise.all([s.spin(),s.reverse(grant.id)]);
  assert.notEqual(draw.ok,reverse.ok);
  if(draw.ok)await expectError(reverse,409,'GRANT_TICKET_SPENT');
  else await expectError(draw,400,'NO_SPIN_TICKETS');
  assert.equal(s.count('ticket_grant_reversals'),Number(reverse.ok));
  assert.equal(s.count('wheel_spins'),Number(draw.ok));
  assert.equal(s.balance().purchase_tickets,0);
  assert.equal(s.balance().spin_tickets,0);
  assert.equal(s.notification(grant.id),reverse.ok?'cancelled':'pending');
  assert.deepEqual(s.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('a draw prepared before reversal cannot debit from a stale balance or issue a reward',async t=>{
  const s=await fixture(t);
  const {grant}=await ok(await s.grant());
  const ready=Promise.withResolvers<void>();
  const resume=Promise.withResolvers<void>();
  const batch=s.db.batch.bind(s.db);
  t.mock.method(s.db,'batch',async (statements:D1PreparedStatement[])=>{
    ready.resolve();
    await resume.promise;
    return batch(statements);
  });
  const draw=s.spin();
  assert.equal(await Promise.race([ready.promise,draw]),undefined,'expected draw admission batch');
  try {
    await ok(await s.reverse(grant.id));
  } finally {
    resume.resolve();
  }
  const before=s.snapshot();
  await expectError(await draw,400,'NO_SPIN_TICKETS');
  assert.deepEqual(s.snapshot(),before);
  assert.equal(s.count('wheel_spins'),0);
  assert.equal(s.count('club_allocations'),0);
  assert.equal(s.count('coupons'),0);
  assert.equal(s.balance().spin_tickets,0);
  assert.equal(s.balance().purchase_tickets,0);
});
