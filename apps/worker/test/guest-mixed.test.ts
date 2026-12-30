import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createCustomerFlow, trialStorageV2 } from '../../web/public/js/customer-flow.js';
import { app } from '../src/index.ts';
import { sendOtpChallenge, verifyOtpAndLogin } from '../src/services/auth.service.ts';
import { createD1Shim, createTestEnv, wheelPreview } from './d1-test-utils.ts';

const fp = 'shared-test-browser';
const oldSpin = '/api/wheel/guest-spin';
const oldStatus = '/api/wheel/guest-status';
const spin = '/api/wheel/v2/guest-spin';
const status = '/api/wheel/v2/guest-status';
const key = 'tgg_guest_claim_token';

async function setup(t: TestContext) {
  const { db, sqlite } = createD1Shim();
  t.after(() => sqlite.close());
  const env = createTestEnv(db);
  sqlite.exec(`UPDATE wheel_prizes SET weight=0 WHERE pool='WELCOME' AND discount_cents<>100;
    INSERT INTO salesmen(id,name,code,created_at) VALUES ('a','Test A','ALPHA',1),('b','Test B','BRAVO',1)`);
  const post = (path: string, body: object, token?: string) => app.request(path, {
    method: 'POST', headers: token ? { Authorization: 'Bearer '+token } : {},
    body: JSON.stringify(body),
  }, env);
  const catalogue = async () => {
    const response = await app.request('/api/wheel/prizes', {}, env);
    assert.equal(response.status, 200);
    const data = await response.json() as any;
    return { guestRevision: data.guestRevision, preview: data.prizes[0].preview };
  };
  const initial = await catalogue();
  const request = { ...initial, guestFingerprint: fp, salesCode: 'ALPHA' };
  const response = await post(spin, request);
  assert.equal(response.status, 200);
  const trial = await response.json() as any;
  const challenge = await sendOtpChallenge(env, {
    phone: '+12025550135', ip: null, salesCode: 'BRAVO', turnstileToken: 'mock-pass',
  });
  const verify = () => verifyOtpAndLogin(env, {
    phone: challenge.phoneE164, challengeId: challenge.challengeId,
    code: env.MOCK_OTP_CODE!, guestClaimToken: trial.claimToken,
  });
  const balances = () => ({ ...sqlite.prepare(`SELECT
      (SELECT COUNT(*) FROM guest_spin_claims) claims,
      (SELECT SUM(stock_reserved) FROM wheel_prizes WHERE pool='WELCOME') held,
      (SELECT SUM(stock_used) FROM wheel_prizes WHERE pool='WELCOME') used,
      (SELECT COUNT(*) FROM coupons) coupons,
      (SELECT COUNT(*) FROM salesman_acquisitions) acquisitions,
      (SELECT salesman_id FROM salesman_acquisitions LIMIT 1) seller,
      (SELECT SUM(cents) FROM club_allocations WHERE pool='WELCOME') cost`).get() });
  return { post, env, sqlite, catalogue, request, trial, verify, balances };
}

const reserved = { claims:1, held:1, used:0, coupons:0, acquisitions:1, seller:'a', cost:100 };
const delivered = { ...reserved, held:0, used:1, coupons:1 };

test('a v2 deadline retires the invitation, not the admission condition, even if the marker write fails',async t=>{
  const {env,sqlite,post,request,trial}=await setup(t);
  sqlite.exec('UPDATE guest_spin_claims SET expires_at=1');
  const data=new Map<string,string>([['tgg_guest_fp',fp]]);
  const storage=trialStorageV2({
    getItem:(k:string)=>data.get(k)??null, removeItem:(k:string)=>data.delete(k),
    setItem:(k:string,v:string)=>{ if(v==='d')throw Error('quota'); data.set(k,v); },
  });
  storage.setItem(key,trial.claimToken);
  storage.setItem('tgg_guest_expiry','1');
  storage.setItem('tgg_guest_sales','ALPHA');
  const responses:string[]=[];
  const create=()=>createCustomerFlow({storage,api:async (path,options)=>{
    assert.equal(path,spin);
    assert.equal(options.body.previousClaimToken,trial.claimToken);
    assert.equal(options.body.salesCode,'BRAVO');
    responses.push(path);
    const response=await post(path,options.body);
    assert.equal(response.status,200);
    return response.json();
  }});
  assert.equal(create().state.pending,null);
  assert.equal(storage.getItem('tgg_guest_sales'),null);
  assert.equal(storage.getItem(key),trial.claimToken);
  const retry=create();
  assert.equal(retry.salesCode({getCode:()=>'BRAVO'}),'BRAVO');
  await retry.spin(fp,'BRAVO',await wheelPreview(env),request.guestRevision);
  assert.deepEqual(responses,[spin]);
  assert.notEqual(storage.getItem(key),trial.claimToken);
  assert.equal(storage.getItem('tgg_guest_sales'),'BRAVO');
  assert.equal(sqlite.prepare('SELECT count(*) n FROM club_allocations').get()!.n,1);
  assert.equal(sqlite.prepare("SELECT count(*) n FROM guest_spin_claims WHERE status='EXPIRED'").get()!.n,1);
});

