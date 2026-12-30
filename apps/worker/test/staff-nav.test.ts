import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../../web/public/js/staff.js', import.meta.url), 'utf8');

function workspace(tops: number[], hash = '') {
  const events = new Map<string, () => void>();
  const window = {
    location: { hash }, scrollY: 200, innerHeight: 700,
    addEventListener: (event: string, callback: () => void) => events.set(event, callback),
  };
  const links = ['#redeemPanel', '#grantPanel', '#historyPanel', '#reviewPanel'].map((hash, i) => ({
    hash, current: '', addEventListener() {},
    setAttribute(name: string, value: string) { if (name === 'aria-current') this.current = value; },
    removeAttribute(name: string) { if (name === 'aria-current') this.current = ''; },
    getClientRects: () => Number.isFinite(tops[i]) ? [{}] : [],
    getBoundingClientRect: () => ({ top: tops[i] }),
  }));
  const document = {
    documentElement: { scrollHeight: 1700 },
    querySelectorAll: () => [],
    querySelector: (selector: string) => selector === '.workspace-nav'
      ? { querySelectorAll: () => links } : links.find(link => link.hash === selector),
  };
  runInNewContext(source.replace(/^export /gm,''), { document, window });
  const active = () => links.filter(link => link.current === 'location').map(link => link.hash);
  return { window, active, emit: (name: string) => events.get(name)?.() };
}

test('side-by-side panels follow the selected fragment even when the page does not scroll', () => {
  const tops = [78, 78, 800, 1200];
  const page = workspace(tops, '#redeemPanel');
  assert.deepEqual(page.active(), ['#redeemPanel']);
  page.window.location.hash = '#grantPanel';
  page.emit('hashchange');
  assert.deepEqual(page.active(), ['#grantPanel']);
  tops[1] = 450;
  page.emit('resize');
  assert.deepEqual(page.active(), ['#redeemPanel']);
});

test('scrolling to the bottom selects the final visible panel even below the sticky header', () => {
  const tops = [-800, -800, -100, 330];
  const page = workspace(tops, '#historyPanel');
  assert.deepEqual(page.active(), ['#historyPanel']);
  page.window.scrollY = 999.5;
  page.emit('scroll');
  assert.deepEqual(page.active(), ['#reviewPanel']);
  tops[3] = NaN;
  page.emit('resize');
  assert.deepEqual(page.active(), ['#historyPanel']);
});

test('a fragment can still select a short penultimate panel clamped at the same bottom offset', () => {
  const page = workspace([-800, -800, 120, 400], '#historyPanel');
  page.window.scrollY = 1000;
  page.emit('scroll');
  assert.deepEqual(page.active(), ['#historyPanel']);
  page.window.location.hash = '#reviewPanel';
  page.emit('hashchange');
  assert.deepEqual(page.active(), ['#reviewPanel']);
});

test('a tall viewport keeps the selected visible panel when the whole page fits', () => {
  const tops = [330, 330, 860, 1230];
  const page = workspace(tops);
  page.window.scrollY = 0;
  page.window.innerHeight = 1700;
  page.emit('resize');
  assert.deepEqual(page.active(), []);
  page.window.location.hash = '#grantPanel';
  page.emit('hashchange');
  assert.deepEqual(page.active(), ['#grantPanel']);
  page.window.location.hash = '#historyPanel';
  page.emit('hashchange');
  assert.deepEqual(page.active(), ['#historyPanel']);
  tops[2] = NaN;
  page.emit('resize');
  assert.deepEqual(page.active(), []);
});

function launch(hash:string, search='') {
  const message={textContent:''};
  const notice={hidden:false,querySelector:()=>message};
  const main={hidden:true,querySelector:()=>({textContent:'private'})};
  const document={title:'EVO Club',documentElement:{scrollTop:600},getElementById:()=>notice,querySelector:()=>main};
  const location={hash,search,pathname:'/admin'};
  const window:any={location};
  window.parent=window;
  let address='',delay=0,expire!:()=>void;
  const page=runInNewContext(source.slice(source.indexOf('export function createStaffPage')).replace('export ','')+'\ncreateStaffPage()',{
    document,window,location,URLSearchParams,navigator:{userAgent:'Demo'},currentSection(){},
    history:{replaceState(_s:any,_t:string,url:string){address=url;}},
    clearTimeout(){},setTimeout(fn:()=>void,ms:number){expire=fn;delay=ms;},
  });
  return {message,notice,main,document,page,address:()=>address,expire:()=>expire(),delay:()=>delay};
}

