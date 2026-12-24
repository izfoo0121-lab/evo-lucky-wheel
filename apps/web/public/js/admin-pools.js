// Pool edits stay in memory and are scoped to the current owner session.
export function setupPoolEditor(api, onAuthorizationError) {
  const $ = id => document.getElementById(id);
  const panel = $('poolPanel'), form = $('poolForm'), items = $('poolItems');
  const choice = $('poolChoice'), status = $('poolStatus');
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
  $('saveVoucherSettings').onclick = () => {
    const ttl = $('voucherTtl'), enabled = $('voucherEnabled').checked;
    if (!settings || !ttl.reportValidity()) return;
    if (ttl.valueAsNumber === settings.ttl && enabled === !!settings.enabled) return;
    if (confirm('保存出码设置？当前所有动态码将立即失效，优惠券不受影响。'))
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
  $('pauseClub').onclick = () => {
    if (confirm($('pauseClub').textContent+'？仅切换暂停状态，未保存的全局选项将被丢弃。'))
      void control({revision:policy.revision,paused:!policy.paused,
        legacy_enabled:!!policy.legacy_enabled,purchase_first:!!policy.purchase_first});
  };
  $('saveControl').onclick = () => {
    if (confirm('保存全局规则？保持当前暂停状态。'))
      void control({revision:policy.revision,paused:!!policy.paused,
        legacy_enabled:$('legacy_enabled').checked,purchase_first:$('purchase_first').checked});
  };
  $('restoreControl').onclick = () => {
    const from = Number($('controlHistory').value);
    if (from && confirm('恢复全局规则 v'+from+'（包括暂停状态）？'))
      void control({revision:policy.revision,from});
  };
  $('restorePool').onclick = () => {
    const from = Number($('poolHistory').value);
    if (from && confirm('恢复奖池 v'+from+' 的活动日期、开关、奖项与预算？未保存编辑将丢弃，库存不回滚。'))
      void load({revision:current.revision,from},'/restore');
  };
  function addRow(p) {
    const row = document.createElement('div');
    row.className = 'pool-row';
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
      adjust.onclick = () => {
        if (dirty) { alert('请先发布奖池编辑或重新读取配置。'); return; }
        const value = prompt('RM '+money(p.cents)+' 的累计库存上限（含已发和预留），留空不限',p.stock ?? '');
        if (value === null) return;
        const limit = value === '' ? null : Number(value);
        if (limit !== null && (!/^\d+$/.test(value) || limit > 1000000 || limit < p.used+p.held)) {
          alert('请输入不低于已发及预留数量的整数，最多 1000000。'); return;
        }
        if (limit !== p.stock && confirm('将累计库存上限设为 '+(limit ?? '不限')+'？'))
          void load({revision:current.revision,stockKey:p.stockKey,stock:limit},'/stock');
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
    row.values = () => ({ minUnits:units.valueAsNumber, stackable:stack.checked, stockKey:p.stockKey, delay:delay.valueAsNumber, cents:cents(amount), weight:weight.valueAsNumber, days:days.valueAsNumber,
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
    try {
      const data = await api('/api/admin/pools/' + choice.value + action, body ? { method:action ? 'POST' : 'PUT', body } : {});
      if (seq === sequence) display(data, Boolean(body));
    } catch (error) {
      if (seq !== sequence) return;
      if ([401,403].includes(error.status)) return onAuthorizationError();
      status.textContent = error.code === 'POOL_CHANGED' ? '配置或库存已改变，请读取最新配置后再编辑。' :
        error.code === 'INVALID_POOL' ? '请核对面额、权重、有效天数、库存和预算。' :
        '连接失败，请读取最新配置确认结果。';
    } finally { if (seq === sequence) lock(false); }
  }
  function reload() {
    if (dirty && !confirm('放弃未发布的改动？')) { choice.value = current.pool; return; }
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
  form.onsubmit = event => {
    event.preventDefault();
    if (!current || choice.disabled) return;
    const prizes = values(), daily = cents($('poolDaily')), monthly = cents($('poolMonthly'));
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
    if (confirm('发布' + choice.selectedOptions[0].text + '？已有奖项库存和预算用量均不重置。')) {
      void load({ revision:current.revision, enabled:$('poolEnabled').checked, daily, monthly, prizes, maxCents, start, end });
    }
  };
  return () => {
    ++settingsRequest; settings = null; $('voucherSettings').hidden = true;
    $('voucherSettingsStatus').textContent = ''; $('voucherTtl').value = ''; $('voucherEnabled').checked = false;
    ++generation; policy = null; $('clubControl').hidden = true;
    $('controlHistory').replaceChildren(); $('poolHistory').replaceChildren();
    ++sequence; lock(false); current = null; dirty = false;
    panel.open = false; form.hidden = true; items.replaceChildren(); form.reset(); status.textContent = '';
  };
}
