// Pool edits stay in memory and are scoped to the current owner session.
export function setupPoolEditor(api, onAuthorizationError, ask = message => confirm(message), stockInput) {
  const $ = id => document.getElementById(id);
  const panel = $('poolPanel'), form = $('poolForm'), items = $('poolItems');
  const choice = $('poolChoice'), status = $('poolStatus');
  const resetDrafts = setupPrizeDrafts($, api, onAuthorizationError, ask);
  const resetGuestGate = setupGuestGate($, api, onAuthorizationError, ask);
  const money = cents => (cents / 100).toFixed(2);
  const cents = input => Math.round(input.valueAsNumber * 100);
  let sequence = 0, current, dirty = false;
  let policy, generation = 0;
  let settings, settingsRequest = 0;
  async function loadSettings(body) {
    const id = ++settingsRequest;
    const box = $('voucherSettings'), info = $('voucherSettingsStatus');
    box.disabled = true; box.hidden = false;
    info.textContent = '正在读取出码设置…';
    try {
      const result = await api('/api/admin/voucher-settings', body ? {method:'PUT',body} : {});
      if (id !== settingsRequest) return;
      settings = result;
      $('voucherEnabled').checked = !!result.enabled;
      $('voucherTtl').value = result.ttl;
      info.textContent = (result.enabled ? '允许出码' : '已暂停出码') + ' · ' + result.ttl + ' 秒 · v' + result.revision;
      box.disabled = false;
    } catch (error) {
      if (id !== settingsRequest) return;
      if ([401,403].includes(error.status)) return onAuthorizationError();
      info.textContent = '无法确认设置或版本已变化，请点击“读取最新配置”。';
    }
  }
  $('saveVoucherSettings').onclick = async () => {
    const ttl = $('voucherTtl'), enabled = $('voucherEnabled').checked;
    if (!settings || !ttl.reportValidity()) return;
    if (ttl.valueAsNumber === settings.ttl && enabled === !!settings.enabled) return;
    if (await ask('保存出码设置？当前所有动态码将立即失效，优惠券不受影响。'))
      void loadSettings({revision:settings.revision,enabled,ttl:ttl.valueAsNumber});
  };
  function versions(id, history, format) {
    const select = $(id);
    select.replaceChildren();
    for (const row of history) {
      const date = new Date(row.created_at*1000).toLocaleString('zh-CN',{timeZone:'Asia/Kuala_Lumpur'});
      const source = row.restored_from ? '（恢复自 v'+row.restored_from+'）' : '';
      select.add(new Option('v'+row.revision+source+' · '+date+' · '+format(row), row.revision));
    }
    if (!history.length) select.add(new Option('暂无历史版本',''));
    select.disabled = !history.length;
  }
  const ruleText = row => (row.paused ? '已暂停' : '运行中') +
    (row.purchase_first ? ' · 购买优先' : ' · 欢迎优先') + (row.legacy_enabled ? ' · 历史开放' : ' · 历史关闭');
  async function control(body) {
    const request = ++generation, field = $('clubControl');
    field.disabled = true;
    try {
      const data = await api('/api/admin/club-control',body ? {method:'PUT',body} : {});
      if (request !== generation) return;
      policy = data.current;
      field.hidden = false;
      $('controlLabel').textContent = '全局规则 v'+policy.revision+' · '+ruleText(policy);
      $('legacy_enabled').checked = !!policy.legacy_enabled;
      $('purchase_first').checked = !!policy.purchase_first;
      $('pauseClub').textContent = policy.paused ? '恢复全局抽奖' : '暂停全部抽奖';
      versions('controlHistory', data.history, ruleText);
      $('restoreControl').disabled = !data.history.length;
      $('controlStatus').textContent = body ? '已更新全局规则。' : '';
    } catch (error) {
      if (request !== generation) return;
      if ([401,403].includes(error.status)) return onAuthorizationError();
      field.hidden = false;
      policy = null;
      $('controlStatus').textContent = '全局状态未确认，请读取最新配置。';
    } finally { if (generation === request) field.disabled = !policy; }
  }
  $('pauseClub').onclick = async () => {
    if (await ask($('pauseClub').textContent+'？仅切换暂停状态，未保存的全局选项将被丢弃。'))
      void control({revision:policy.revision,paused:!policy.paused,
        legacy_enabled:!!policy.legacy_enabled,purchase_first:!!policy.purchase_first});
  };
  $('saveControl').onclick = async () => {
    if (await ask('保存全局规则？保持当前暂停状态。'))
      void control({revision:policy.revision,paused:!!policy.paused,
        legacy_enabled:$('legacy_enabled').checked,purchase_first:$('purchase_first').checked});
  };
  $('restoreControl').onclick = async () => {
    const from = Number($('controlHistory').value);
    if (from && await ask('恢复全局规则 v'+from+'（包括暂停状态）？'))
      void control({revision:policy.revision,from});
  };
  $('restorePool').onclick = async () => {
    const from = Number($('poolHistory').value);
    if (from && await ask('恢复奖池 v'+from+' 的活动日期、开关、奖项与预算？未保存编辑将丢弃，库存不回滚。'))
      void load({revision:current.revision,from},'/restore');
  };
  function supportsLabels(data) {
    return Array.isArray(data?.prizes) && data.prizes.length > 0 &&
      data.prizes.every(prize => typeof prize?.label === 'string');
  }
  function addRow(p) {
    const row = document.createElement('div');
    row.className = 'pool-row';
    let name;
    // Older Workers ignore additional fields. Only offer editing when the
    // server has returned label support on every row of this pool.
    if (supportsLabels(current)) {
      name = document.createElement('input');
      Object.assign(name, { type:'text', name:'label', className:'input', maxLength:48,
        value:p.label ?? '', placeholder:'留空显示券面额', autocomplete:'off' });
      const wrapper = document.createElement('label');
      wrapper.className = 'coupon-name';
      wrapper.append('券名称（可选）', name);
      row.append(wrapper);
    }
    function input(label, value, min, max, step = 1) {
      const el = document.createElement('input');
      el.type = 'number'; el.className = 'input';
      Object.assign(el, { min, max, step, value: value ?? '', required: value !== null });
      const wrapper = document.createElement('label');
      wrapper.append(label, el); row.append(wrapper);
      return el;
    }
    const amount = input('面值 RM', money(p.cents), .01, 1000000, .01);
    const weight = input('概率 %', p.weight, .01, 100, .01);
    const delay = input('延迟天数', p.delay, 0, 365);
    const days = input('有效天数', p.days, 1, 365);
    const stock = input('库存上限', p.stock, 0, 1000000);
    stock.required = false; stock.placeholder = '不限';
    if (p.stockKey) {
      stock.readOnly = true;
      const adjust = document.createElement('button');
      adjust.type = 'button'; adjust.className = 'btn btn-ghost'; adjust.textContent = '调整库存';
      adjust.onclick = async () => {
        if (dirty) {
          const note = '请先发布奖池编辑或重新读取配置。';
          if (stockInput) { status.textContent = note; status.scrollIntoView({block:'center'}); }
          else alert(note);
          return;
        }
        const before = current;
        const title = 'RM '+money(p.cents)+' 的累计库存上限（含已发和预留），留空不限';
        const validate = value => value !== '' && (!/^\d+$/.test(value) || Number(value) > 1000000 || Number(value) < p.used+p.held)
          ? '请输入不低于已发及预留数量的整数，最多 1000000。' : '';
        const value = stockInput ? await stockInput(title, p.stock ?? '', validate) : prompt(title, p.stock ?? '');
        if (value === null || !before || current !== before) return;
        const error = validate(value);
        if (error) { if (!stockInput) alert(error); return; }
        const limit = value === '' ? null : Number(value);
        if (limit !== p.stock && await ask('将累计库存上限设为 '+(limit ?? '不限')+'？') && current === before)
          void load({revision:before.revision,stockKey:p.stockKey,stock:limit},'/stock');
      };
      row.append(adjust);
    }
    const units = input('最低购买（条）', p.minUnits ?? 1, 1, 999);
    const stackLabel = document.createElement('label'), stack = document.createElement('input');
    stack.type = 'checkbox'; stack.checked = !!p.stackable;
    stackLabel.append(stack,' 可叠加普通折扣'); row.append(stackLabel);
    const label = document.createElement('label'), active = document.createElement('input');
    active.type = 'checkbox'; active.checked = p.active; label.append(active, ' 启用');
    const del = document.createElement('button');
    del.className = 'btn btn-ghost'; del.type = 'button'; del.textContent = '移除';
    del.onclick = () => { row.remove(); changed(); };
    const note = document.createElement('small');
    note.textContent = p.used == null ? '新增' : '累计已发 ' + p.used + ' · 预留 ' + p.held + ' · 剩余 ' + (p.stock === null ? '不限' : p.stock-p.used-p.held);
    row.append(label, del, note); items.append(row);
    row.values = () => ({ ...(name ? { label:name.value.trim() } : {}),
      minUnits:units.valueAsNumber, stackable:stack.checked, stockKey:p.stockKey, delay:delay.valueAsNumber, cents:cents(amount), weight:weight.valueAsNumber, days:days.valueAsNumber,
      stock:stock.value === '' ? null : stock.valueAsNumber, active:active.checked });
  }
  function values() { return [...items.children].map(row => row.values()); }
  function estimate() {
    const rows = values(), enabled = rows.filter(p => p.active);
    const total = enabled.reduce((n,p) => n+Math.round(p.weight*100),0);
    const avg = enabled.reduce((n,p) => n+p.cents*p.weight,0)/10000;
    $('poolEstimate').textContent = total === 10000 && Number.isFinite(avg)
      ? '权重 100% · 库存充足时每抽平均面值 RM ' + avg.toFixed(3)
      : '当前权重 ' + (total/100 || 0) + '%，须合计 100%。';
    $('poolAdd').disabled = rows.length >= 8;
  }
  function changed() { dirty = true; estimate(); }
  function display(data, saved) {
    current = data; dirty = false;
    $('poolStart').value = data.start ?? '';
    $('poolEnd').value = data.end ?? '';
    $('poolMax').value = money(data.maxCents);
    versions('poolHistory',data.history,row => (row.enabled ? '开放' : '关闭') +
      ' · 日/月 RM '+money(row.daily_cents)+' / '+money(row.monthly_cents)+(row.stock_edit ? ' · 库存调整' : ''));
    $('restorePool').disabled = !data.history.length;
    $('poolDaily').value = money(data.daily);
    $('poolMonthly').value = money(data.monthly);
    $('poolEnabled').checked = data.enabled;
    $('poolRules').textContent = data.pool === 'WELCOME'
      ? '欢迎奖池 · 每位新会员一次，含游客体验领奖' : '购买奖池 · 每抽消耗一次购买机会';
    items.replaceChildren(); data.prizes.forEach(addRow);
    status.textContent = (saved ? '已发布 · ' : '') + '版本 ' + data.revision +
      ' · 今日已占用 RM ' + money(data.today) + ' · 本月已占用 RM ' + money(data.month);
    form.hidden = false; estimate();
  }
  function lock(value) {
    choice.disabled = $('poolEditor').disabled = $('reloadPool').disabled = value;
  }
  async function load(body, action = '') {
    const seq = ++sequence;
    lock(true); status.textContent = body ? '正在发布…' : '正在读取…';
    if (!body) form.hidden = true;
    // Once the pool has a name-aware contract, never downgrade a write on failure.
    const named = !!body && supportsLabels(current);
    const endpoint = named ? '/api/admin/pools-v2/' : '/api/admin/pools/';
    try {
      const data = await api(endpoint + choice.value + action, body ? { method:action ? 'POST' : 'PUT', body } : {});
      if (seq !== sequence) return;
      const expected = action === '/stock' ? current.prizes : body?.prizes;
      if (named && (!supportsLabels(data) || data.revision !== body.revision+1 || data.pool !== current.pool ||
        (expected && (expected.length !== data.prizes.length || expected.some((prize,i) => data.prizes[i].label !== prize.label))))) {
        status.textContent = '无法确认券名称。奖池其他配置可能已发布，请记录输入并读取最新配置。';
        return;
      }
      display(data, Boolean(body));
    } catch (error) {
      if (seq !== sequence) return;
      if ([401,403].includes(error.status)) return onAuthorizationError();
      status.textContent = named && error.status === 404 ? '当前服务不支持券名称。未尝试旧版写入，请保留编辑内容并确认服务版本。' :
        error.code === 'POOL_CHANGED' ? '配置或库存已改变，请读取最新配置后再编辑。' :
        error.code === 'INVALID_POOL' ? '请核对名称、面额、权重、有效天数、库存和预算。' :
        '连接失败，请读取最新配置确认结果。';
    } finally { if (seq === sequence) lock(false); }
  }
  async function reload() {
    if (dirty && !await ask('放弃未发布的改动？')) { if (current) choice.value = current.pool; return; }
    current = null; dirty = false; void load(); if (!policy) void control(); if (!settings) void loadSettings();
  }
  panel.ontoggle = () => { if (panel.open && !current && !choice.disabled) reload(); };
  choice.onchange = reload;
  $('reloadPool').onclick = () => { reload(); if (policy) void control(); if (settings) void loadSettings(); };
  form.oninput = changed;
  $('poolAdd').onclick = () => {
    addRow({ delay:Number(current.pool === 'PURCHASE'), cents:100, weight:1, days:current.pool === 'WELCOME' ? 14 : 30, active:true, stock:null });
    changed();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!current || choice.disabled) return;
    const prizes = values(), daily = cents($('poolDaily')), monthly = cents($('poolMonthly'));
    if (prizes.some(({label}) => label && (label.length > 48 ||
      /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>]/u.test(label) ||
      /(?:RM\s*\d|MYR\s*\d|\d\s*%|^\d+(?:[.,]\d+)?$)/i.test(label.normalize('NFKC'))))) {
      status.textContent = '券名称最多 48 个字符，请去掉金额、折扣比例和特殊符号。';
      status.scrollIntoView({block:'center'}); return;
    }
    const maxCents = cents($('poolMax')), start = $('poolStart').value || null, end = $('poolEnd').value || null;
    if ((start && end && start > end) || prizes.some(p => p.cents > maxCents)) {
      status.textContent = '请检查起止日期与单奖上限。'; return;
    }
    if (new Set(prizes.map(p => p.cents)).size !== prizes.length ||
        prizes.filter(p => p.active).reduce((n,p) => n+Math.round(p.weight*100),0) !== 10000 ||
        monthly < daily || prizes.some(p => p.active && p.cents > daily)) {
      status.textContent = '面额不可重复，启用权重合计须为 100%，月预算 ≥ 日预算 ≥ 启用面额。';
      status.scrollIntoView({block:'center'}); return;
    }
    if (!dirty) { status.textContent = '配置未修改。'; return; }
    if (await ask('发布' + choice.selectedOptions[0].text + '？已有奖项库存和预算用量均不重置。')) {
      void load({ revision:current.revision, enabled:$('poolEnabled').checked, daily, monthly, prizes, maxCents, start, end });
    }
  };
  return () => {
    resetDrafts();
    resetGuestGate();
    ++settingsRequest; settings = null; $('voucherSettings').hidden = true;
    $('voucherSettingsStatus').textContent = ''; $('voucherTtl').value = ''; $('voucherEnabled').checked = false;
    ++generation; policy = null; $('clubControl').hidden = true;
    $('controlHistory').replaceChildren(); $('poolHistory').replaceChildren();
    ++sequence; lock(false); current = null; dirty = false;
    panel.open = false; form.hidden = true; items.replaceChildren(); form.reset(); status.textContent = '';
  };
}

