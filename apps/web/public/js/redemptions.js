const $=id=>document.getElementById(id);
const money=cents=>'RM '+(cents/100).toFixed(2);
const labels={PENDING:'待对账',MATCHED:'已核对',FLAGGED:'异常'};

export function formatClubTime(seconds){
  return new Date(seconds*1000).toLocaleString('zh-CN',{timeZone:'Asia/Kuala_Lumpur',hour12:false})+' MYT';
}

export function receiptHistory(request,owner,logout,ask=message=>confirm(message)){
  const base=owner?'/api/admin/club-redemptions':'/redemptions';
  const limit=25;
  let seq=0,offset=0,applied='';
  const note=text=>{$('usesTotal').textContent=text;};
  function failed(error){
    if([401,403].includes(error.status)) return logout();
    note('无法确认记录或状态已变化，请重新查询。');
  }
  async function load(start=0){
    const generation=++seq;
    $('usesRows').replaceChildren();
    $('usesPrev').disabled=$('usesNext').disabled=true;
    note('正在核对记录…');
    const params=new URLSearchParams({invoice:$('usesInvoice').value.trim().toUpperCase(),review:$('usesFilter').value});
    if(owner) params.set('salesmanId',$('usesSeller').value);
    const filter=params.toString();
    if(filter!==applied)start=0;
    const page=async at=>{
      const data=await request(base+'?'+filter+'&offset='+at);
      if(!Array.isArray(data?.rows)||!Number.isSafeInteger(data.total)||data.total<0||
        !Number.isSafeInteger(data.discount)||data.discount<0)throw Error();
      return data;
    };
    try{
      let data=await page(start);
      if(generation!==seq)return;
      // Reviewing the only item on a filtered last page can remove that page.
      // Keep the same filters and allow at most one corrective read.
      if(start>0&&start>=data.total){
        start=Math.max(0,Math.floor((data.total-1)/limit)*limit);
        if(data.total>0)data=await page(start);
        if(generation!==seq)return;
      }
      // Reviewers may have removed yet another page during the corrective read.
      // Never display an out-of-range page or keep chasing a changing result set.
      if((start>0 && start>=data.total) || data.rows.length!==Math.min(limit,data.total-start))throw Error();
      let subtotal=0;
      for(const row of data.rows){
        if(!Number.isSafeInteger(row.discount_cents)||row.discount_cents<=0||
           !Number.isSafeInteger(row.amount_cents)||row.amount_cents<row.discount_cents)throw Error();
        subtotal+=row.discount_cents;
      }
      const unseen=data.total-data.rows.length;
      if(data.discount-subtotal<unseen || (!unseen && subtotal!==data.discount))throw Error();
      applied=filter;
      offset=start;
      for(const row of data.rows){
        const tr=document.createElement('tr');
        const cell=text=>{const td=document.createElement('td');td.textContent=text;tr.append(td);return td;};
        cell(formatClubTime(row.created_at)+' · '+row.salesman_code);
        cell(row.sale_reference+' / '+row.id);
        cell(row.member_code+' · '+row.purchase_quantity+' 条'+(row.stacked?' · 有普通折扣':''));
        cell([row.amount_cents,row.discount_cents,row.amount_cents-row.discount_cents].map(money).join(' / '));
        const td=cell(labels[row.review]);
        if(owner)for(const [decision,label] of Object.entries(labels)){
          if(decision===row.review)continue;
          const btn=document.createElement('button');
          btn.className='btn btn-ghost';btn.textContent='标为'+label;
          btn.onclick=async()=>{
            if(generation!==seq||!await ask('将单据 '+row.sale_reference+' 标为'+label+'？仅更改对账状态，不退券。')||generation!==seq)return;
            td.querySelectorAll('button').forEach(b=>b.disabled=true);
            try{
              const response=await request(base+'/'+row.id,{method:'PUT',body:{previous:row.review,revision:row.review_version,decision}});
              if(response.ok!==true)throw Error();
              if(generation===seq)await load(offset);
            }catch(e){if(generation===seq)failed(e);}
          };
          td.append(btn);
        }
        $('usesRows').append(tr);
      }
      note('共 '+data.total+' 笔 · 抵扣 '+money(data.discount)+' · 第 '+(start/limit+1)+' 页');
      $('usesPrev').disabled=start===0;$('usesNext').disabled=start+limit>=data.total;
    }catch(e){if(generation===seq)failed(e);}
  }
  $('usesSearch').onsubmit=e=>{e.preventDefault();void load();};
  $('usesPrev').onclick=()=>load(Math.max(0,offset-limit));
  $('usesNext').onclick=()=>load(offset+limit);
  return {load,clear(){++seq;offset=0;applied='';$('usesRows').replaceChildren();$('usesSearch').reset();note('');
    if(owner)$('usesSeller').replaceChildren();}};
}

