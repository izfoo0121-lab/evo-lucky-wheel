import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { app } from '../src/index.ts';
import { createD1Shim, createTestEnv, wheelPreview } from './d1-test-utils.ts';
import { claimGuestSpinIfPresent, spinWheelAuthenticated } from '../src/services/wheel.service.ts';

const migration = '0013_guest_trial_gate.sql';
const legacy = '/api/wheel/guest-spin';
const current = '/api/wheel/v2/guest-spin';
function setup(t:TestContext, before?:string) {
  const {sqlite,db}=createD1Shim(before);
  t.after(()=>sqlite.close());
  const env=createTestEnv(db);
  const post=(path:string,body:unknown)=>app.request(path,{method:'POST',body:JSON.stringify(body)},env);
  const counts=()=>({...sqlite.prepare(`SELECT
    (SELECT count(*) FROM guest_spin_claims) AS claims,
    (SELECT sum(stock_reserved) FROM wheel_prizes WHERE pool='WELCOME') AS held,
    (SELECT count(*) FROM club_allocations WHERE pool='WELCOME') AS costs`).get()});
  return {sqlite,env,post,counts};
}

test('a fresh preview does not reopen legacy admission, even with a copied gate revision',async t=>{
  const {env,post,counts}=setup(t);
  const body={guestFingerprint:'old-dormant-tab',preview:await wheelPreview(env)};
  for(const request of [body,{...body,guestRevision:1}]){
    const result=await post(legacy,request);
    assert.equal(result.status,409);
    assert.equal((await result.json() as any).error.code,'GUEST_CLIENT_UPDATE_REQUIRED');
  }
  for(const guestRevision of [undefined,0,1.5,'1',true,null,Number.MAX_SAFE_INTEGER+1]){
    const invalid=await post(current,{...body,guestRevision});
    assert.equal(invalid.status,409);
    assert.equal((await invalid.json() as any).error.code,'GUEST_CLIENT_UPDATE_REQUIRED');
  }
  assert.deepEqual(counts(),{claims:0,held:0,costs:0});
});