// Maintenance changes are separate from global settings and their history.
function setupGuestGate($, api, onAuthorizationError, ask) {
  const field = $('guestGate');
  if (!field) return () => {};
  const read = $('readGuestGate'), toggle = $('toggleGuestGate'), info = $('guestGateStatus');
  let generation = 0, current = null;
  field.hidden = false;
  function reset() {
    generation++;
    current = null;
    read.disabled = false;
    toggle.disabled = true;
    toggle.textContent = '切换试玩开关';
    info.textContent = '请先查询试玩开关。';
  }
  async function request(body) {
    if (read.disabled) return;
    const id = ++generation;
    current = null;
    read.disabled = toggle.disabled = true;
    toggle.textContent = '切换试玩开关';
    info.textContent = body ? '正在切换…' : '正在查询…';
    try {
      const result = await api('/api/admin/guest-gate',body ? {method:'PUT',body} : {});
      if (id !== generation) return;
      if (!Number.isSafeInteger(result?.revision) || result.revision < 1 || typeof result.paused !== 'boolean' ||
          (body && (result.revision !== body.revision+1 || result.paused !== body.paused)))
        throw new Error('Unexpected guest gate response');
      current = result;
      info.textContent = '新游客试玩开关' + (result.paused ? '已暂停' : '已开启') + ' · v' + result.revision;
      toggle.textContent = result.paused ? '恢复新游客试玩' : '暂停新游客试玩';
      toggle.disabled = false;
    } catch (error) {
      if (id !== generation) return;
      if ([401,403].includes(error.status)) return onAuthorizationError();
      info.textContent = error.code === 'GUEST_LEGACY_PENDING'
        ? '未恢复试玩。仍有旧版待领取记录，请先完成原奖领取或核对正常到期回收，再重新查询。'
        : '试玩开关状态未确认，请重新查询并核对服务版本。';
    } finally {
      if (id === generation) read.disabled = false;
    }
  }
  read.onclick = () => request();
  toggle.onclick = async () => {
    if (!current || toggle.disabled) return;
    const prompt = current.paused ? '已确认版本兼容，恢复新游客试玩？' : '仅暂停新游客试玩？已有奖品仍可按原条件领取。';
    const confirmed = ask(prompt);
    if ((typeof confirmed === 'boolean' ? confirmed : await confirmed) && current && !toggle.disabled)
      return request({revision:current.revision, paused:!current.paused});
  };
  reset();
  return reset;
}

