import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { app } from '../src/index.ts';
import { calendar } from '../src/services/weekly-data.ts';
import { createD1Shim, createTestEnv } from './d1-test-utils.ts';

const chat = { id: 77, type: 'private' };
const from = { id: 77, is_bot: false };
const document = { mime_type: 'application/pdf', file_id: 'pdf' };

function fixture(t: TestContext, weeklyLast = false) {
  const { sqlite, db } = createD1Shim(weeklyLast ? '0014' : undefined);
  t.after(() => sqlite.close());
  if (weeklyLast) {
    for (const name of ['0015_daily_wheel', '0016_ticket_grant_integrity', '0017_invoice_shadow_checks', '0014_weekly_info']) {
      sqlite.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
    }
  }
  sqlite.function('unixepoch', () => 100);
  sqlite.exec(`INSERT INTO salesmen(id,code,name,created_at,telegram_user_id) VALUES('s','s','s',1,'77');
    INSERT INTO users(id,telegram_id,phone_e164,referral_code,created_at,updated_at)
    VALUES('u','77','fake-phone','TEST77',1,1)`);
  const env = createTestEnv(db);
  env.TG_API_MODE = 'real';
  env.TG_WEEKLY_OWNER_IDS = '77';
  env.INVOICE_CHECK_MODE = 'shadow';
  env.WEBAPP_PUBLIC_URL = undefined;
  const replies: string[] = [];
  const buttons: { web_app?: { url: string }; callback_data?: string }[][] = [];
  const callbacks: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/answerCallbackQuery')) callbacks.push(body.callback_query_id);
    else if (url.endsWith('/sendMessage')) {
      replies.push(body.text);
      buttons.push(body.reply_markup?.inline_keyboard.flat() ?? []);
    }
    else throw new Error('Unexpected request');
    return Response.json({ ok: true });
  });
  const post = async (update_id: number, payload: object, secret = env.TG_WEBHOOK_SECRET) => {
    const response = await app.request('/webhook/telegram', {
      method: 'POST', body: JSON.stringify({ update_id, ...payload }),
      headers: { 'X-Telegram-Bot-Api-Secret-Token': secret ?? '' },
    }, env);
    return response.status;
  };
  const send = async (id: number, fields: object) => assert.equal(await post(id, {
    message: { chat, from, date: 100 + id, message_id: id, ...fields },
  }), 200);
  const invoices = () => sqlite.prepare('SELECT update_id FROM invoice_checks ORDER BY update_id').all().map(r => r.update_id);
  return { sqlite, env, replies, buttons, callbacks, post, send, invoices };
}

test('private staff menu, /id and weekly review buttons remain separate for a dual-role sender', async t => {
  const { env, send, replies, buttons, sqlite } = fixture(t);
  env.TG_OWNER_IDS = '77';
  const now = 1800000000;
  t.mock.method(Date, 'now', () => now * 1000);
  sqlite.prepare(`INSERT INTO weekly_issue(week, token, stage, until_at, touched)
    VALUES(?, 'sample', 'draft', ?, ?)`).run(calendar(now).week, now + 60, now);
  await send(1, { text: '/id' });
  await send(2, { text: '/weekly' });
  assert.equal(replies[0], 'Telegram ID: 77');
  assert.deepEqual(buttons[0], []);
  assert.deepEqual(buttons[1]?.map(b => b.callback_data), ['wi:sample:review', 'wi:sample:refresh', 'wi:sample:cancel']);
  assert.ok(buttons[1]?.every(b => !b.web_app));
  env.WEBAPP_PUBLIC_URL = 'https://club.example';
  await send(3, { text: '/menu' });
  assert.match(replies[2] ?? '', /\/mingguan/);
  const urls = buttons[2]!.flatMap(b => b.web_app ? [b.web_app.url] : []);
  assert.ok(urls.includes('https://club.example/admin'));
  assert.ok(urls.includes('https://club.example/salesman'));
  assert.ok(urls.some(url => new URL(url).searchParams.get('view') === 'wheel'));
  assert.ok(buttons[2]?.every(b => !b.callback_data));
});

test('neither weekly approval rights alone nor a customer account expose staff buttons', async t => {
  const { env, send, replies, buttons } = fixture(t);
  env.WEBAPP_PUBLIC_URL = 'https://club.example';
  env.TG_OWNER_IDS = '77';
  env.TG_WEEKLY_OWNER_IDS = '78';
  for (const id of [78, 79]) {
    const sender = { chat: { ...chat, id }, from: { ...from, id } };
    await send(id, { ...sender, text: '/menu' });
    assert.match(replies.at(-1) ?? '', /\/mingguan/);
    const links = buttons.at(-1)!.flatMap(b => b.web_app ? [new URL(b.web_app.url).pathname] : []);
    assert.ok(links.length > 0);
    assert.ok(links.every(path => path === '/'));
    assert.ok(buttons.at(-1)?.every(b => !b.callback_data));
  }
  await send(80, { text: '/weekly' });
  assert.equal(replies.length, 2);
});