test('an ordinary deadline condition is not an OTP credential, login or invitation',async()=>{
  const data=new Map<string,string>([['tgg_guest_fp',fp]]);
  const storage=trialStorageV2({
    getItem:(k:string)=>data.get(k)??null, removeItem:(k:string)=>data.delete(k),
    setItem:(k:string,v:string)=>data.set(k,v),
  });
  storage.setItem(key,'fixture');
  storage.setItem('tgg_guest_sales','ALPHA');
  storage.setItem('tgg_guest_expiry','1');
  const api=async(path:string,{body}:any)=>{
    assert.equal(path,'/api/auth/otp/verify');
    assert.equal(body.guestClaimToken,undefined);
    return {token:'member',user:{id:'synthetic',phoneE164:'+12025550134',introAvailable:true,
      purchaseTickets:0,legacyTickets:0,spinTickets:1,pendingGuestReward:false}};
  };
  const create=()=>createCustomerFlow({storage,api});
  assert.equal(create().state.pending,null);
  const next=create();
  assert.equal(next.salesCode({getCode:()=>'BRAVO'}),'BRAVO');
  await next.verify({challengeId:'fixture',phone:'mock'},'mock');
  assert.equal(storage.getItem(key),null);
  assert.equal(storage.getItem('tgg_user_token'),'member');
  next.signOut();
  assert.equal(storage.getItem('tgg_guest_fp'),fp);
});

test('old H5 cannot create, but both generations can find a prior trial and claim during guest-only maintenance', async t => {
  const { env, sqlite, post, catalogue, request, trial, verify, balances } = await setup(t);
  const old = { guestFingerprint:fp, salesCode:'BRAVO', preview:request.preview };
  const rejected = await post(oldSpin, { ...old, guestFingerprint:'new-visitor' });
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json() as any).error.code, 'GUEST_CLIENT_UPDATE_REQUIRED');
  sqlite.exec('UPDATE guest_trial_gate SET paused=1,revision=revision+1 WHERE id=1');
  const paused = await catalogue();
  const attempt = await post(spin, { ...paused, guestFingerprint:'new-visitor' });
  assert.equal(attempt.status, 503);
  assert.equal((await attempt.json() as any).error.code, 'GUEST_TRIAL_PAUSED');
  for (const [path,body] of [[oldSpin,old],[spin,{...old,...paused}]] as const) {
    const replay = await post(path,body);
    assert.equal(replay.status, 200);
    const grant = await replay.json() as any;
    assert.equal(grant.claimToken, trial.claimToken);
    assert.equal(grant.expiresAt, trial.expiresAt);
    assert.equal(grant.salesCode, 'ALPHA');
  }
  const login = await verify();
  assert.ok(login.claimedReward?.coupon);
  assert.deepEqual(balances(), delivered);
  const receipt = await post('/api/wheel/recover-guest', {}, login.token);
  assert.equal(receipt.status, 200);
  assert.equal((await receipt.json() as any).claimedReward.spinId, login.claimedReward.spinId);
  assert.deepEqual(balances(), delivered);
  // Supply a synthetic purchase balance only after the original welcome prize has been delivered.
  sqlite.prepare('UPDATE users SET spin_tickets=1,purchase_tickets=1 WHERE id=?').run(login.user.id);
  const purchase = await post('/api/wheel/spin', {
    idempotencyKey:'synthetic-purchase', preview:await wheelPreview(env,'PURCHASE'),
  }, login.token);
  assert.equal(purchase.status, 200);
  assert.equal((await purchase.json() as any).reward.prize.pool, 'PURCHASE');
  sqlite.exec('UPDATE guest_trial_gate SET paused=0,revision=revision+1 WHERE id=1');
  const sameBrowser = await post(spin, { ...old, ...await catalogue() });
  assert.equal(sameBrowser.status, 409);
  assert.equal((await sameBrowser.json() as any).error.code, 'GUEST_ALREADY_CLAIMED');
  assert.deepEqual(balances(), { ...delivered, coupons:2 });
});

