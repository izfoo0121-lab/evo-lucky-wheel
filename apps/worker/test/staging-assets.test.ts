import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { buildAssets, readPublic } from '../../../scripts/staging-assets.mjs';

const files: Map<string, Buffer> = readPublic(fileURLToPath(new URL('../../web/public/', import.meta.url)));
const pages = ['index.html', 'admin.html', 'salesman.html'];
function edit(name: string, from: string, to: string, base = files) {
  const s = base.get(name)!.toString();
  assert.ok(s.includes(from));
  return new Map(base).set(name, Buffer.from(s.replace(from, to)));
}
function digest(input: Map<string, Buffer>) {
  const rows = [...input.keys()].sort().map(name => name+' '+createHash('sha256').update(input.get(name)!).digest('hex'));
  return createHash('sha256').update(rows.join('\n')).digest('hex');
}

test('real staging inputs including query imports and all five HTML entry references build without extras', () => {
  assert.equal(files.size, 23);
  const {forward, rollback, version} = buildAssets(files);
  assert.equal(rollback, undefined);
  assert.equal(version, digest(files));
  let count = 0;
  for (const name of pages) {
    const html = forward.get(name).toString();
    for (const [, resource] of html.matchAll(/(?:href|src)="\/((?:assets|js|css)\/[^"]+|luffman-evo.jpg)"/g)) {
      assert.ok(resource.startsWith('assets/'+version+'/'));
      const path = resource.replace(/\?v=[1-9]\d*$/, '');
      const original = path.slice(('assets/'+version+'/').length);
      assert.ok(files.has(original));
      assert.deepEqual(forward.get(path), files.get(original));
      assert.ok(files.get(name)!.toString().includes('/'+resource.slice(('assets/'+version+'/').length)+'"'));
      if (path.endsWith('.js')) count++;
    }
  }
  assert.equal(count, 5);
  assert.equal(forward.size, 23);
});

test('keeps numeric version suffixes on HTML and module URLs with valid paths', () => {
  const changed = edit('index.html','/js/app.js','/js/app.js?v=5',
    edit('index.html','/css/app.css','/css/app.css?v=3'));
  const {forward,version} = buildAssets(changed);
  const html = forward.get('index.html').toString();
  assert.ok(html.includes('/assets/'+version+'/js/app.js?v=5'));
  assert.ok(html.includes('/assets/'+version+'/css/app.css?v=3'));
  assert.ok(html.includes('href="#spark"'));
  assert.ok(forward.get('assets/'+version+'/js/app.js').toString().includes('./customer-flow.js?v=5'));
});

// Also exercise the old unversioned grammar so a false positive in the original
// release cannot mask a false negative on a broken reference.
const plain = new Map([...files].map(([k,v]) => [k, /\.(js|html)$/.test(k) ? Buffer.from(v.toString().replace(/\?v=\d+/g,'')) : v]));
test('rejects missing and empty bytes, unrelated files and invalid imports even without query parameters', () => {
  assert.doesNotThrow(() => buildAssets(plain));
  const missing = new Map(plain);
  missing.delete('js/app.js');
  assert.throws(() => buildAssets(missing));
  assert.throws(() => buildAssets(new Map(plain).set('js/app.js',Buffer.alloc(0))));
  assert.throws(() => buildAssets(new Map(plain).set('extra.html',Buffer.from('unlisted'))));
  for (const spec of ['./absent.js?v=2','../js/api.js','././api.js','./%61pi.js','./api.js#v','./api.js?v=',
    './api.js?v=1&v=2','./api.js?v=2?foo','./api.js?x=1','./api.js?v=1.2','./api.js?v=2#x',
    './api.js?v=2/../x','//host/api.js','https://example.invalid/api.js','./api.js\\x3fv=2']) {
    assert.throws(() => buildAssets(edit('js/admin.js',"'./api.js'",JSON.stringify(spec),plain)), undefined, spec);
  }
  for (const statement of ['import "./missing.js";','export * from "./no.js";','import("./no.js");','import(variable);']) {
    assert.throws(() => buildAssets(edit('js/app.js','import ',statement+'\nimport ',plain)),undefined,statement);
  }
});

test('rejects broken HTML resources, traversal, bad queries and wrong asset types', () => {
  for (const url of ['/js/absent.js?v=1','/js/app.js?v=1&x=2','/js/app.js#v','/js/%61pp.js','/js/../js/app.js',
    '/js//app.js','/js/app.js?','/css/app.css','//host/js/app.js','/js/app.js?v=2#x','js/app.js']) {
    assert.throws(() => buildAssets(edit('index.html','src="/js/app.js"', "src = '"+url+"'",plain)),undefined,url);
  }
  assert.throws(() => buildAssets(edit('index.html','/css/app.css','/css/missing.css?v=3',plain)));
  assert.throws(() => buildAssets(edit('index.html','/luffman-evo.jpg','/unknown.jpg',plain)));
  assert.throws(() => buildAssets(edit('index.html','src="/js/app.js"','src=/js/missing.js',plain)));
  assert.throws(() => buildAssets(edit('admin.html','/js/admin.js','/js/salesman.js',plain)));
});

