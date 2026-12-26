import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { localIssues, remoteIssues } from '../../../scripts/staging-readiness.mjs';

function fixture() {
  const load = (name: string) => JSON.parse(readFileSync(new URL('../../../staging/' + name + '.json', import.meta.url), 'utf8'));
  const worker = load('worker'), pages = load('pages');
  const account = randomUUID().replaceAll('-', '');
  const db = worker.d1_databases[0];
  db.database_id = randomUUID();
  const sitekey = worker.vars.TURNSTILE_SITE_KEY = '0x' + randomUUID();
  const host = pages.name + '.pages.dev';
  const script = '/workers/scripts/' + worker.name;
  const bindings = [
    { name: 'DB', type: 'd1', id: db.database_id },
    ...Object.entries(worker.vars).map(([name, text]) => ({ name, type: 'plain_text', text })),
    ...['JWT_SECRET', 'STAGING_OTP_PHONES', 'STAGING_OTP_SECRET', 'ADMIN_API_KEY', 'TURNSTILE_SECRET_KEY']
      .map(name => ({ name, type: 'secret_text' })),
  ];
  const api = { service: worker.name };
  const data: Record<string, any> = {
    '': { id: account },
    ['/d1/database/' + db.database_id]: { uuid: db.database_id, name: db.database_name },
    ['/pages/projects/' + pages.name]: { name: pages.name, subdomain: host, deployment_configs: {
      production: { services: { API: api }, env_vars: { APP_ENV: { value: 'staging' } } },
    } },
    [script + '/schedules']: { schedules: [] },
    ['/workers/domains?service=' + worker.name]: { result: [] },
    [script + '/settings']: { bindings },
    [script + '/subdomain']: { enabled: false, previews_enabled: false },
    ['/challenges/widgets?filter=sitekey:' + sitekey]: [{ sitekey, domains: [host] }],
  };
  const zones: Record<string, any> = {
    ['/zones?account.id=' + account + '&page=1']: {
      result: [], result_info: { page: 1, total_pages: 1, total_count: 0 },
    },
  };
  const run = (telegramCron=false) => remoteIssues(worker, pages, account, async (path: string, withInfo = false) => {
    assert.equal(withInfo, path.startsWith('/zones?') || path.includes('/workers/domains?'));
    if (path.startsWith('/zones')) {
      if (!(path in zones)) throw new Error('mock permission denied');
      return zones[path];
    }
    assert.ok(path.startsWith('/accounts/' + account));
    return data[path.slice(('/accounts/' + account).length)];
  }, telegramCron);
  return { worker, pages, account, db, api, bindings, data, zones, run };
}

test('strict staging rejects missing local pins, test keys and environment overrides', () => {
  const { worker, pages, account, db } = fixture();
  assert.deepEqual(localIssues(worker, pages, account), []);
  db.database_id = 'REPLACE_WITH_STAGING_D1_ID';
  worker.vars.TURNSTILE_SITE_KEY = '1x' + randomUUID();
  pages.account_id = account;
  worker.env = {};
  assert.equal(localIssues(worker, pages, undefined).length, 5);
});

test('strict staging verifies isolated resources and fails closed on mismatches or unreadable metadata', async () => {
  const { data, run, api, bindings } = fixture();
  assert.deepEqual(await run(), []);
  for (const path of Object.keys(data)) {
    const saved = data[path];
    delete data[path];
    assert.ok((await run()).length > 0);
    data[path] = saved;
  }
  api.service = 'different-worker';
  Object.assign(bindings[0]!, { id: randomUUID() });
  bindings.find(b => b.name === 'STAGING_OTP_PHONES')!.type = 'plain_text';
  const issues = await run();
  assert.equal(issues.length, 3);
  assert.match(issues.join(' '), /Pages API.*STAGING_OTP_PHONES.*Worker bindings/);
  data[''].id = randomUUID();
  assert.match((await run()).join(' '), /OAuth account/);
});

test('strict staging rejects custom domains, incomplete domain results and active Cron Triggers', async () => {
  const { worker, data, run } = fixture();
  const domains = '/workers/domains?service=' + worker.name;
  const cron = '/workers/scripts/' + worker.name + '/schedules';
  data[domains] = { result: [], result_info: { count: 0, total_count: 0, total_pages: 0 } };
  assert.deepEqual(await run(), []);
  data[domains] = { result: [{ service: worker.name }] };
  data[cron] = { schedules: [{ cron: '* * * * *' }] };
  assert.match((await run()).join(' '), /Custom Domains/);
  assert.match((await run()).join(' '), /Cron Triggers/);
  data[domains] = { result: [], result_info: { total_count: 1 } };
  data[cron] = {};
  assert.equal((await run()).length, 2);
});

test('strict staging checks every zone page, ignoring unrelated and disabled routes', async () => {
  const { worker, account, zones, run } = fixture();
  const first = randomUUID().replaceAll('-', ''), second = randomUUID().replaceAll('-', '');
  for (const [i, id] of [first, second].entries()) {
    zones['/zones?account.id=' + account + '&page=' + (i + 1)] = {
      result: [{ id, account: { id: account } }],
      result_info: { page: i + 1, total_pages: 2, total_count: 2 },
    };
    zones['/zones/' + id + '/workers/routes'] = [{ pattern: 'example.invalid/*', script: 'other' }, { pattern: 'example.invalid/off/*' }];
  }
  assert.deepEqual(await run(), []);
  const path = '/zones/' + second + '/workers/routes';
  zones[path].push({ pattern: 'example.invalid/test/*', script: worker.name });
  assert.match((await run()).join(' '), /Worker Routes/);
  delete zones[path];
  assert.match((await run()).join(' '), /Worker Routes/);
  delete zones['/zones?account.id=' + account + '&page=2'];
  assert.match((await run()).join(' '), /Worker Routes/);
});

test('strict staging fails closed on invalid zone metadata and mismatched account', async () => {
  const { account, zones, run } = fixture();
  const key = '/zones?account.id=' + account + '&page=1';
  const page = zones[key];
  page.result_info.total_count = 1;
  assert.match((await run()).join(' '), /Worker Routes/);
  page.result.push({ id: randomUUID().replaceAll('-', ''), account: { id: 'other' } });
  zones['/zones/' + page.result[0].id + '/workers/routes'] = [];
  assert.match((await run()).join(' '), /Worker Routes/);
  delete page.result_info;
  assert.match((await run()).join(' '), /Worker Routes/);
});

test('the optional Telegram schedule accepts only the dedicated cron and no other jobs',async()=>{
  const {run,data,worker,bindings}=fixture();
  const schedules=data['/workers/scripts/'+worker.name+'/schedules'].schedules;
  assert.match((await run(true)).join(' '),/Worker Cron/);
  schedules.push({cron:'*/5 * * * *'});
  const missing = (await run(true)).join(' ');
  assert.match(missing,/TG_BOT_TOKEN/);
  assert.match(missing,/TG_WEBHOOK_SECRET/);
  for(const name of ['TG_BOT_TOKEN','TG_WEBHOOK_SECRET']) bindings.push({name,type:'secret_text'});
  assert.deepEqual(await run(true),[]);
  assert.match((await run()).join(' '),/Worker Cron/);
  schedules.push({cron:'0 * * * *'});
  assert.match((await run(true)).join(' '),/Worker Cron/);
  schedules.shift();
  assert.match((await run(true)).join(' '),/Worker Cron/);
});
