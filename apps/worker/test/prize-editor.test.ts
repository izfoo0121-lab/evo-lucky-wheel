import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../../web/public/js/admin-pools.js', import.meta.url),'utf8')
  .replace('export function setupPoolEditor','function setupPoolEditor');
const html = readFileSync(new URL('../../web/public/admin.html',import.meta.url),'utf8');
const submit = {preventDefault() {}};
const settle = () => new Promise<void>(resolve=>setImmediate(resolve));
const url = '/api/admin/prize-drafts';
const coupon = {cents:200, label:'Welcome', weight:100, days:14, delay:0, stock:null, active:true, minUnits:1};
const pool = {revision:1, pool:'WELCOME', daily:1000, monthly:2000, maxCents:200, history:[], prizes:[coupon]};

function setup(respond:(path:string,body:any)=>any, options:{
  ask?:(text:string)=>boolean;
  stockInput?:(title:string,initial:number|string,validate:(value:string)=>string)=>Promise<string|null>;
  prompt?:()=>string;
  alert?:(text:string)=>void;
}={}) {
  const controls = new Map<string,any>();
  function element(tag:string) {
    const el:any = {
      tag, children:[], value:'', selectedOptions:[{text:'欢迎奖池'}], textContent:'',
      get valueAsNumber(){return this.value === '' ? NaN : Number(this.value);},
      append(...nodes:any[]) {
        for (const node of nodes) {
          if (typeof node==='string') this.textContent+=node;
          else { node.parent=this; this.children.push(node); }
        }
      },
      replaceChildren(...nodes:any[]) { this.children=[];this.append(...nodes); },
      remove(){ this.parent.children.splice(this.parent.children.indexOf(this),1); },
      reset(){},add(){},focus(){},scrollIntoView(){},
    };
    return el;
  }
  function get(id:string) {
    assert.ok(html.includes('id="'+id+'"'),id);
    if (!controls.has(id)) controls.set(id,element(id));
    return controls.get(id);
  }
  const start = runInNewContext(source+'\nsetupPoolEditor;',{
    document:{getElementById:get,createElement:element},confirm:()=>true, prompt:options.prompt??(()=>'6'),
    alert:options.alert, Option:class {},
  });
  const calls:any[]=[];
  let ended=0;
  const reset = start(async (path:string,opts:any)=>{
    calls.push([path,opts.method || 'GET',opts.body]);
    if(path.endsWith('/club-control')) return {current:{revision:1},history:[]};
    if(path.endsWith('/voucher-settings')) return {revision:1,enabled:1,ttl:90};
    return respond(path,opts.body);
  },()=>{ended++;},options.ask,options.stockInput);
  const open=async(id='draftPanel')=>{
    get(id).open=true;
    get(id).ontoggle();
    await settle();
  };
  return {get,open,reset,calls,ended:()=>ended};
}

test('draft editor saves product, percentage and custom ideas separately, without publishing a pool',async()=>{
  const {open,get,calls}=setup((path,body)=>{
    assert.equal(path,url);
    return body?{...body,revision:1}:{revision:0,drafts:[]};
  });
  assert.equal(calls.length,0);
  await open();
  for(const type of ['Product','Percent','Other']) get('add'+type).onclick();
  const [a,b,c]=get('draftItems').children;
  const input=(row:any,name:string)=>row.children.find((el:any)=>el.children[0]?.name===name).children[0];
  input(a,'name').value='  EVO ';
  input(a,'sku').value='A01';
  input(a,'quantity').value='2';
  input(a,'delivery').value='拟随订单领取';
  input(a,'valueCents').value='1.50';
  input(a,'weightBps').value='0';
  input(b,'name').value='会员优惠';
  input(b,'percentBps').value='8.25';
  input(c,'name').value='<b>sample</b>';
  input(c,'validDays').value='7';
  get('draftForm').onsubmit(submit); await settle();
  assert.equal(calls.length,2);
  assert.equal(calls[1][1],'PUT');
  const blank={sku:null,quantity:null,delivery:null,valueCents:null,weightBps:null,percentBps:null,validDays:null};
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1][2])),{revision:0,drafts:[
    {...blank,kind:'PRODUCT',name:'EVO',sku:'A01',quantity:2,delivery:'拟随订单领取',valueCents:150,weightBps:0},
    {...blank,kind:'PERCENT',name:'会员优惠',percentBps:825},
    {...blank,kind:'OTHER',name:'<b>sample</b>',validDays:7},
  ]});
  assert.equal(input(get('draftItems').children[2],'name').value,'<b>sample</b>');
  assert.match(get('draftStatus').textContent,/已保存/);
});