test('paired outputs retain the exact old URLs and complete new dependency graph across switch and rollback', () => {
  const previous = edit('js/api.js','export ', '// previous\nexport ',plain);
  const priorHash = digest(previous);
  const {forward, rollback, version} = buildAssets(files, previous, priorHash);
  const prefix = 'assets/'+version+'/';
  for (const pkg of [forward,rollback]) {
    assert.equal(pkg.size,43);
    for (const [name, content] of previous) {
      if (pages.includes(name)) continue;
      assert.deepEqual(pkg.get(name),content);
      assert.deepEqual(pkg.get(prefix+name),files.get(name));
    }
    for (const [name, content] of files) {
      if (!name.endsWith('.js')) continue;
      for (const [, dep] of content.toString().matchAll(/from ['"]\.\/([^'?"]+)/g)) {
        assert.deepEqual(pkg.get(prefix+'js/'+dep),files.get('js/'+dep));
      }
    }
  }
  for (const name of pages) assert.deepEqual(rollback.get(name),previous.get(name));
  assert.notEqual(buildAssets(edit('js/api.js','export ','// amended\nexport ')).version,version);
  assert.throws(() => buildAssets(files,previous));
  assert.throws(() => buildAssets(files,plain,priorHash));
  assert.throws(() => buildAssets(files,undefined,priorHash));
  const damaged = edit('js/app.js','./api.js','./no.js',previous);
  assert.throws(() => buildAssets(files,damaged,digest(damaged)));
});

test('no unversioned asset link can escape checks outside standard tags', () => {
  for (const line of ['<a href="/js/missing.js?v=2">x</a>', '<video src="/css/missing.css"></video>',
    '<script src=/js/absent.js src="/js/admin.js"></script>', '<base href="/elsewhere/">']) {
    const now = line.startsWith('<script') ? edit('admin.html','<script type="module" src="/js/admin.js"></script>',line,plain)
      : edit('index.html','</head>',line+'</head>',plain);
    assert.throws(() => buildAssets(now),undefined,line);
  }
});

test('the prior snapshot is explicit, local and mandatory for retained or readiness builds', async () => {
  const { priorSnapshot } = await import('../../../scripts/staging-assets.mjs');
  assert.equal(priorSnapshot([]), undefined);
  assert.equal(priorSnapshot(['--keep','--previous=offline-aa01BB']), 'offline-aa01BB');
  for (const args of [['--keep'],['--ready'],['--previous=../offline-aaaaaa'],['--previous='],
    ['--previous=offline-aa01BB','--previous=offline-aa01BB'],['--previous=offline-aa01BB/sub']]) {
    assert.throws(() => priorSnapshot(args));
  }
});

test('does not miss embedded resource markup, commented entries or classic scripts', () => {
  for (const ref of ['const template = \'<img src="/js/missing.js">\';', 'const link = \'<link href="/css/app.css">\';']) {
    assert.throws(() => buildAssets(edit('js/api.js','export ',ref+'\nexport ')));
  }
  assert.throws(() => buildAssets(edit('css/app.css', files.get('css/app.css')!.toString(), '/* href="/css/missing.css" */')));
  assert.throws(() => buildAssets(edit('index.html','type="module"','type="text/javascript"')));
  const entry = '<script type="module" src="/js/app.js"></script>';
  assert.throws(() => buildAssets(edit('index.html',entry,'<!--'+entry+'-->')));
});

test('an entry importing a missing named export cannot be published with that dependency', () => {
  const broken = edit('js/admin.js','receiptHistory, formatClubTime','receiptHistory, unshippedClubTime');
  assert.throws(() => buildAssets(broken), /unshippedClubTime/);
});

test('a cached current entry resolves identical claim code on rollback and keeps a suspended reference', async () => {
  const {forward, rollback, version} = buildAssets(files,plain,digest(plain));
  const key = 'tgg_guest_claim_token';
  const current = await import('../../web/public/js/customer-flow.js');
  for (const payload of [{uncertain:true}, {elapsed:true,expiresAt:null,salesCode:null}, {reserved:true,expiresAt:2,salesCode:null}]) {
    for (const blocked of [false,true]) {
      const data = new Map([[key,'fixture-pending'],['tgg_guest_expiry',''],['tgg_guest_sales','ALPHA']]);
      function write(k:string, v?:string) {
        if (blocked) throw new Error('quota');
        if (v === undefined) data.delete(k);
        else data.set(k,v);
      }
      const storage = {getItem:(k:string)=>data.get(k)??null,setItem:write,removeItem:(k:string)=>write(k)};
      let reads=0;
      for (const pkg of [forward,rollback]) {
        // A cached new HTML document still requests its original versioned entry.
        const entry = forward.get('index.html').toString().match(/src="\/(assets\/[^"]+\/js\/app.js)"/)[1];
        const dep = pkg.get(entry).toString().match(/from '\.\/(customer-flow.js)[^']*'/)[1];
        assert.deepEqual(pkg.get('assets/'+version+'/js/'+dep), files.get('js/customer-flow.js'));
        const flow = current.createCustomerFlow({storage:current.trialStorageV2(storage),api:async (path:string)=>{
          assert.equal(path,'/api/wheel/v2/guest-status');
          reads++;
          return payload;
        }});
        await flow.restore();
        flow.expireTrial();
        assert.equal((flow.state.pending ?? flow.state.elapsed)?.claimToken,'fixture-pending');
        assert.equal(data.get(key),'fixture-pending');
      }
      assert.equal(reads,2);
    }
  }
});
