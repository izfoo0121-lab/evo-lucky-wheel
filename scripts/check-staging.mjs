import { localIssues, remoteIssues, cloudflareReader } from './staging-readiness.mjs';
// Offline by default. Assemble disposable, isolated Wrangler projects without any .dev.vars or .env.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const config = name => JSON.parse(readFileSync(join(root, 'staging', name + '.json'), 'utf8'));
const worker = config('worker');
const pages = config('pages');
assert.equal(worker.name, 'evo-club-api-staging');
assert.equal(pages.name, 'evo-club-staging');
assert.deepEqual(pages.services, [{ binding: 'API', service: worker.name }]);
assert.deepEqual(pages.vars, { APP_ENV: 'staging' });
assert.equal(worker.workers_dev, false);
assert.equal(worker.preview_urls, false);
assert.ok(!worker.routes && !worker.route && !worker.triggers.crons.length);
assert.equal(worker.d1_databases.length, 1);
// Explicit opt-in only. Default Staging must still have no Cron Triggers.
const telegramCron = process.argv.includes('--telegram-cron');
if (telegramCron) worker.triggers.crons = ['*/5 * * * *'];
const db = worker.d1_databases[0];
assert.equal(db.binding, 'DB');
assert.equal(db.database_name, 'evo_club_staging');
const v = worker.vars;
assert.equal(v.APP_ENV, 'staging');
assert.equal(v.WEBAPP_PUBLIC_URL, 'https://' + pages.name + '.pages.dev');
assert.equal(v.CORS_ORIGIN, v.WEBAPP_PUBLIC_URL);
assert.equal(v.SMS_PROVIDER, 'staging_owner');
assert.equal(v.ALLOW_MOCK_OTP, 'false');
assert.equal(v.TURNSTILE_MODE, 'real');
assert.equal(v.TG_API_MODE, 'real');
assert.ok(!Object.keys(v).some(k => /SECRET|TOKEN|ADMIN_API_KEY|STAGING_OTP|MOCK_OTP_CODE/.test(k)));
const parent = join(root, '.wrangler');
mkdirSync(parent, { recursive: true });
const stage = mkdtempSync(join(parent, 'offline-'));
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true', WRANGLER_LOG: 'warn' };
for (const key of Object.keys(env)) if (/^(CF_|CLOUDFLARE_)/i.test(key)) delete env[key];
const cli = join(root, 'node_modules/wrangler/bin/wrangler.js');
function check(cwd, args) {
  const run = spawnSync(process.execPath, [cli, ...args], { cwd, env, stdio: 'inherit' });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, 'Wrangler offline build failed');
}
let keep = false;
try {
  const api = join(stage, 'worker');
  const site = join(stage, 'pages');
  for (const [dir, cfg] of [[api, worker], [site, pages]]) {
    mkdirSync(dir);
    writeFileSync(join(dir, 'wrangler.json'), JSON.stringify(cfg));
  }
  for (const dir of ['src', 'migrations']) cpSync(join(root, 'apps/worker', dir), join(api, dir), { recursive: true });
  cpSync(join(root, 'apps/web/functions'), join(site, 'functions'), { recursive: true });
  const assets = [
    'index.html', 'luffman-evo.jpg', 'admin.html', 'salesman.html', 'css/app.css', 'css/club.css', 'css/customer.css', 'css/admin.css',
    'css/salesman.css', 'js/admin.js', 'js/staff.js', 'js/admin-pools.js', 'js/vouchers.js', 'js/qr.js', 'js/api.js', 'js/app.js', 'js/customer-flow.js', 'js/customer-i18n.js',
    'js/sales-attribution.js', 'js/salesman-flow.js', 'js/salesman.js', 'js/redemptions.js', 'js/turnstile.js',
  ];
  for (const file of assets) {
    cpSync(join(root, 'apps/web/public', file), join(site, 'public', file));
    if (file.endsWith('.jpg')) continue;
    const source = readFileSync(join(site, 'public', file), 'utf8');
    for (const [, path, imported] of source.matchAll(/(?:src|href)="\/((?:css|js)\/[^"]+)"|from '\.\/([^']+)'/g)) {
      if (imported) assert.ok(assets.includes('js/' + imported), 'Missing script ' + imported);
      if (path) assert.ok(assets.includes(path), 'Missing asset ' + path);
    }
  }
  check(api, ['deploy', '--dry-run', '--outdir', 'out']);
  check(site, ['pages', 'functions', 'build', 'functions', '--outdir', 'out', '--build-output-directory', 'public']);
  if (process.argv.includes('--keep')) {
    keep = true;
    console.log('Local staging project copies:', stage);
  }
  console.log('Offline staging builds passed. No remote resources checked or changed.');
  const account = process.env.EVO_STAGING_ACCOUNT_ID;
const issues = localIssues(worker, pages, account);
if (process.argv.includes('--ready')) {
  if (!issues.length) {
    try {
      issues.push(...await remoteIssues(worker, pages, account, cloudflareReader(cli, stage, env), telegramCron));
    } catch {
      issues.push('Unable to verify Wrangler OAuth or remote resources');
    }
  } else {
    console.error('Skipping Cloudflare reads until local settings are complete.');
  }
  if (issues.length) {
    process.exitCode = 1;
    for (const issue of issues) console.error('NOT READY:', issue);
  } else {
    console.log('Staging resource metadata verified. Secret values and functional tests still require separate verification.');
  }
} else {
  for (const issue of issues) console.warn('Pending:', issue);
  console.warn('Offline only. Run check:staging:ready before release.');
}
} finally {
  if (!keep) rmSync(stage, { recursive: true, force: true });
}
