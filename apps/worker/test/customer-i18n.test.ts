import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (file: string) => readFile(new URL('../../web/public/' + file, import.meta.url), 'utf8');
const source = await read('js/customer-i18n.js');
const { translate, message } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

test('customer translations preserve dynamic identifiers and localize nested wheel results', () => {
  const result = message('Keputusan direkodkan: {0}.', message('Hadiah {0}', 3));
  assert.equal(translate(result, 'ms'), 'Keputusan direkodkan: Hadiah 3.');
  assert.equal(translate(result, 'zh'), '抽奖结果：奖品 3。');
  assert.equal(translate(result, 'en'), 'Result: Prize 3.');
  const ref = message('Rujukan: {0}. Jika nombor ini layak, minta kod daripada pentadbir dalam masa 5 minit. Tiada SMS dihantar.', 'a1234567');
  for (const lang of ['ms', 'zh', 'en']) assert.match(translate(ref, lang), /a1234567/);
});

test('H5 and Mini App customer copy includes both Chinese and English translations', async () => {
  const html = await read('index.html');
  const labels = [...html.matchAll(/>([^<>]+)</g)].map(m => m[1].trim()).filter(x =>
    /^[A-Za-z]/.test(x) && !['EVO CLUB', 'Bahasa Melayu', 'English'].includes(x));
  const app = await read('js/app.js');
  const errors = [...app.matchAll(/[A-Z_]+: '([^']+)'/g)].map(m => m[1]);
  assert.ok(labels.length > 25 && errors.length > 20);
  for (const label of [...labels, ...errors]) {
    assert.match(translate(label, 'zh'), /[\u4e00-\u9fff]/, label);
    assert.notEqual(translate(label, 'en'), label);
  }
});