test('shadow mode authenticates and validates callbacks before processing any invoice or block', async t => {
  const { post, callbacks, replies, invoices, sqlite } = fixture(t);
  const update = {
    callback_query: { id: 'cb', from, data: 'wi:expired', message: { chat, from: { is_bot: true } } },
    message: { chat, from, message_id: 1, document },
    my_chat_member: { chat, from, date: 101, new_chat_member: { status: 'kicked', user: { is_bot: true } } },
  };
  assert.equal(await post(1, update, 'wrong'), 401);
  assert.equal(await post(-1, update), 200);
  assert.deepEqual(callbacks, []);
  assert.equal(await post(1, update), 200);
  assert.deepEqual(callbacks, ['cb']);
  assert.deepEqual(replies, []);
  assert.deepEqual(invoices(), []);
  assert.equal(sqlite.prepare('SELECT 1 FROM telegram_alert_settings').get(), undefined);
});

for (const weekly of [true, false]) {
  test(`documents never run caption or text commands (weekly configured: ${weekly})`, async t => {
    const { env, send, replies, invoices, sqlite } = fixture(t);
    if (!weekly) env.TG_WEEKLY_OWNER_IDS = undefined;
    await send(1, { document, caption: '/weekly' });
    await send(2, { document, caption: '/stop', text: '/stop' });
    await send(2, { document, caption: '/stop' });
    await send(6, { document, caption: '/menu', text: '/id' });
    env.INVOICE_CHECK_MODE = 'off';
    await send(3, { document, caption: '/weekly', text: '/weekly' });
    await send(4, { document, caption: '/stop', text: '/stop' });
    await send(5, { text: 42 });
    assert.deepEqual(invoices(), [1, 2, 6]);
    assert.equal(replies.length, 3);
    for (const text of replies) assert.match(text, /^已收到/);
    assert.equal(sqlite.prepare('SELECT 1 FROM telegram_alert_settings').get(), undefined);
  });
}

for (const mode of ['shadow', 'off']) {
  test(`weekly commands retain access checks and menu visibility (invoice mode: ${mode})`, async t => {
    const { env, send, replies } = fixture(t);
    env.INVOICE_CHECK_MODE = mode;
    await send(1, { text: '/weekly', chat: { ...chat, id: 78 }, from: { id: 78 } });
    await send(2, { text: '/weekly', date: undefined });
    await send(3, { text: '/mingguan', forward_origin: {} });
    await send(4, { text: '/hentimingguan', via_bot: {} });
    await send(5, { text: '/weekly' });
    await send(6, { text: '/mingguan' });
    await send(7, { text: '/hentimingguan' });
    assert.equal(replies.length, 3);
    assert.equal(replies[0], 'Tiada draf semasa.');
    assert.match(replies[1] ?? '', /aktifkan \/notify/);
    assert.match(replies[2] ?? '', /^Info mingguan dimatikan/);
    env.WEBAPP_PUBLIC_URL = 'https://club.example';
    await send(8, { text: '/menu' });
    assert.match(replies.at(-1) ?? '', /\/mingguan/);
    env.TG_WEEKLY_OWNER_IDS = undefined;
    await send(9, { text: '/mingguan' });
    await send(10, { text: '/menu' });
    assert.equal(replies.length, 5);
    assert.doesNotMatch(replies.at(-1) ?? '', /\/mingguan/);
  });
}

for (const late of [false, true]) {
  test(`invoice intake and /stop coexist with 0014 ${late ? 'after' : 'before'} 0015–0017`, async t => {
    const { env, send, sqlite, invoices } = fixture(t, late);
    env.WEBAPP_PUBLIC_URL = 'https://club.example';
    await send(1, { text: '/notify' });
    env.WEBAPP_PUBLIC_URL = undefined;
    await send(2, { text: '/mingguan' });
    await send(3, { document, caption: '/stop' });
    assert.deepEqual(invoices(), [3]);
    assert.ok(sqlite.prepare("SELECT 1 FROM weekly_audience WHERE chat_id='77'").get());
    await send(4, { text: '/stop' });
    for (const table of ['telegram_alert_settings', 'weekly_consent']) {
      assert.ok(sqlite.prepare(`SELECT 1 FROM ${table} WHERE chat_id='77' AND enabled=0 AND update_id=4`).get());
    }
    assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  });
}
