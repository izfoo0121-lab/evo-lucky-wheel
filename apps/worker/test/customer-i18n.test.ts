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

test('voucher states, dates, sources and wheel labels are available in all three languages', () => {
  for (const key of ['Baucar saya','Aktif','Belum bermula','Luput','Dibatalkan','Telah digunakan',
    'Baucar terdahulu','Hadiah alu-aluan','Hadiah pembelian','Bermula','Diterima','Tamat tempoh',
    'Memuatkan baucar…','Belum ada baucar.','Roda alu-aluan','Roda pembelian']) {
    assert.equal(translate(key,'ms'),key);
    assert.match(translate(key,'zh'),/[一-龥]/);
    assert.notEqual(translate(key,'en'),key);
  }
});

test('legacy money keeps the original marker and never guesses RM for unknown amounts',async () => {
  const module = await read('js/vouchers.js');
  const {legacyMoney} = await import('data:text/javascript;base64,'+Buffer.from(module).toString('base64'));
  for (const lang of ['ms','en','zh']) {
    const text = (s:string)=>translate(s,lang);
    assert.equal(legacyMoney(2000,'$5 Instant Discount',text),'$ 20.00');
    assert.equal(legacyMoney(2000,'RM2',text),'RM 20.00');
    assert.equal(legacyMoney(500,'Ujian',text),'5.00 · '+text('Mata wang tidak dinyatakan'));
    assert.doesNotMatch(legacyMoney(500,'Ujian',text),/RM/);
    for(const key of ['Roda terdahulu','Belanja minimum','Mata wang tidak dinyatakan','Syarat asal']) {
      if(lang!=='ms') assert.notEqual(text(key),key);
    }
  }
});