for (const client of ['legacy','rollback','current','legacy-otp-new-timer']) {
  test('OTP commits after the elapsed snapshot and before admission: '+client, async t => {
    const { env, sqlite, post, request, trial, verify, balances } = await setup(t);
    const now = Math.floor(Date.now()/1000);
    t.mock.timers.enable({apis:['Date'], now:now*1000});
    sqlite.function('unixepoch', () => Math.floor(Date.now()/1000));
    sqlite.prepare('UPDATE guest_spin_claims SET expires_at=? WHERE claim_token=?').run(now+1,trial.claimToken);
    const started = Promise.withResolvers<void>(), commit = Promise.withResolvers<void>();
    const assigned = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>();
    const batch = env.DB.batch.bind(env.DB);
    env.DB.batch = async statements => {
      if (statements.length !== 5) return batch(statements);
      started.resolve();
      await commit.promise;
      const result = await batch(statements);
      assigned.resolve();
      await deliver.promise;
      return result;
    };
    const verifying = verify();
    const beforeDelivery = async () => {
      commit.resolve();
      await Promise.race([assigned.promise, verifying.then(() => assert.fail('missing reservation'))]);
      assert.deepEqual(balances(), reserved);
    };
    try {
      await Promise.race([started.promise, verifying.then(() => assert.fail('missing verification batch'))]);
      t.mock.timers.tick(1000);
      const ref = { claimToken: trial.claimToken };
      if (client === 'legacy') {
        // An old tab treats a successful null or past deadline as permission to discard the token.
        assert.equal((await post(oldStatus, ref)).ok, false);
        await beforeDelivery();
        assert.equal((await post(oldStatus, ref)).ok, false);
        const legacy = await post(oldSpin, { guestFingerprint:fp, preview:request.preview, salesCode:'BRAVO' });
        assert.equal(legacy.status,409);
        assert.equal((await legacy.json() as any).error.code,'GUEST_CLIENT_UPDATE_REQUIRED');
      } else if (client === 'legacy-otp-new-timer') {
        // An older tab recovered a copy of this still-active v2 result and
        // verified it. Its OTP cannot suspend the separate v2 deadline.
        const entries=new Map<string,string>([['tgg_guest_fp',fp]]);
        const storage=trialStorageV2({
          getItem:(k:string)=>entries.get(k)??null, setItem:(k:string,v:string)=>entries.set(k,v),
          removeItem:(k:string)=>entries.delete(k),
        });
        storage.setItem(key,trial.claimToken);
        storage.setItem('tgg_guest_expiry',String(now+1));
        storage.setItem('tgg_guest_sales','ALPHA');
        const create=()=>createCustomerFlow({storage,api:async (path,options)=>{
          const response=await post(path,options.body);
          const value=await response.json() as any;
          if(!response.ok)throw Object.assign(Error(),{status:response.status,code:value.error.code});
          return value;
        }});
        const first=create();
        assert.equal(first.state.pending,null);
        assert.equal(first.salesCode({getCode:()=>'BRAVO'}),'BRAVO');
        await beforeDelivery();
        const fresh=create();
        await fresh.spin(fp,'BRAVO',request.preview,request.guestRevision).catch(e=>assert.equal(e.code,'GUEST_STATUS_CHANGED'));
        assert.deepEqual(balances(),reserved);
      } else {
        const data = new Map<string,string>([[key,trial.claimToken],['tgg_guest_expiry','']]);
        const storage = {
          getItem:(k:string)=>data.get(k)??null, removeItem:(k:string)=>data.delete(k),
          setItem:(k:string,v:string)=>data.set(k,v),
        };
        const calls:string[] = [];
        const flow = createCustomerFlow({ storage, api:async (path,options) => {
          calls.push(path);
          if (path === spin) {
            assert.equal(options.body.previousClaimToken,trial.claimToken);
            assert.equal(options.body.guestRevision,request.guestRevision);
            await beforeDelivery();
            // The historical Worker does not implement the v2 endpoint.
            if (client === 'rollback') throw Object.assign(new Error('No route'),{ status:404 });
          }
          const response = await post(path,options.body);
          const value = await response.json() as any;
          if (!response.ok) throw Object.assign(new Error(value.error.message),{status:response.status,code:value.error.code});
          return value;
        }});
        await flow.restore();
        assert.equal(flow.state.elapsed?.claimToken, trial.claimToken);
        const result = flow.spin(fp,'BRAVO',request.preview,request.guestRevision);
        if (client === 'rollback') {
          await assert.rejects(result,{code:'GUEST_CLIENT_UPDATE_REQUIRED'});
          assert.deepEqual(calls,[status,status,spin]);
        } else {
          assert.equal(await result,null);
          assert.deepEqual(calls,[status,status,spin,status]);
        }
        assert.equal(storage.getItem(key),trial.claimToken);
      }
      assert.deepEqual(balances(), reserved);
    } finally {
      commit.resolve();
      deliver.resolve();
      await verifying;
    }
    assert.ok((await verifying).claimedReward?.coupon);
    assert.deepEqual(balances(), delivered);
  });
}