// Separate, non-drawable proposals. Use text controls for optional numbers so a
// malformed number can never be silently converted to an empty (undecided) value.
function setupPrizeDrafts($, api, onAuthorizationError, ask) {
  const panel = $('draftPanel');
  if (!panel) return () => {}; // Unversioned development page with older markup.
  const form = $('draftForm'), editor = $('draftEditor'), items = $('draftItems');
  const status = $('draftStatus'), reload = $('reloadDrafts');
  const types = { PRODUCT:'商品', PERCENT:'百分比优惠', OTHER:'其他奖品' };
  const buttons = { PRODUCT:$('addProduct'), PERCENT:$('addPercent'), OTHER:$('addOther') };
  const numeric = {
    valueCents:['参考价值 RM',0,100000000,100],
    percentBps:['拟定折扣 %',1,10000,100],
    quantity:['拟定数量',1,1000000,1],
    weightBps:['拟定权重 %',0,10000,100],
    validDays:['拟定有效天数',1,365,1],
  };
  let sequence=0, revision=null, dirty=false;
  panel.hidden=false;

  function validDraft(row) {
    const text=(v,max)=>typeof v==='string' && v.length>0 && v.length<=max && v.trim()===v &&
      !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(v);
    return row && Object.keys(row).length===9 && typeof row.kind==='string' &&
      Object.prototype.hasOwnProperty.call(types,row.kind) && text(row.name,80) &&
      (row.sku===null || (row.kind==='PRODUCT' && text(row.sku,64))) &&
      (row.delivery===null || text(row.delivery,120)) &&
      (row.kind==='PERCENT' || row.percentBps===null) &&
      Object.entries(numeric).every(([key,[,min,max]]) => row[key]===null ||
        (Number.isSafeInteger(row[key]) && row[key]>=min && row[key]<=max));
  }
  function update(changed) {
    dirty=changed;
    $('saveDrafts').disabled=!dirty;
    for (const button of Object.values(buttons)) button.disabled=items.children.length>=50;
    if (dirty) status.textContent='有未保存的修改 · 仅保留在本页';
  }
  function add(draft) {
    const row=document.createElement('fieldset'), legend=document.createElement('legend');
    row.className='draft-row';
    legend.textContent=types[draft.kind];
    row.append(legend);
    const inputs={};
    function field(key, title, maxLength) {
      const wrapper=document.createElement('label'), input=document.createElement('input');
      Object.assign(input,{name:key, type:'text', className:'input', required:key==='name'});
      const value=draft[key];
      if (maxLength) {
        wrapper.className='draft-wide';
        input.maxLength=maxLength;
        input.value=value ?? '';
      } else {
        const scale=numeric[key][3];
        input.inputMode=scale===1?'numeric':'decimal';
        input.value=value==null?'':scale===1?String(value):(value/scale).toFixed(2);
      }
      inputs[key]=input;
      wrapper.append(title,input); row.append(wrapper);
    }
    field('name','奖品名称（必填）',80);
    if (draft.kind==='PRODUCT') field('sku','商品 SKU',64);
    for (const [key,[title]] of Object.entries(numeric)) {
      if (key!=='percentBps' || draft.kind==='PERCENT') field(key,title);
    }
    field('delivery','拟定领取方式',120);
    const remove=document.createElement('button');
    remove.type='button'; remove.className='btn btn-ghost'; remove.textContent='移除草稿';
    remove.onclick=async()=>{
      if (await ask('从本次编辑中移除这份草稿？保存全部草稿后生效。')) {
        row.remove(); update(true);
      }
    };
    row.append(remove);
    row.values=()=>{
      const data={kind:draft.kind,name:inputs.name.value.trim(),sku:inputs.sku?.value.trim() || null,
        delivery:inputs.delivery.value.trim() || null};
      for (const [key,[,,,scale]] of Object.entries(numeric)) {
        const value=inputs[key]?.value.trim();
        const pattern=scale===1?/^\d+$/:/^\d+(?:\.\d{1,2})?$/;
        data[key]=!value?null:pattern.test(value)?Math.round(Number(value)*scale):NaN;
      }
      return data;
    };
    items.append(row);
  }
  async function request(body) {
    if (reload.disabled) return;
    const seq=++sequence;
    editor.disabled=reload.disabled=true;
    status.textContent=body?'正在保存草稿…':'正在读取草稿…';
    try {
      const result=await api('/api/admin/prize-drafts',body?{method:'PUT',body}:{});
      if (sequence!==seq) return;
      if (!result || Object.keys(result).length!==2 || !Number.isSafeInteger(result.revision) || result.revision<0 ||
          !Array.isArray(result.drafts) || result.drafts.length>50 || !result.drafts.every(validDraft) ||
          (body && (result.revision!==body.revision+1 || result.drafts.length!==body.drafts.length ||
            body.drafts.some((row,i)=>Object.keys(row).some(key=>result.drafts[i][key]!==row[key]))))) {
        throw Error('Unexpected draft response');
      }
      revision=result.revision;
      items.replaceChildren(); result.drafts.forEach(add);
      update(false);
      form.hidden=false;
      status.textContent=(body?'已保存草稿 · ':'')+'v'+revision+' · '+result.drafts.length+' 份 · 未发布';
    } catch (error) {
      if (sequence!==seq) return;
      if ([401,403].includes(error.status)) return onAuthorizationError();
      status.textContent=error.code==='INVALID_PRIZE_DRAFT'?'请核对草稿字段。':
        error.code==='PRIZE_DRAFT_CHANGED'?'其他窗口已更新草稿。请先复制修改内容，再读取最新草稿。':
        body?'保存结果未确认。请先复制修改内容，再读取最新草稿。':'读取失败，请稍后再试。';
    } finally {
      if (seq===sequence) editor.disabled=reload.disabled=false;
    }
  }

  panel.ontoggle=()=>{ if (panel.open && revision===null) void request(); };
  reload.onclick=async()=>{ if (!dirty || await ask('放弃未保存的修改并读取最新草稿？')) void request(); };
  for (const [kind,button] of Object.entries(buttons)) {
    button.onclick=()=>{
      if (revision===null || editor.disabled || items.children.length>=50) return;
      add({kind}); update(true);
    };
  }
  form.oninput=()=>update(true);
  form.onsubmit=async event=>{
    event.preventDefault();
    if (!dirty || revision===null || editor.disabled) return;
    const drafts=[...items.children].map(row=>row.values());
    if (!drafts.every(validDraft)) {
      status.textContent='请填写名称，核对金额和百分比（最多两位小数，百分比不超过 100），数量 1–1000000，有效天数 1–365。';
      return;
    }
    const confirmed = ask('保存全部 '+drafts.length+' 份草稿？这不会发布奖池。');
    if (typeof confirmed === 'boolean' ? confirmed : await confirmed) void request({revision,drafts});
  };
  return ()=>{
    ++sequence; revision=null; dirty=false;
    panel.open=false; form.hidden=true; editor.disabled=reload.disabled=false;
    items.replaceChildren(); status.textContent='';
  };
}
