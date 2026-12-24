import { spawnSync } from 'node:child_process';

const required = ['ADMIN_API_KEY', 'JWT_SECRET', 'STAGING_OTP_PHONES', 'STAGING_OTP_SECRET', 'TURNSTILE_SECRET_KEY'];

export function localIssues(worker, pages, account) {
  const issues = [];
  const id = worker.d1_databases[0].database_id;
  if (!/^[a-f0-9]{32}$/i.test(account ?? '') || /^0+$/.test(account)) issues.push('EVO_STAGING_ACCOUNT_ID');
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) || /^[0-]+$/.test(id)) issues.push('staging D1 ID');
  if (!/^0x[\w-]{16,}$/.test(worker.vars.TURNSTILE_SITE_KEY ?? '')) issues.push('staging Turnstile site key');
  for (const target of [worker, pages]) {
    if (target.account_id !== undefined && target.account_id !== account) issues.push('target account mismatch');
    if (target.env !== undefined) issues.push('unexpected environment overrides');
  }
  return issues;
}

// Routes are zone-scoped. An incomplete inventory cannot establish isolation.
async function routesClear(read, account, workerName) {
  const seen = new Set();
  let pages, count;
  for (let page = 1; ; page++) {
    const { result, result_info: info } = await read('/zones?account.id=' + account + '&page=' + page, true);
    if (!Array.isArray(result) || info?.page !== page ||
        !Number.isSafeInteger(info.total_pages) || info.total_pages < 0 ||
        !Number.isSafeInteger(info.total_count) || info.total_count < 0) return false;
    if (page === 1) {
      pages = info.total_pages;
      count = info.total_count;
    }
    if (pages !== info.total_pages || count !== info.total_count) return false;
    if (!count) return pages <= 1 && result.length === 0;
    if (page > pages || !result.length) return false;
    for (const zone of result) {
      if (zone.account?.id !== account || !/^[a-f0-9]{32}$/i.test(zone.id) || seen.has(zone.id)) return false;
      seen.add(zone.id);
      const routes = await read('/zones/' + zone.id + '/workers/routes');
      if (!Array.isArray(routes) || !routes.every(route =>
        typeof route?.pattern === 'string' && route.pattern.length > 0 &&
        (route.script == null || (typeof route.script === 'string' && route.script !== workerName)))) return false;
    }
    if (page === pages) return seen.size === count;
  }
}

// The caller has validated the project names and the account and database identifiers.
export async function remoteIssues(worker, pages, account, read, telegramCron = false) {
  const issues = [];
  const base = '/accounts/' + account;
  const db = worker.d1_databases[0];
  const host = pages.name + '.pages.dev';
  const sitekey = worker.vars.TURNSTILE_SITE_KEY;
  async function check(label, path, valid, withInfo = false) {
    try {
      if (valid(await read(base + path, withInfo))) return true;
    } catch { /* Never print API payloads or authentication errors. */ }
    issues.push(label + ' missing, mismatched or unreadable');
    return false;
  }
  if (!await check('OAuth account', '', result => result.id === account)) return issues;
  await check('D1', '/d1/database/' + db.database_id, result =>
    result.uuid === db.database_id && result.name === db.database_name);
  await check('Pages API binding', '/pages/projects/' + pages.name, result => {
    const config = result.deployment_configs.production;
    const api = config.services.API;
    return result.name === pages.name && result.subdomain === host &&
      config.env_vars.APP_ENV?.value === 'staging' && api.service === worker.name &&
      (!api.environment || api.environment === 'production') && !api.entrypoint;
  });
  const script = '/workers/scripts/' + worker.name;
  await check('Worker bindings', script + '/settings', ({ bindings }) => {
    const byName = new Map(bindings.map(b => [b.name, b]));
    const secrets = telegramCron ? [...required, 'TG_BOT_TOKEN', 'TG_WEBHOOK_SECRET'] : required;
    for (const name of secrets) {
      if (byName.get(name)?.type !== 'secret_text') issues.push('Missing Worker secret ' + name);
    }
    const database = byName.get('DB');
    return database?.type === 'd1' && database.id === db.database_id &&
      bindings.filter(b => b.type === 'd1').length === 1 && !byName.has('MOCK_OTP_CODE') &&
      Object.entries(worker.vars).every(([key, value]) => {
        const binding = byName.get(key);
        return binding?.type === 'plain_text' && binding.text === value;
      });
  });
  await check('Worker public URLs', script + '/subdomain', result =>
    result.enabled === false && result.previews_enabled === false);
  await check('Worker Custom Domains', '/workers/domains?service=' + worker.name, ({ result, result_info: info }) =>
    Array.isArray(result) && result.length === 0 &&
    (info === undefined || (info.total_count === 0 && [undefined, 0, 1].includes(info.total_pages) && (info.count === undefined || info.count === 0))), true);
  await check('Worker Cron Triggers', script + '/schedules', result =>
    Array.isArray(result.schedules) && (telegramCron
      ? result.schedules.length === 1 && result.schedules[0].cron === '*/5 * * * *'
      : result.schedules.length === 0));
  try {
    if (!await routesClear(read, account, worker.name)) issues.push('Worker Routes present or zone inventory incomplete');
  } catch {
    issues.push('Worker Routes or zone inventory unreadable');
  }
  await check('Turnstile domain', '/challenges/widgets?filter=sitekey:' + sitekey, widgets =>
    widgets.some(w => w.sitekey === sitekey && w.domains.length === 1 && w.domains[0] === host));
  return issues;
}

export function cloudflareReader(cli, cwd, env) {
  // Capture OAuth in memory only. Never inherit an API token from another account.
  const auth = spawnSync(process.execPath, [cli, 'auth', 'token', '--json'], {
    cwd, env: { ...env, WRANGLER_WRITE_LOGS: 'false', WRANGLER_LOG: 'log', NO_COLOR: '1' }, encoding: 'utf8', timeout: 30000,
  });
  let credential;
  try {
    if (auth.status === 0) credential = JSON.parse(auth.stdout);
  } catch { /* Fail closed without echoing stdout. */ }
  if (credential?.type !== 'oauth' || !credential.token) throw new Error('Wrangler OAuth unavailable');
  return async (path, withInfo = false) => {
    const response = await fetch('https://api.cloudflare.com/client/v4' + path, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { Authorization: 'Bearer ' + credential.token },
    });
    const data = await response.json();
    if (!response.ok || !data.success) throw new Error('Cloudflare read failed');
    return withInfo ? data : data.result;
  };
}