export function setupCheckout(request,logout,notify,ask){
  const history=receiptHistory(request,false,logout);
  let session=0,scan=0,lock=null,pending=null,busy=false,deadline=0,timer;
  const video=$('scanPreview');
  let action='lockBtn';
  function say(text,kind='info'){
    if(notify)notify(text,kind,action);
    else $('useStatus').textContent=text;
  }
  const base='/redemptions/';
  function stop(){
    ++scan;
    video.srcObject?.getTracks().forEach(track=>track.stop());
    video.srcObject=null;video.hidden=true;$('scanVoucher').textContent='扫描顾客二维码';
  }
  function render(){
    $('lockForm').hidden=$('lockBtn').hidden=!!lock;
    $('useForm').hidden=$('useSubmit').hidden=$('unlockBtn').hidden=!lock;
    $('scanVoucher').disabled=$('lockBtn').disabled=busy;
    $('useFields').disabled=!!pending||busy;
    $('unlockBtn').disabled=!!pending||busy;
    $('useSubmit').disabled=busy||(!pending && performance.now()>=deadline);
    $('useSubmit').textContent=pending&&!busy?'用原单据重试并查询结果':'确认核销';
  }
  function clear(){
    stop();clearInterval(timer);lock=pending=null;
    $('lockForm').reset();$('useForm').reset();
    for(const id of ['useDetails','useClock','useNet'])$(id).textContent='';
    render();
  }
  function tick(){
    const left=Math.max(0,Math.ceil((deadline-performance.now())/1000));
    $('useClock').textContent=left?'锁券剩余 '+left+' 秒':'锁券已到期。已提交的交易请先查询记录。';
    if(!left){
      clearInterval(timer);render();
      if(!pending&&!busy)say('锁券已到期，请重新锁券。','error');
    }
  }
  function error(e){
    if([401,403].includes(e.status))return logout();
    say(({RATE_LIMITED:'查询过于频繁，请稍后再试。',LOCK_UNAVAILABLE:'凭证无效、已锁定或过期。请核对记录后重新扫码。',
      INVOICE_CONFLICT:'该单据已抵扣或与发放记录不符，请核对销售员、会员及条数。',
      INVALID_REDEMPTION:'请核对会员、单据编号、条数、金额及叠加条件。'})[e.code]||'未能确认，请检查网络后重试。','error');
  }
  async function acquire(code,memberCode){
    if(busy||lock)return;
    action=memberCode===undefined?'scanVoucher':'lockBtn';
    stop();busy=true;render();say('正在核验动态码…','busy');
    const current=session,started=performance.now();
    $('usePin').value='';
    try{
      const data=await request(base+'lock',{method:'POST',body:{code,memberCode}});
      if(current!==session)return;
      const v=data.lock;
      // The Worker returns two explicit nulls for coupons issued before terms snapshots.
      const terms=(v?.min_units===null && v.stackable===null) ||
        (Number.isSafeInteger(v?.min_units)&&v.min_units>=1&&v.min_units<=999&&[0,1].includes(v.stackable));
      if(!terms||!/^use_[a-f0-9]{24}$/.test(v.id)||typeof v.member_code!=='string'||!v.member_code.trim()||
        (memberCode!==undefined&&v.member_code!==memberCode.trim().toUpperCase())||
        typeof v.phone_tail!=='string'||!/^\d{4}$/.test(v.phone_tail)||
        !Number.isSafeInteger(v.min_spend_cents)||v.min_spend_cents<0||
        !Number.isSafeInteger(v.discount_cents)||v.discount_cents<=0||
        !Number.isSafeInteger(v.now)||!Number.isSafeInteger(v.expires_at)||
        !(v.expires_at>v.now && v.expires_at-v.now<=120))
        return say('锁券资料不完整或与会员不符，无法确认核销。请核对会员和原单记录。','error');
      lock=v;deadline=started+(v.expires_at-v.now)*1000;
      $('useDetails').textContent='会员 '+v.member_code+' · 手机尾号 '+v.phone_tail+'\n抵扣 '+money(v.discount_cents)+
        (v.min_units?' · 至少 '+v.min_units+' 条 · '+(v.stackable?'可':'不可')+'叠加普通折扣':' · 旧券，请核实原条款')+
        (v.min_spend_cents?' · 最低消费 '+money(v.min_spend_cents):'');
      $('useQty').min=v.min_units||1;
      $('useAmount').min=(Math.max(v.discount_cents,v.min_spend_cents)/100).toFixed(2);
      $('useStack').disabled=v.stackable===0;
      timer=setInterval(tick,1000);tick();
      if(performance.now()<deadline)say('已锁券，请勿让顾客换码。尚未抵扣。','locked');
      else say('锁券已到期，请重新锁券。','error');
    }catch(e){if(current===session)error(e);}
    finally{if(current===session){busy=false;render();}}
  }
  $('lockForm').onsubmit=e=>{e.preventDefault();void acquire($('usePin').value,$('useMember').value);};
  $('scanVoucher').onclick=async()=>{
    action='scanVoucher';
    if(!video.hidden){stop();say('已停止扫码。');return;}
    if(!window.BarcodeDetector||!navigator.mediaDevices?.getUserMedia)return say('当前浏览器不支持扫码，请用会员编号和六位码。','error');
    const id=++scan;
    video.hidden=false;$('scanVoucher').textContent='停止扫码';say('请对准顾客的 EVO 动态二维码。');
    try{
      const reader=new BarcodeDetector({formats:['qr_code']});
      const stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}},audio:false});
      if(id!==scan){stream.getTracks().forEach(track=>track.stop());return;}
      video.srcObject=stream;await video.play();
      while(id===scan){
        const found=await reader.detect(video);
        if(id!==scan)return;
        const match=found.find(item=>/^EVO1:[a-f0-9]{32}$/.test(item.rawValue));
        if(match)return acquire(match.rawValue);
        await new Promise(resolve=>setTimeout(resolve,220));
      }
    }catch{if(id===scan){stop();say('无法扫码，请允许摄像头权限或手动输入会员编号和六位码。','error');}}
  };
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});
  $('useFields').oninput=e=>{
    if(e.target!==$('useCheck'))$('useCheck').checked=false;
    const net=Math.round($('useAmount').valueAsNumber*100)-lock.discount_cents;
    $('useNet').textContent=net>=0?'抵扣后应收 '+money(net):'';
  };
  $('unlockBtn').onclick=async()=>{
    if(!lock||busy||pending)return;
    const current=session;
    action='unlockBtn';
    busy=true;render();say('正在解锁…','busy');
    try{
      const result=await request(base+lock.id+'/release',{method:'POST'});
      if(current!==session)return;
      if(result.ok!==true)throw Error();
      clear();say('已结束本次锁券。');
    }catch(e){if(current===session)error(e);}
    finally{if(current===session){busy=false;render();}}
  };
  $('useForm').onsubmit=async e=>{
    e.preventDefault();
    if(!lock||busy)return;
    action='useSubmit';
    const current=session;
    if(!pending){
      if(performance.now()>=deadline)return tick();
      const body={memberCode:lock.member_code,saleReference:$('useInvoice').value.trim().toUpperCase(),
        quantity:$('useQty').valueAsNumber,amountCents:Math.round($('useAmount').valueAsNumber*100),
        stacked:$('useStack').checked,confirmed:$('useCheck').checked};
      if(/^TMP-[0-9A-F]{8}-(?:[0-9A-F]{4}-){3}[0-9A-F]{12}$/.test(body.saleReference))
        return say('核销须填写正式 AutoCount 单据编号，不能使用发放抽奖机会的临时编号。','error');
      const question = '确认单据 '+body.saleReference+' 抵扣 '+money(lock.discount_cents)+'，应收 '+money(body.amountCents-lock.discount_cents)+'？';
      const original = lock;
      if (!(ask ? await ask(question) : confirm(question)) || current!==session || original!==lock || busy) return;
      if (performance.now()>=deadline) return tick();
      pending=body;
    }
    busy=true;render();say('正在确认核销，请勿重复开单。','busy');
    try{
      const {receipt:r}=await request(base+lock.id+'/confirm',{method:'POST',body:pending});
      if(current!==session)return;
      if(r?.id!==lock.id||r.sale_reference!==pending.saleReference||r.member_code!==pending.memberCode||
        r.discount_cents!==lock.discount_cents||r.amount_cents!==pending.amountCents||r.purchase_quantity!==pending.quantity||
        r.stacked!==Number(pending.stacked))throw Error();
      clear();say('核销成功 · '+r.sale_reference+' · 抵扣 '+money(r.discount_cents)+' · 应收 '+money(r.amount_cents-r.discount_cents)+'\n核销编号 '+r.id,'success');
      void history.load();
    }catch(e){
      if(current!==session)return;
      if([401,403].includes(e.status))return logout();
      if(['LOCK_UNAVAILABLE','INVOICE_CONFLICT','INVALID_REDEMPTION'].includes(e.code)){
        pending=null;
        if(e.code==='LOCK_UNAVAILABLE')clear();
        error(e);
      }else say('核销结果未确认。请保留单据 '+pending.saleReference+'，用原单重试或查询核销记录，切勿重复抵扣。','unknown');
    }finally{if(current===session){busy=false;render();}}
  };
  window.addEventListener('beforeunload',e=>{if(pending){e.preventDefault();e.returnValue='';}});
  return {load:history.load,pendingReference:()=>pending?.saleReference,
    reset(){++session;busy=false;clear();say('');history.clear();}};
}