test('invalid draft numbers and blank names do not write; conflict or malformed success preserves inputs',async()=>{
  let malformed=false;
  const {open,get,calls}=setup((path,body)=>{
    if(!body)return {revision:1,drafts:[]};
    if(malformed)return {revision:2,drafts:[]};
    throw Object.assign(Error(),{code:'PRIZE_DRAFT_CHANGED',status:409});
  });
  await open();get('addProduct').onclick();
  const row=get('draftItems').children[0];
  const field=(key:string)=>row.children.find((el:any)=>el.children[0]?.name===key).children[0];
  const save=async()=>{get('draftForm').onsubmit(submit);await settle();};
  field('name').value='  ';await save();
  field('name').value='A';
  for(const bad of ['1.001','1e2','-1','1000000.01']){field('valueCents').value=bad;await save();}
  assert.equal(calls.length,1);
  field('valueCents').value='0';await save();
  assert.equal(calls.length,2);
  assert.doesNotMatch(get('draftStatus').textContent,/已保存/);
  malformed=true;await save();
  assert.equal(get('draftItems').children[0],row);
  assert.equal(field('name').value,'A');
  assert.doesNotMatch(get('draftStatus').textContent,/已保存/);
});

for(const late of ['success','401']){
  test('draft editor discards late '+late+' after logout and next login',async()=>{
    const gate=Promise.withResolvers<any>();
    let requests=0;
    const {open,get,reset,ended}=setup(()=> ++requests===1?gate.promise:{revision:4,drafts:[]});
    await open();reset();await open();
    if(late==='401')gate.reject(Object.assign(Error(),{status:401}));
    else gate.resolve({revision:1,drafts:[]});
    await settle();
    assert.equal(ended(),0);
    assert.match(get('draftStatus').textContent,/v4/);
    get('addOther').onclick();
    reset();
    assert.equal(get('draftItems').children.length,0);
    assert.equal(get('draftStatus').textContent,'');
  });
}

for (const labels of [true,false]) {
  test('fixed editor '+(labels?'publishes only valid labels':'omits labels with a previous Worker'),async()=>{
    const {open,get,calls}=setup((path,body)=>body?{...pool,...body,revision:2}:
      {...pool,prizes:[labels?coupon:{...coupon,label:undefined}]});
    get('poolChoice').value='WELCOME';
    await open('poolPanel');
    const label=get('poolItems').children[0].children.find((el:any)=>el.children[0]?.name==='label')?.children[0];
    const save=async()=>{get('poolForm').oninput();get('poolForm').onsubmit(submit);await settle();};
    if(labels) {
      assert.equal(label.value,'Welcome');
      for(const invalid of ['RM 20','25％','ＭＹＲ 2','4.5','<value>']){
        label.value=invalid;await save();
      }
      assert.equal(calls.filter(c=>c[1]==='PUT').length,0);
      label.value='   EVO Club  ';
    } else assert.equal(label,undefined);
    await save();
    const writes=calls.filter(c=>c[1]==='PUT');
    assert.equal(writes.length,1);
    assert.equal(writes[0][0],labels?'/api/admin/pools-v2/WELCOME':'/api/admin/pools/WELCOME');
    const first=writes[0][2].prizes[0];
    assert.equal(Object.hasOwn(first,'label'),labels);
    if(labels)assert.equal(first.label,'EVO Club');
    assert.equal(first.cents,200);
  });
}

test('a delayed save cannot replace a later owner session or be submitted twice', async()=>{
  const gate=Promise.withResolvers<any>();
  let reads=0;
  const {open,get,reset,calls}=setup((path,body)=>body?gate.promise:{revision:reads++?9:2,drafts:[]});
  await open();
  get('addOther').onclick();
  const row=get('draftItems').children[0];
  row.children.find((el:any)=>el.children[0]?.name==='name').children[0].value='Old proposal';
  get('draftForm').onsubmit(submit);
  get('draftForm').onsubmit(submit);
  assert.equal(calls.filter(c=>c[1]==='PUT').length,1);
  reset();
  await open();
  gate.resolve({...calls[1][2],revision:3});
  await settle();
  assert.match(get('draftStatus').textContent,/v9/);
  assert.equal(get('draftItems').children.length,0);
});