test('0013 preserves prior entitlements and blocks the historical Worker insert on both sides of reopening',async t=>{
  const {sqlite,env,post,counts}=setup(t,'0013');
  // The old build names all columns it knows. A rollback still has this SQL,
  // including the pool/preview check, even if it ignores request conditions.
  const oldWrite=(id:string)=>sqlite.prepare(`INSERT INTO guest_spin_claims
    (id,claim_token,guest_fingerprint,prize_id,referrer_code,utm_source,status,expires_at,created_at,salesman_id)
    SELECT ?,?,?,id,NULL,NULL,'PENDING_AUTH',unixepoch()+1800,unixepoch(),NULL
    FROM club_eligible WHERE id='club_0_0' AND pool='WELCOME'
    AND EXISTS(SELECT 1 FROM club_preview WHERE pool='WELCOME')`).run(id,'trial-'+id,'browser-'+id);
  assert.equal(oldWrite('original').changes,1);
  sqlite.exec(`UPDATE wheel_prizes SET stock_reserved=1 WHERE id='club_0_0';
    UPDATE users SET intro_available=1,pending_guest_id='original' WHERE id='user_demo_ref';`);
  const before=counts();
  const original=sqlite.prepare('SELECT * FROM guest_spin_claims').get()!;
  const existing=()=>['users','wheel_spins','coupons','wheel_prizes','club_allocations','salesman_acquisitions']
    .map(name=>sqlite.prepare('SELECT * FROM '+name).all());
  const history=existing();
  sqlite.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
  assert.deepEqual(existing(),history);
  assert.deepEqual(sqlite.prepare('SELECT '+Object.keys(original).join(',')+' FROM guest_spin_claims').get(),original);
  assert.deepEqual({...sqlite.prepare('SELECT revision,paused FROM guest_trial_gate').get()},{revision:1,paused:1});
  assert.throws(()=>oldWrite('paused'),/GUEST_GATE_DENIED/);
  const reopen=()=>app.request('/api/admin/guest-gate',{method:'PUT',
    headers:{'X-Admin-Key':env.ADMIN_API_KEY!},body:JSON.stringify({revision:1,paused:false})},env);
  // A legacy timer may already have erased its browser's local reference.
  // A deadline alone does not resolve an in-flight legacy verification.
  const updating=await reopen();
  assert.equal(updating.status,409);
  assert.equal((await updating.json() as any).error.code,'GUEST_LEGACY_PENDING');
  const resume=await post(current,{guestFingerprint:'browser-original',guestRevision:1});
  assert.equal(resume.status,200);
  assert.equal((await resume.json() as any).claimToken,'trial-original');
  sqlite.exec('UPDATE guest_spin_claims SET expires_at=1');
  assert.equal((await reopen()).status,409);
  assert.throws(()=>sqlite.exec('UPDATE guest_trial_gate SET paused=0,revision=2'),/GUEST_LEGACY_PENDING/);
  const fresh=await post(current,{guestFingerprint:'browser-original',guestRevision:1,preview:await wheelPreview(env)});
  assert.equal(fresh.status,503);
  assert.deepEqual(counts(),before);
  const result=await claimGuestSpinIfPresent(env.DB,'user_demo_ref','trial-original',true);
  assert.ok(result?.coupon);
  assert.equal((await claimGuestSpinIfPresent(env.DB,'user_demo_ref','trial-original',true))?.spinId,result.spinId);
  assert.equal((await reopen()).status,200);
  assert.throws(()=>oldWrite('resumed'),/GUEST_GATE_DENIED/);
  assert.deepEqual(counts(),{claims:1,held:0,costs:1});
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('an elapsed legacy hold must close normally before reopening, even if the old tab lost its token',async t=>{
  const {sqlite,env,counts}=setup(t,'0013');
  sqlite.exec(`INSERT INTO guest_spin_claims(id,claim_token,guest_fingerprint,prize_id,expires_at,created_at)
    VALUES ('old','old-token','shared-browser','club_0_0',1,1);
    UPDATE wheel_prizes SET stock_reserved=1 WHERE id='club_0_0';`);
  sqlite.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
  const control=(path:string,body:unknown)=>app.request('/api/admin/'+path,{method:path==='guest-gate'?'PUT':'POST',
    headers:{'X-Admin-Key':env.ADMIN_API_KEY!},body:JSON.stringify(body)},env);
  const open=()=>control('guest-gate',{revision:1,paused:false});
  assert.equal((await open()).status,409);
  assert.deepEqual(counts(),{claims:1,held:1,costs:1});
  assert.equal((await control('reclaim-guest-holds',{})).status,200);
  assert.equal(sqlite.prepare('SELECT status FROM guest_spin_claims').get()!.status,'EXPIRED');
  assert.deepEqual(counts(),{claims:1,held:0,costs:0});
  assert.equal((await open()).status,200);
});

for(const reopen of [false,true]) test('pausing at the SQL write boundary invalidates in-flight admission, reopen='+reopen,async t=>{
  const {sqlite,env,post,counts}=setup(t);
  const body={guestFingerprint:'admission-pause',preview:await wheelPreview(env),guestRevision:1};
  const batch=env.DB.batch.bind(env.DB);
  let interrupted=false;
  env.DB.batch=async statements=>{
    if(!interrupted){
      interrupted=true;
      sqlite.exec('UPDATE guest_trial_gate SET revision=2, paused=1');
      if(reopen) sqlite.exec('UPDATE guest_trial_gate SET revision=3, paused=0');
    }
    return batch(statements);
  };
  const blocked=await post(current,body);
  assert.equal(interrupted,true);
  assert.equal(blocked.status,reopen?409:503);
  assert.equal((await blocked.json() as any).error.code,reopen?'WHEEL_CHANGED':'GUEST_TRIAL_PAUSED');
  assert.deepEqual(counts(),{claims:0,held:0,costs:0});
  if(!reopen) sqlite.exec('UPDATE guest_trial_gate SET revision=3, paused=0');
  assert.equal((await post(current,body)).status,409);
  assert.equal((await post(legacy,body)).status,409);
  assert.deepEqual(counts(),{claims:0,held:0,costs:0});
  assert.equal((await post(current,{...body,guestRevision:3})).status,200);
  assert.deepEqual(counts(),{claims:1,held:1,costs:1});
});

test('absent control row never admits new trials or takes a member preview offline',async t=>{
  const {sqlite,env,post,counts}=setup(t);
  const preview=await wheelPreview(env);
  sqlite.exec('DELETE FROM guest_trial_gate; UPDATE users SET purchase_tickets=spin_tickets');
  const result=await post(current,{guestFingerprint:'empty-control',preview,guestRevision:1});
  assert.equal(result.status,503);
  const menu=await app.request('/api/wheel/prizes',{},env);
  const view=await menu.json() as any;
  assert.equal(view.guestPaused,true);
  assert.equal(view.guestRevision,null);
  const member=await spinWheelAuthenticated(env,'user_demo_ref','member-guest-pause',view.purchasePrizes[0].preview);
  assert.equal(member.reward.prize.pool,'PURCHASE');
  assert.deepEqual(counts(),{claims:0,held:0,costs:0});
});

test('only pre-migration holds delay cutover, a live v2 hold survives a maintenance cycle unchanged',async t=>{
  const {env,post,counts}=setup(t);
  const request={guestFingerprint:'retained-v2',preview:await wheelPreview(env),guestRevision:1};
  const trial=await (await post(current,request)).json() as any;
  assert.ok(trial.claimToken);
  for (const [revision,paused] of [[1,true],[2,false]] as const) {
    const response=await app.request('/api/admin/guest-gate',{method:'PUT',headers:{'X-Admin-Key':env.ADMIN_API_KEY!},
      body:JSON.stringify({revision,paused})},env);
    assert.equal(response.status,200);
    const repeat=await (await post(current,request)).json() as any;
    assert.equal(repeat.claimToken,trial.claimToken);
    assert.equal(repeat.expiresAt,trial.expiresAt);
    assert.equal(repeat.alreadySpun,true);
    assert.deepEqual(counts(),{claims:1,held:1,costs:1});
  }
});
