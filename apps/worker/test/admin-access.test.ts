import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

// Execute the actual admin page module against its form controls; network handlers are not invoked.
const source = (await readFile(new URL('../../web/public/js/admin.js', import.meta.url), 'utf8')).replace(/^import[^\n]*\n/gm, '');
const editor = (await readFile(new URL('../../web/public/js/admin-pools.js', import.meta.url), 'utf8')).replace('export function', 'function');
const receipts = (await readFile(new URL('../../web/public/js/redemptions.js', import.meta.url), 'utf8')).replaceAll('export function', 'function');
const modules = 'const createStaffPage=()=>({start(){},end(){}});const receiptHistory=(()=>{'+receipts+';return receiptHistory;})();\n'+editor;
function form(apiRequest?: Function) {
  const controls = new Map<string, any>();
  const buttons: any[] = [];
  const createElement = (tag: string) => {
    const element = {
      value: '', hidden: false, required: false, textContent: '', classList: { toggle() {} },
      addEventListener(this: any, name: string, fn: Function) { this['on' + name] = fn; },
      reset() {}, replaceChildren() {}, append() {}, scrollIntoView() {}, options: [],
    };
    if (tag === 'button') buttons.push(element);
    return element;
  };
  const get = (id: string) => {
    if (!controls.has(id)) controls.set(id, createElement('div'));
    return controls.get(id);
  };
  const window = new EventTarget();
  const render = runInNewContext(modules + '\n' + source + '\nshowAccess;', {
    document: { getElementById: get, createElement }, window, apiRequest, URLSearchParams, clearTimeout,
  });
  const button = { disabled: false };
  const login = (name: string) => {
    get('adminKey').value = name;
    get('loginForm').onsubmit({ submitter: button, preventDefault() {} });
  };
  const navigateBack = () => {
    for (const event of ['pagehide', 'pageshow']) window.dispatchEvent(Object.assign(new Event(event), { persisted: true }));
  };
  return { get, render, buttons, login, button, navigateBack };
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const sales = { salesmen: [], totalVerified: 2 };
const grants = { grants: [], total: 0 };
const config = { appEnv: 'staging', smsProvider: 'staging_owner' };

for (const phase of ['sales', 'config', 'grants'] as const) {
  for (const late of ['success', '401']) {
    test(`admin page return during ${phase} allows immediate login and ignores late ${late}`, async () => {
      const previous = Promise.withResolvers<object>();
      const current = Promise.withResolvers<object>();
      const logins: string[] = [], grantReads: string[] = [], unexpected: string[] = [];
      let paused = false;
      const { get, login, button, navigateBack } = form(async (path: string, options: any) => {
        const owner = options?.headers['X-Admin-Key'];
        let step: typeof phase;
        if (path === '/api/admin/salesmen') { step = 'sales'; logins.push(owner); }
        else if (path === '/api/auth/config') step = 'config';
        else if (path.startsWith('/api/admin/ticket-grants?')) { step = 'grants'; grantReads.push(owner); }
        else if (path.startsWith('/api/admin/club-redemptions?')) return { rows: [], total: 0, discount: 0 };
        else { unexpected.push(path); throw Error('Unexpected fixture call'); }
        if (logins.length === 1 && phase === step) { paused = true; return previous.promise; }
        if (step === 'sales' && owner === 'second') return current.promise;
        return { sales, config: {}, grants }[step];
      });
      login('first');
      await settle();
      assert.equal(paused, true);
      assert.equal(button.disabled, true);
      navigateBack();
      assert.equal(button.disabled, false);
      assert.equal(get('adminKey').value, '');
      assert.equal(get('dashboard').hidden, true);
      assert.equal(get('loginPanel').hidden, false);
      login('second');
      assert.deepEqual(logins, ['first', 'second']);
      if (late === 'success') {
        previous.resolve({ sales, config, grants }[phase]);
        await settle();
        assert.equal(button.disabled, true);
        assert.equal(get('dashboard').hidden, true);
        assert.equal(get('testOtpPanel').hidden, true);
        assert.equal(get('grantsSummary').textContent, '');
        get('loginForm').onsubmit({ submitter: button, preventDefault() {} });
        assert.deepEqual(logins, ['first', 'second']);
      }
      current.resolve(sales);
      await settle();
      if (late === '401') {
        previous.reject({ status: 401 });
        await settle();
      }
      assert.equal(button.disabled, false);
      assert.equal(get('dashboard').hidden, false);
      assert.equal(get('testOtpPanel').hidden, true);
      assert.equal(get('status').textContent, '数据已更新。');
      assert.deepEqual(grantReads, phase === 'grants' ? ['first', 'second'] : ['second']);
      await get('refreshGrantsBtn').onclick();
      assert.equal(grantReads.at(-1), 'second');
      assert.deepEqual(unexpected, []);
    });
  }
}

for (const late of ['success', '401']) {
  test(`a previous admin refresh cannot reload new details or release a new refresh on late ${late}`, async () => {
    const previous = Promise.withResolvers<object>();
    const current = Promise.withResolvers<object>();
    const list = { salesmen: [{ id: 'example', name: 'Demo' }], totalVerified: 0 };
    const reads: string[] = [], details: string[] = [], unexpected: string[] = [];
    const { get, login, buttons, navigateBack } = form(async (path: string, options: any) => {
      const owner = options?.headers['X-Admin-Key'];
      if (path === '/api/admin/salesmen') {
        reads.push(owner);
        if (reads.length === 2) return previous.promise;
        if (reads.length === 4) return current.promise;
        return list;
      }
      if (path.startsWith('/api/admin/salesmen/example/acquisitions?')) {
        details.push(owner);
        return { acquisitions: [], total: 0 };
      }
      if (path === '/api/auth/config') return {};
      if (path.startsWith('/api/admin/ticket-grants?')) return grants;
      if (path.startsWith('/api/admin/club-redemptions?')) return { rows: [], total: 0, discount: 0 };
      unexpected.push(path);
      throw Error('Unexpected fixture call');
    });
    login('first');
    await settle();
    const refresh = get('refreshBtn');
    const oldRefresh = refresh.onclick({ currentTarget: refresh });
    assert.equal(refresh.disabled, true);
    navigateBack();
    login('second');
    await settle();
    await buttons.findLast(b => b.textContent === '查看明细').onclick();
    assert.deepEqual(details, ['second']);
    if (late === 'success') {
      previous.resolve(list);
      await oldRefresh;
      assert.deepEqual(details, ['second']);
    }
    assert.equal(refresh.disabled, false);
    const newRefresh = refresh.onclick({ currentTarget: refresh });
    if (late === '401') {
      previous.reject({ status: 401 });
      await oldRefresh;
    }
    assert.equal(refresh.disabled, true);
    assert.equal(get('dashboard').hidden, false);
    current.resolve(list);
    await newRefresh;
    assert.equal(refresh.disabled, false);
    assert.deepEqual(reads, ['first', 'first', 'second', 'second']);
    assert.deepEqual(details, ['second', 'second']);
    assert.deepEqual(unexpected, []);
  });
}

test('a failed current admin login releases the form for an immediate retry', async () => {
  const failures = [{ status: 403, code: 'ADMIN_FORBIDDEN' }, new TypeError('offline')];
  const { get } = form(async () => { throw failures.shift(); });
  const button = { disabled: false };
  get('loginForm').querySelector = () => button;
  for (const message of [/管理密钥/, /网络连接失败/]) {
    get('adminKey').value = 'sample';
    get('loginForm').onsubmit({ submitter: null, preventDefault() {} });
    assert.equal(button.disabled, true);
    await settle();
    assert.equal(button.disabled, false);
    assert.equal(get('adminKey').value, '');
    assert.equal(get('loginPanel').hidden, false);
    assert.match(get('status').textContent, message);
  }
});

test('disabled configured salesman can edit quota without a password or first-time setup prompt', () => {
  const f = form();
  f.render({ passwordConfigured: true, loginEnabled: false, dailyLimit: 3, totalLimit: 8, dailyUsed: 1, totalUsed: 2 });
  assert.equal(f.get('salesPassword').required, false);
  assert.match(f.get('accessSummary').textContent, /已设置密码/);
  assert.match(f.get('accessSummary').textContent, /停用/);
  assert.doesNotMatch(f.get('accessSummary').textContent, /未设置密码/);
  assert.equal(f.get('dailyLimit').value, 3);
});

test('switching access forms keeps first-time password required and configured password optional', () => {
  const f = form();
  for (const passwordConfigured of [true, false, true]) {
    f.render({ passwordConfigured, loginEnabled: passwordConfigured, dailyLimit: 0, totalLimit: 0, dailyUsed: 0, totalUsed: 0 });
    assert.equal(f.get('salesPassword').required, !passwordConfigured);
  }
});

test('admin errors stay in Chinese even when the server returns English', () => {
  const message = runInNewContext(modules + '\n' + source + '\nadminErrorText;', {
    apiRequest: () => assert.fail('Unexpected request'),
    document: { getElementById: () => ({ addEventListener() {} }) }, window: { addEventListener() {} },
  });
  assert.match(message({ code: 'ADMIN_FORBIDDEN' }), /管理密钥/);
  assert.match(message({ code: 'INVALID_QUOTA' }), /额度/);
  assert.match(message({ code: 'SALES_CODE_EXISTS' }), /已存在/);
  assert.equal(message({ code: 'UNKNOWN', message: 'Internal server error' }), '请求失败，请稍后重试。');
  assert.match(message({ name: 'TypeError', message: 'Failed to fetch' }), /网络/);
});