test('malformed draft reads cannot enable overwriting an unknown record', async()=>{
  for (const payload of [{revision:1,drafts:[],future:true},
    {revision:1,drafts:[{kind:['OTHER'],name:'sample',sku:null,delivery:null,
      quantity:null,valueCents:null,percentBps:null,weightBps:null,validDays:null}]}]) {
    const {open,get,calls}=setup(()=>payload);
    await open();
    assert.match(get('draftStatus').textContent,/失败/);
    get('addProduct').onclick();
    assert.equal(get('draftItems').children.length,0);
    assert.equal(calls.length,1);
  }
});

test('a previous Worker ignoring a submitted label cannot present it as saved', async()=>{
  const {open,get}=setup((path,body)=>body?{...pool,revision:2,prizes:[{...coupon,label:undefined}]}:pool);
  get('poolChoice').value='WELCOME';
  await open('poolPanel');
  const row=get('poolItems').children[0];
  const label=row.children.find((el:any)=>el.children[0]?.name==='label').children[0];
  label.value='Lunch';
  get('poolForm').oninput();get('poolForm').onsubmit(submit);await settle();
  assert.match(get('poolStatus').textContent,/无法确认券名称/);
  assert.equal(get('poolItems').children[0],row);
  assert.equal(label.value,'Lunch');
});

const stocked={...pool,revision:3,prizes:[{...coupon,stockKey:'old',held:2,used:1,stock:9}]};
test('Telegram stock edits use in-page validation and require confirmation before writing',async()=>{
  for(const value of [null,'9','3','','1000000','2','cancel-confirm']) {
    let asked=0, inputs=0;
    const {get,open,calls}=setup(()=>stocked,{
      alert:()=>assert.fail(),prompt:()=>assert.fail(),
      async stockInput(title,initial,validate) {
        inputs++;
        assert.match(title,/累计库存上限/);
        assert.equal(initial,9);
        for(const bad of ['2','-1','3.1','+4',' 4','1000001']) assert.match(validate(bad),/整数/);
        for(const good of ['3','1000000','']) assert.equal(validate(good),'');
        return value==='cancel-confirm'?'4':value;
      },
      ask(text){asked++;assert.match(text,/累计库存上限/);return value!=='cancel-confirm';},
    });
    get('poolChoice').value='WELCOME';
    await open('poolPanel');
    const button=get('poolItems').children[0].children.find((el:any)=>el.textContent==='调整库存');
    await button.onclick();await settle();
    const posts=calls.filter(([,method])=>method==='POST');
    const saved=value!==null && ['3','','1000000'].includes(value);
    assert.equal(asked,Number(saved || value==='cancel-confirm'));
    assert.equal(posts.length,Number(saved));
    if(saved) {
      assert.equal(posts[0][0],'/api/admin/pools-v2/WELCOME/stock');
      assert.equal(posts[0][2].stock,value===''?null:Number(value));
    }
    get('poolForm').oninput();
    await button.onclick();
    assert.match(get('poolStatus').textContent,/请先发布/);
    assert.equal(inputs,1);
  }
});

test('browser stock edits keep native prompts and validation alerts',async()=>{
  const alerts:string[]=[];
  const {get,open,calls}=setup(()=>stocked,{prompt:()=>'1.5',alert:message=>alerts.push(message)});
  get('poolChoice').value='WELCOME';
  await open('poolPanel');
  const button=get('poolItems').children[0].children.find((el:any)=>el.textContent==='调整库存');
  await button.onclick();
  get('poolForm').oninput();
  await button.onclick();
  assert.match(alerts[0],/整数/);
  assert.match(alerts[1],/请先发布/);
  assert.equal(calls.some(([,method])=>method==='POST'),false);
});

for (const action of ['stock','restore']) {
  test('named pool '+action+' does not fall back or confirm after a Worker downgrade',async()=>{
    for(const missing of [true,false]) {
      const current={...pool,revision:3,prizes:[{...coupon,stockKey:'old',held:1,used:1}]};
      const {open,get,calls}=setup((path,body)=>{
        if (!body) return current;
        if (missing) throw Object.assign(Error('unsupported'),{status:404});
        return {...current,revision:4,prizes:[{...coupon,label:undefined}]};
      });
      get('poolChoice').value='WELCOME';
      await open('poolPanel');
      const row=get('poolItems').children[0];
      if (action==='stock') row.children.find((el:any)=>el.textContent==='调整库存').onclick();
      else { get('poolHistory').value='1'; get('restorePool').onclick(); }
      await settle();
      const paths=calls.filter(([,method])=>method==='POST').map(([p])=>p);
      assert.deepEqual(paths,['/api/admin/pools-v2/WELCOME/'+action]);
      assert.match(get('poolStatus').textContent,/无法确认券名称|不支持/);
      assert.equal(get('poolItems').children[0],row);
    }
  });
}