for(const path of ['/api/admin/telegram-login','/api/salesman/telegram-login']){
  test(path+' distinguishes unavailable, throttled and offline launches without showing the form or retrying',async()=>{
    for (const [error,expected] of [
      [{status:401,code:'UNAVAILABLE'},'此页面无法使用'],
      [{status:401,code:'TG_PROOF_EXPIRED'},'此页面无法使用'],
      [{status:429,code:'RATE_LIMITED'},'操作太频繁，请稍后再从 Telegram 菜单打开'],
      [{code:'RATE_LIMITED'},'操作太频繁，请稍后再从 Telegram 菜单打开'],
      [new TypeError('Failed to fetch'),'连接失败，请从 Telegram 菜单重新打开'],
      [{status:503},'连接失败，请从 Telegram 菜单重新打开'],
    ] as const) {
      const s=launch('#tgWebAppData=demo');
      let attempts=0;
      await s.page.start(async()=>{attempts++;throw error;},path,()=>assert.fail(),()=>s.page.end('expired'));
      assert.equal(attempts,1);
      assert.equal(s.main.hidden,true);
      assert.equal(s.notice.hidden,false);
      assert.equal(s.message.textContent,expected);
      assert.equal(s.delay(),0);
    }
  });
  test(path+' never shows the staff shell on missing or rejected Telegram data, including refresh',async()=>{
    for(const [hash,search] of [['#tgWebAppPlatform=web',''],['#tgWebAppData=demo',''],['#grantPanel','?tg=1']]){
      const s=launch(hash!,search);
      let attempts=0;
      await s.page.start(async()=>{attempts++;throw {code:'UNAVAILABLE'};},path,()=>assert.fail(),()=>s.page.end());
      assert.equal(attempts,Number(hash!.includes('Data')));
      assert.equal(s.main.hidden,true);
      assert.equal(s.notice.hidden,false);
      assert.equal(s.message.textContent,'此页面无法使用');
      assert.equal(s.document.title,'EVO Club');
    }
  });
  test(path+' exposes the browser fallback only outside Telegram and clears the shell on expiry',async()=>{
    const browser=launch('');
    await browser.page.start(()=>assert.fail(),path,()=>assert.fail(),()=>assert.fail());
    assert.equal(browser.main.hidden,false);
    const s=launch('#tgWebAppData=demo%3Dproof&tgWebAppPlatform=web');
    const pending=Promise.withResolvers<any>();
    let body='',opened=false;
    const start=s.page.start((route:string,options:any)=>{
      assert.equal(route,path); body=options.body.initData;return pending.promise;
    },path,()=>{opened=true;},()=>s.page.end());
    assert.equal(body,'demo=proof');
    assert.equal(s.main.hidden,true);
    assert.equal(s.address(),'/admin?tg=1');
    const expiresIn=path.includes('/salesman/')?28800:1800;
    pending.resolve({token:'demo',expiresIn});
    await start;
    assert.equal(s.delay(),expiresIn*1000);
    assert.ok(opened);
    assert.equal(s.main.hidden,false);
    s.expire();
    assert.equal(s.main.hidden,true);
    assert.equal(s.document.documentElement.scrollTop,0);
    assert.match(s.message.textContent,/已过期/);
  });
}

test('a rounded anchor offset at the bottom still selects the requested panel', () => {
  const tops = [-800, -800, 77.8, 455];
  const page = workspace(tops, '#historyPanel');
  page.window.scrollY = 1000;
  page.emit('scroll');
  assert.deepEqual(page.active(), ['#historyPanel']);
  tops[2] = 75;
  page.emit('scroll');
  assert.deepEqual(page.active(), ['#reviewPanel']);
});
