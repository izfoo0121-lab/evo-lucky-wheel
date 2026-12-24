import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { authRoutes } from '../src/routes/auth.ts';

async function setup(config: Record<string, string>) {
  const source = await readFile(new URL('../../web/public/js/turnstile.js', import.meta.url), 'utf8');
  const { createTurnstileController } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const elements = new Map(['turnstileStatus', 'turnstileWidget', 'sendOtpBtn', 'retryTurnstileBtn'].map((id) => [id, { disabled: false, hidden: true, textContent: '', addEventListener() {} }]));
  let options: any;
  let resets = 0;
  const win = { turnstile: { render(_el: unknown, opts: any) { options = opts; return 'widget'; }, remove() {}, reset() { resets++; } } };
  const doc = { getElementById(id: string) { return elements.get(id); } };
  let language = 'ms-my';
  const controller = createTurnstileController(config, { window: win, document: doc, language: () => language });
  await controller.init();
  return { controller, elements, options, switchTo: async (lang: string) => { language = lang; await controller.changeLanguage(true); return options; }, resets: () => resets };
}

test('live widget requires token, clears expiry/error and resets after submission', async () => {
  const { controller, elements, options, resets } = await setup({ appEnv: 'production', turnstileMode: 'mock', turnstileSiteKey: 'public-sitekey' });
  assert.equal(elements.get('sendOtpBtn')?.disabled, true);
  assert.equal(options.sitekey, 'public-sitekey');
  assert.equal(options.language, 'ms-my');
  options.callback('real-token');
  assert.equal(elements.get('sendOtpBtn')?.disabled, false);
  assert.equal(controller.takeToken(), 'real-token');
  assert.equal(elements.get('sendOtpBtn')?.disabled, true);
  assert.throws(() => controller.takeToken());
  controller.finishSubmission();
  assert.equal(resets(), 1);
  assert.equal(elements.get('sendOtpBtn')?.disabled, true);
  options.callback('next-token');
  options['expired-callback']();
  assert.equal(elements.get('sendOtpBtn')?.disabled, true);
  options.callback('third-token');
  options['error-callback']();
  assert.equal(elements.get('sendOtpBtn')?.disabled, true);
});

test('only explicit local mock config supplies mock-pass', async () => {
  const local = await setup({ appEnv: 'local', turnstileMode: 'mock' });
  assert.equal(local.controller.takeToken(), 'mock-pass');
  local.controller.finishSubmission();
  assert.equal(local.controller.takeToken(), 'mock-pass');
  const missing = await setup({ appEnv: 'production', turnstileMode: 'live' });
  assert.equal(missing.elements.get('sendOtpBtn')?.disabled, true);
  assert.throws(() => missing.controller.takeToken());
});

test('auth config exposes sitekey but never Turnstile secret', async () => {
  const response = await authRoutes.request('/config', {}, { APP_ENV: 'production', TURNSTILE_SITE_KEY: 'public-sitekey', TURNSTILE_SECRET_KEY: 'private-secret' } as any);
  const config = await response.json() as any;
  assert.equal(config.turnstileSiteKey, 'public-sitekey');
  assert.ok(!JSON.stringify(config).includes('private-secret'));
});

test('script load failure stays disabled and retry renders the widget', async () => {
  const source = await readFile(new URL('../../web/public/js/turnstile.js', import.meta.url), 'utf8');
  const { createTurnstileController } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const elements = new Map(['turnstileStatus', 'turnstileWidget', 'sendOtpBtn', 'retryTurnstileBtn'].map((id) => [id, { disabled: false, hidden: true, textContent: '', addEventListener() {} }]));
  const scripts: any[] = [];
  let options: any;
  const win: any = { setTimeout() { return 1; }, clearTimeout() {} };
  const doc = {
    getElementById(id: string) { return elements.get(id); },
    createElement() { return { remove() {} }; },
    head: { appendChild(script: any) { scripts.push(script); } },
  };
  const controller = createTurnstileController({ appEnv: 'local', turnstileMode: 'live', turnstileSiteKey: 'sitekey' }, { window: win, document: doc });
  const first = controller.init();
  assert.equal(elements.get('sendOtpBtn')?.disabled, true);
  assert.match(scripts[0].src, /^https:\/\/challenges\.cloudflare\.com\//);
  scripts[0].onerror();
  await first;
  assert.equal(elements.get('sendOtpBtn')?.disabled, true);
  assert.equal(elements.get('retryTurnstileBtn')?.hidden, false);
  assert.throws(() => controller.takeToken());
  const retry = controller.init();
  assert.equal(scripts.length, 2);
  win.turnstile = { render(_el: any, opts: any) { options = opts; return 'widget'; }, reset() {} };
  scripts[1].onload();
  await retry;
  options.callback('issued-token');
  assert.equal(controller.takeToken(), 'issued-token');
  assert.equal(elements.get('sendOtpBtn')?.disabled, true);
  // Modal reopening during an in-flight send must not release the submit lock.
  await controller.init();
  assert.throws(() => controller.takeToken());
  controller.finishSubmission();
  assert.equal(elements.get('sendOtpBtn')?.disabled, true);
  options['timeout-callback']();
  assert.equal(elements.get('retryTurnstileBtn')?.hidden, false);
});

test('switching customer language discards the old Turnstile token and ignores stale callbacks', async () => {
  const { controller, options, switchTo } = await setup({ appEnv: 'staging', turnstileMode: 'real', turnstileSiteKey: 'site' });
  options.callback('old');
  const zh = await switchTo('zh-cn');
  assert.equal(zh.language, 'zh-cn');
  options.callback('late');
  assert.throws(() => controller.takeToken());
  const en = await switchTo('en');
  assert.equal(en.language, 'en');
  en.callback('current');
  zh['expired-callback']();
  assert.equal(controller.takeToken(), 'current');
});
