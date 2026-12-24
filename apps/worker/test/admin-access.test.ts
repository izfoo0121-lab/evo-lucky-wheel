import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

// Execute the actual admin page module against its form controls; network handlers are not invoked.
const source = (await readFile(new URL('../../web/public/js/admin.js', import.meta.url), 'utf8')).replace(/^import[^\n]*\n/gm, '');
const editor = (await readFile(new URL('../../web/public/js/admin-pools.js', import.meta.url), 'utf8')).replace('export function', 'function');
const receipts = (await readFile(new URL('../../web/public/js/redemptions.js', import.meta.url), 'utf8')).replaceAll('export function', 'function');
const modules = 'const receiptHistory=(()=>{'+receipts+';return receiptHistory;})();\n'+editor;
function form() {
  const controls = new Map<string, any>();
  const get = (id: string) => {
    if (!controls.has(id)) controls.set(id, { value: '', hidden: false, required: false, textContent: '', addEventListener() {} });
    return controls.get(id);
  };
  const render = runInNewContext(modules + '\n' + source + '\nshowAccess;', {
    document: { getElementById: get }, window: { addEventListener() {} },
  });
  return { get, render };
}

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
    document: { getElementById: () => ({ addEventListener() {} }) }, window: { addEventListener() {} },
  });
  assert.match(message({ code: 'ADMIN_FORBIDDEN' }), /管理密钥/);
  assert.match(message({ code: 'INVALID_QUOTA' }), /额度/);
  assert.match(message({ code: 'SALES_CODE_EXISTS' }), /已存在/);
  assert.equal(message({ code: 'UNKNOWN', message: 'Internal server error' }), '请求失败，请稍后重试。');
  assert.match(message({ name: 'TypeError', message: 'Failed to fetch' }), /网络/);
});
