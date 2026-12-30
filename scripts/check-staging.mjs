import { buildAssets, priorSnapshot, readPublic } from './staging-assets.mjs';
import { localIssues, remoteIssues, cloudflareReader } from './staging-readiness.mjs';
// Offline by default. Assemble disposable, isolated Wrangler projects without any .dev.vars or .env.
import assert from 'node:assert/strict';
import { cpSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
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
assert.ok(!Object.keys(v).some(k => /SECRET|TOKEN|ADMIN_API_KEY|STAGING_OTP|MOCK_OTP_CODE|TG_OWNER_IDS/.test(k)));
const parent = join(root, '.wrangler');
// Pinned 23-file public subset of the reviewed 833656ec snapshot. No private
// Wrangler files or historical Functions are inputs to the asset pair.
const prior = priorSnapshot(process.argv.slice(2));
let previous;
if (prior) {
  for (const dir of [parent, join(parent, prior), join(parent, prior, 'pages')]) {
    assert.ok(lstatSync(dir).isDirectory(), 'Expected a local snapshot directory');
  }
  previous = readPublic(join(parent, prior, 'pages/public'));
}
const bundle = buildAssets(readPublic(join(root, 'apps/web/public')), previous,
  prior ? 'b0571a7ef40b4b8e7eec54178724a41193bfc5635fc4da638e45857a65251fbc' : undefined);
function writeAssets(dir, files) {
  for (const [name, bytes] of files) {
    const dest = join(dir, name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes, { flag: 'wx' });
    assert.ok(readFileSync(dest).equals(bytes), 'Asset readback failed: ' + name);
  }
}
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
  writeAssets(join(site, 'public'), bundle.forward);
  if (bundle.rollback) writeAssets(join(stage, 'rollback-public'), bundle.rollback);
  console.log('Public asset version:', bundle.version, bundle.rollback ? 'paired' : 'check only');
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
