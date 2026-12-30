import { receiptHistory, formatClubTime } from './redemptions.js?v=2';
import { setupPoolEditor } from './admin-pools.js';
import { apiRequest, formatDateTime } from './api.js';
import { createStaffPage } from './staff.js';
const $ = (id) => document.getElementById(id);
const page = createStaffPage();
let adminKey = '';
let adminToken = '';
let session = 0;
let selected = null;
let offset = 0;
let detailRequest = 0;
let loginButton = null;
let accessSelected = null, accessSequence = 0, accessSaving = false, grantsSequence = 0, grantOffset = 0;
let reversal = null;
const limit = 25;
function adminErrorText(error) {
  const messages = {
    NO_TEST_OTP: '没有可用的测试码，请先在顾客页重新申请。',
    STAGING_PHONE_DENIED: '该号码未列入测试名单。',
    INVALID_PHONE: '请输入带国家区号的有效手机号。',
    OTP_CONFIG_MISSING: '测试验证配置不完整。',
    ADMIN_FORBIDDEN: '管理密钥不正确或已失效，请重新输入。',
    INVALID_GRANT_REVERSAL: '请填写冲正原因（1–200 个字符）和操作人（1–80 个字符），不得包含控制字符。',
    GRANT_TICKET_SPENT: '购买机会已使用，未做任何扣减，需人工处理。',
    GRANT_ALREADY_REVERSED: '这笔发放已冲正，请刷新发券记录。',
    GRANT_NOT_FOUND: '找不到这笔发放，请刷新发券记录。',
    INVALID_ACTIVE_STATUS: '启用状态无效，请刷新后重试。',
    INVALID_BODY: '提交内容无效，请检查后重试。',
    INVALID_PAGINATION: '分页参数无效，请刷新后重试。',
    INVALID_PASSWORD: '密码长度须为 12 至 128 个字符。',
    INVALID_QUOTA: '发放额度须为 0 至 1,000,000 的整数。',
    INVALID_TELEGRAM_ID: '请输入正确的 Telegram 数字 ID。',
    TELEGRAM_ID_IN_USE: '此 Telegram ID 已被使用，请核对后重试。',
    INVALID_SALESMAN_NAME: '销售员姓名须为 1 至 80 个字符。',
    INVALID_SALES_CODE: '销售员代码须为 3 至 32 位，只能使用英文字母、数字、下划线或连字符。',
    INVALID_WEBAPP_URL: '活动页地址配置有误，请联系管理员。',
    SALESMAN_NOT_FOUND: '找不到该销售员，请刷新列表。',
    SALES_CODE_EXISTS: '销售员代码已存在，请更换代码。',
    RATE_LIMITED: '操作过于频繁，请稍后重试。',
  };
  if (Object.hasOwn(messages, error.code)) return messages[error.code];
  if (error.name === 'TypeError') return '网络连接失败，请检查网络后重试。';
  return '请求失败，请稍后重试。';
}
function status(message, error = false) { $('status').textContent = message; $('status').classList.toggle('error', error); }
function adminApi(path, options = {}) {
  const auth = adminToken ? {token: adminToken} : {headers: {'X-Admin-Key': adminKey}};
  return apiRequest(path, {...options, ...auth});
}
function request(path = '', options = {}) { return adminApi(`/api/admin/salesmen${path}`, options); }
function cell(row, value) { const el = document.createElement('td'); el.textContent = String(value ?? ''); row.append(el); return el; }
function button(text, handler) { const el = document.createElement('button'); el.type = 'button'; el.className = 'btn btn-ghost'; el.textContent = text; el.addEventListener('click', () => action(el, handler)); return el; }
async function action(control, handler, release = () => { control.disabled = false; }) {
  const generation = session;
  control.disabled = true;
  try { await handler(); } catch (error) {
    if (generation !== session) return;
    if (error.status === 401 || (error.status === 403 && error.code !== 'STAGING_PHONE_DENIED')) logout();
    status(adminErrorText(error), true);
  } finally { release(); }
}
let testOtpTimer;
let lookupVersion = 0;
function clearTestOtp() {
  lookupVersion++;
  clearTimeout(testOtpTimer);
  $('testOtpResult').textContent = '';
}
$('testPhone').addEventListener('input', clearTestOtp);
$('testOtpForm').addEventListener('submit', event => {
  event.preventDefault();
  clearTestOtp();
  const current = lookupVersion;
  const generation = session;
  action(event.submitter, async () => {
    const result = await adminApi('/api/admin/staging-otp', {
      method: 'POST', body: { phone: $('testPhone').value.trim() },
    });
    if (generation !== session || current !== lookupVersion) return;
    status('');
    $('testOtpResult').textContent = `申请编号 ${result.reference} · 验证码 ${result.code}（最多显示 30 秒）`;
    testOtpTimer = setTimeout(clearTestOtp, Math.min(30000, Math.max(0, result.expiresAt * 1000 - Date.now())));
  });
});
const resetPoolEditor = setupPoolEditor(adminApi, logout, page.ask, page.stockInput);
const uses=receiptHistory(adminApi,true,logout,page.ask);
function endLogin() {
  if (loginButton) loginButton.disabled = false;
  loginButton = null;
}
function logout() {
  page.end();
  endLogin();
  $('refreshBtn').disabled = false;
  uses.clear();
  resetPoolEditor();
  clearTestOtp();
  $('testOtpForm').reset();
  $('testOtpPanel').hidden = true;
  adminKey = ''; adminToken = ''; session++; detailRequest++; selected = null;
  closeReversal();
  $('reversalOperator').value = '';
  $('reversalResult').textContent = '';
  $('adminKey').value = ''; $('dashboard').hidden = true; $('loginPanel').hidden = false;
  $('salesRows').replaceChildren(); $('detailRows').replaceChildren(); $('detailsPanel').hidden = true;
  $('createForm').reset(); accessSelected = null; accessSequence++; grantsSequence++; accessSaving = false; $('accessPanel').hidden = true; $('accessForm').reset(); $('allGrantRows').replaceChildren(); $('grantsSummary').textContent = ''; $('grantPageLabel').textContent = ''; status('已退出。');
}
function telegramBinding(row, salesman) {
  const original = salesman.telegramUserId || '';
  const td = cell(row, original || '未绑定');
  td.className = 'tg-binding';
  const input = document.createElement('input');
  input.className = 'input';
  input.inputMode = 'numeric';
  input.autocomplete = 'off';
  input.ariaLabel = salesman.name + ' 的 Telegram ID';
  input.placeholder = original ? '输入新 ID' : '输入数字 ID';
  const note = document.createElement('small');
  note.role = 'status';
  const actions = document.createElement('div');
  actions.className = 'actions';
  const generation = session;
  async function update(value) {
    if (value !== null && (!/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value)))) {
      note.textContent = '请输入有效的 Telegram 数字 ID。';
      return;
    }
    if (value === original) { note.textContent = '此 ID 已绑定。'; return; }
    const label = value === null ? '解绑 ' + original : original ? '从 ' + original + ' 改绑为 ' + value : '绑定 ' + value;
    if (!await page.ask(`确认将 ${salesman.name}（${salesman.code}）的 Telegram ID ${label}？\n此操作会影响工作台登录和 PDF 收单。`)) return;
    if (generation !== session || !row.isConnected) return;
    for (const btn of actions.children) btn.disabled = true;
    try {
      await request('/' + encodeURIComponent(salesman.id) + '/telegram', {method:'PUT',body:{telegramUserId:value}});
      if (generation === session) await loadSales();
    } catch (error) {
      note.textContent = adminErrorText(error);
      throw error;
    } finally {
      for (const btn of actions.children) btn.disabled = false;
    }
  }
  actions.append(button(original ? '改绑' : '绑定', () => update(input.value.trim())));
  if (original) actions.append(button('解绑', () => update(null)));
  td.append(input, actions, note);
}
function renderSales(data) {
  const filter = $('grantFilter').value; $('grantFilter').replaceChildren();
  for (const item of [{ id: '', name: '全部业务员' }, ...data.salesmen]) { const option = document.createElement('option'); option.value = item.id; option.textContent = item.name; $('grantFilter').append(option); }
  $('grantFilter').value = filter;
  const seller=$('usesSeller').value;
  $('usesSeller').replaceChildren(...Array.from($('grantFilter').options,o=>o.cloneNode(true)));
  $('usesSeller').value=seller;
  $('totalVerified').textContent = String(data.totalVerified);
  $('salesCount').textContent = String(data.salesmen.length);
  $('salesRows').replaceChildren(); $('emptySales').hidden = data.salesmen.length !== 0;
  for (const salesman of data.salesmen) {
    const row = document.createElement('tr');
    const name = cell(row, salesman.name); const code = document.createElement('small'); code.className = 'muted'; code.textContent = salesman.code; name.append(code);
    const state = cell(row, salesman.isActive ? '启用' : '已停用');
    if (salesman.passwordConfigured === false) {
      const warning = document.createElement('small');
      warning.className = 'access-warning';
      warning.textContent = '未设备用密码，暂不能发放';
      state.append(warning);
    }
    cell(row, salesman.verifiedCount);
    telegramBinding(row, salesman);
    const controls = cell(row, ''); const actions = document.createElement('div'); actions.className = 'actions'; controls.append(actions);
    actions.append(button('复制邀请链接', async () => {
      // Use the configured public URL returned by the server; never inject it into markup.
      if (!navigator.clipboard?.writeText) { status(`请复制此邀请链接：${salesman.inviteUrl}`); return; }
      try { await navigator.clipboard.writeText(salesman.inviteUrl); status(`已复制 ${salesman.name} 的邀请链接。`); }
      catch { status(`剪贴板不可用，请复制：${salesman.inviteUrl}`); }
    }), button(salesman.isActive ? '停用' : '启用', async () => {
      const generation = session;
      await request(`/${encodeURIComponent(salesman.id)}`, { method: 'PUT', body: { isActive: !salesman.isActive } });
      if (generation !== session) return;
      await loadSales();
    }), button('查看明细', () => loadDetails(salesman, 0)), button('登录与发券额度', () => loadAccess(salesman)));
    $('salesRows').append(row);
  }
}
let listRequest = 0;
async function loadSales() {
  const generation = session; const sequence = ++listRequest;
  status('正在加载销售员数据…');
  const data = await request();
  if (generation !== session || sequence !== listRequest) return;
  renderSales(data); status('数据已更新。');
}
async function loadDetails(salesman, nextOffset) {
  const generation = session; const sequence = ++detailRequest;
  selected = salesman; offset = nextOffset;
  $('detailsPanel').hidden = false;
  $('detailsPanel').scrollIntoView({block:'start'}); $('detailsTitle').textContent = `${salesman.name} · 注册明细`;
  $('detailRows').replaceChildren(); $('emptyDetails').hidden = true;
  $('detailsSummary').textContent = '正在加载…'; $('previousBtn').disabled = true; $('nextBtn').disabled = true;
  const data = await request(`/${encodeURIComponent(salesman.id)}/acquisitions?limit=${limit}&offset=${nextOffset}`);
  if (generation !== session || sequence !== detailRequest) return;
  $('detailsSummary').textContent = `共 ${data.total} 位有效新用户；每位新用户仅计一次。`;
  for (const acquisition of data.acquisitions) { const row = document.createElement('tr'); const identity = cell(row, acquisition.userId); identity.className = 'user-id'; cell(row, acquisition.maskedPhone); cell(row, formatDateTime(acquisition.verifiedAt)); $('detailRows').append(row); }
  $('emptyDetails').hidden = data.acquisitions.length !== 0;
  $('previousBtn').disabled = offset === 0; $('nextBtn').disabled = offset + limit >= data.total;
  $('pageLabel').textContent = `第 ${Math.floor(offset / limit) + 1} / ${Math.max(1, Math.ceil(data.total / limit))} 页`;
}
async function openDashboard(generation) {
  await loadSales();
  if (generation !== session) return;
  $('loginPanel').hidden = true; $('dashboard').hidden = false;
  const config = await apiRequest('/api/auth/config').catch(() => null);
  if (generation !== session) return;
  $('testOtpPanel').hidden = !(config?.appEnv === 'staging' && config.smsProvider === 'staging_owner');
  void uses.load();
  await loadGrants(0);
}
$('loginForm').addEventListener('submit', (event) => {
  event.preventDefault();
  if (page.telegram || loginButton) return;
  const key = $('adminKey').value.trim();
  if (adminKey) logout();
  const generation = ++session;
  loginButton = event.submitter ?? $('loginForm').querySelector('button[type="submit"]');
  action(loginButton, async () => {
    adminKey = key; $('adminKey').value = '';
    try { await openDashboard(generation); } catch (error) { if (generation === session) adminKey = ''; throw error; }
  }, () => { if (generation === session) endLogin(); });
});
$('createForm').addEventListener('submit', (event) => {
  event.preventDefault();
  action(event.submitter, async () => {
    const generation = session;
    const name = $('salesName').value.trim(); const code = $('salesCode').value.trim().toUpperCase();
    if (!name) throw new Error('请填写销售员姓名。');
    await request('', { method: 'POST', body: { name, ...(code ? { code } : {}) } });
    if (generation !== session) return;
    $('createForm').reset(); await loadSales();
  });
});
$('refreshBtn').addEventListener('click', ({ currentTarget: control }) => {
  const generation = session;
  return action(control, async () => {
    await loadSales();
    if (generation === session && selected) await loadDetails(selected, offset);
  }, () => { if (generation === session) control.disabled = false; });
});
$('logoutBtn').addEventListener('click', () => { page.end('已退出。'); logout(); });
$('closeDetailsBtn').addEventListener('click', () => { detailRequest++; selected = null; $('detailsPanel').hidden = true; });
// Paging manages disabled states itself; prevent overlapping loads with both controls.
for (const [id, delta] of [['previousBtn', -limit], ['nextBtn', limit]]) {
  $(id).addEventListener('click', async () => {
    const generation = session;
    try { if (selected) await loadDetails(selected, Math.max(0, offset + delta)); }
    catch (error) { if (generation !== session) return; if (error.status === 401 || error.status === 403) logout(); status(adminErrorText(error), true); $('detailsSummary').textContent = '加载失败，请重新打开明细。'; }
  });
}
window.addEventListener('pagehide', logout);

async function loadAccess(salesman) {
  if (accessSaving) { status('正在保存，请稍候。'); return; }
  const generation = session, sequence = ++accessSequence;
  accessSelected = salesman; $('accessPanel').hidden = false;
  $('accessPanel').scrollIntoView({block:'start'}); $('accessForm').hidden = true; $('salesPassword').value = '';
  $('accessTitle').textContent = `${salesman.name} · 登录与发券额度`; $('accessSummary').textContent = '正在加载…';
  const data = await request(`/${encodeURIComponent(salesman.id)}/access`);
  if (generation !== session || sequence !== accessSequence) return;
  showAccess(data.salesman);
}
function showAccess(salesman) {
  $('accessForm').hidden = false; $('dailyLimit').value = salesman.dailyLimit; $('totalLimit').value = salesman.totalLimit;
  $('salesPassword').required = !salesman.passwordConfigured;
  const accessStatus = salesman.passwordConfigured
    ? salesman.loginEnabled ? '已开通登录' : '已设置密码 · 账号已停用，可仅修改额度'
    : '未设置密码，请首次开通';
  $('accessSummary').textContent = `${accessStatus} · 今日已发 ${salesman.dailyUsed} · 累计已发 ${salesman.totalUsed}`;
}
$('accessForm').addEventListener('submit', event => {
  event.preventDefault(); if (!accessSelected || accessSaving) return;
  const target = accessSelected, generation = session, sequence = accessSequence; accessSaving = true;
  const password = $('salesPassword').value; $('salesPassword').value = '';
  action(event.submitter, async () => {
    try {
      const data = await request(`/${encodeURIComponent(target.id)}/access`, { method: 'PUT', body: { dailyLimit: Number($('dailyLimit').value), totalLimit: Number($('totalLimit').value), ...(password ? { password } : {}) } });
      if (generation !== session || sequence !== accessSequence) return;
      showAccess(data.salesman); status(`已保存 ${target.name} 的登录权限和发券额度。`);
    } finally { if (generation === session) accessSaving = false; }
  });
});
$('closeAccessBtn').addEventListener('click', () => { accessSequence++; accessSelected = null; $('salesPassword').value = ''; $('accessPanel').hidden = true; });

function updateReversalControls() {
  const locked = !!reversal?.body, pending = !!reversal?.pending;
  $('reversalReason').readOnly = $('reversalOperator').readOnly = locked;
  $('reversalSubmit').disabled = $('reversalCancel').disabled = pending;
  $('reversalSubmit').textContent = pending ? '正在冲正…' : locked ? '用原内容重试' : '确认冲正';
  $('reversalCancel').textContent = locked && !pending ? '关闭' : '取消';
  for (const button of $('allGrantRows').querySelectorAll('button')) button.disabled = locked;
}
function closeReversal() {
  if (!reversal) return;
  reversal = null;
  $('reversalForm').hidden = true;
  $('reversalReason').value = '';
  $('reversalTarget').textContent = $('reversalStatus').textContent = '';
  updateReversalControls();
}
function openReversal(grant) {
  if (reversal?.body) return;
  reversal = { grant, body: null, pending: false };
  $('reversalResult').textContent = $('reversalStatus').textContent = '';
  $('reversalReason').value = '';
  $('reversalTarget').textContent = `${formatClubTime(grant.createdAt)} · 业务员 ${grant.salesmanName} / ${grant.salesmanCode} · 会员 ${grant.memberCode} / ${grant.maskedPhone} · 单号 ${grant.saleReference} / ${grant.purchaseQuantity} 条`;
  $('reversalForm').hidden = false;
  $('reversalForm').scrollIntoView({ block: 'center' });
  $('reversalReason').focus();
}
$('reversalCancel').addEventListener('click', () => {
  if (reversal?.pending) return;
  if (reversal?.body) $('reversalResult').textContent = `单号 ${reversal.grant.saleReference} 冲正结果未知，请刷新发券记录核对。`;
  closeReversal();
});
function reversalField(raw, max) {
  const value = raw.trim();
  return value.length <= max * 2 && [...value].length <= max && !/\p{Cc}/u.test(raw) ? value : '';
}
function validReversalReceipt(data, grant, body) {
  const returned = data?.grant, audit = returned?.reversal;
  return returned?.id === grant.id && returned.saleReference === grant.saleReference &&
    returned.memberCode === grant.memberCode && audit?.reason === body.reason && audit.operator === body.operator &&
    Number.isSafeInteger(audit.createdAt) && audit.createdAt > 0 &&
    Number.isSafeInteger(data.remainingTickets) && data.remainingTickets >= 0 &&
    Number.isSafeInteger(data.purchaseTickets) && data.purchaseTickets >= 0;
}
const reversalErrors = {
  INVALID_GRANT_REVERSAL: 400, ADMIN_FORBIDDEN: 403, GRANT_NOT_FOUND: 404,
  GRANT_TICKET_SPENT: 409, GRANT_ALREADY_REVERSED: 409,
};
$('reversalForm').addEventListener('submit', async event => {
  event.preventDefault();
  if ((!adminKey && !adminToken) || !reversal || reversal.pending) return;
  const current = reversal, { grant } = current;
  const body = current.body ?? {
    reason: reversalField($('reversalReason').value, 200),
    operator: reversalField($('reversalOperator').value, 80),
  };
  if (!body.reason || !body.operator) {
    $('reversalStatus').textContent = adminErrorText({ code: 'INVALID_GRANT_REVERSAL' });
    return;
  }
  const prompt = `确认冲正单号 ${grant.saleReference}？\n会员：${grant.memberCode} / ${grant.maskedPhone}\n原因：${body.reason}\n冲正后不可撤销。`;
  if (!(page.telegram ? await page.ask(prompt) : confirm(prompt)) || current !== reversal || current.pending) return;
  // Preserve the exact request across list changes and uncertain outcomes.
  current.body = body;
  current.pending = true;
  $('reversalReason').value = body.reason;
  $('reversalOperator').value = body.operator;
  $('reversalStatus').textContent = '正在冲正…';
  updateReversalControls();
  let data, failure;
  try {
    data = await adminApi(`/api/admin/ticket-grants/${encodeURIComponent(grant.id)}/reverse`, {
      method: 'POST', body,
    });
  } catch (error) {
    const code = error?.code;
    if (typeof code === 'string' && Object.hasOwn(reversalErrors, code) && reversalErrors[code] === error.status) failure = error;
  }
  if (current !== reversal) return;
  if (failure?.code === 'ADMIN_FORBIDDEN') {
    logout();
    status(adminErrorText(failure), true);
    return;
  }
  if (validReversalReceipt(data, grant, body)) {
    closeReversal();
    $('reversalResult').textContent = `单号 ${grant.saleReference} 已冲正，冲正后剩余 ${data.remainingTickets} 次抽奖机会。`;
    return loadGrants(grantOffset);
  }
  current.pending = false;
  if (failure) current.body = null;
  $('reversalStatus').textContent = failure ? adminErrorText(failure) : '冲正结果未知，请刷新发券记录核对，或用原内容重试。';
  updateReversalControls();
});

async function loadGrants(nextOffset = 0) {
  const generation = session, sequence = ++grantsSequence;
  grantOffset = nextOffset; $('grantPreviousBtn').disabled = true; $('grantNextBtn').disabled = true;
  $('grantsSummary').textContent = '正在加载发券记录…'; $('allGrantRows').replaceChildren();
  try {
    const filter = $('grantFilter').value;
    const data = await adminApi(`/api/admin/ticket-grants?limit=${limit}&offset=${nextOffset}${filter ? `&salesmanId=${encodeURIComponent(filter)}` : ''}`);
    if (generation !== session || sequence !== grantsSequence) return;
    for (const grant of data.grants) {
      const row = document.createElement('tr');
      cell(row, formatClubTime(grant.createdAt));
      cell(row, `${grant.salesmanName} / ${grant.salesmanCode}`);
      cell(row, `${grant.memberCode} / ${grant.maskedPhone}`);
      cell(row, `${grant.saleReference} / ${grant.purchaseQuantity} 条`);
      cell(row, `${grant.tickets} 次 / ${grant.reversal ? '已冲正' : grant.reconciliationStatus === 'PENDING' ? '待核对' : grant.reconciliationStatus}`);
      if (grant.reversal) {
        const { createdAt, reason, operator } = grant.reversal;
        cell(row, `${formatClubTime(createdAt)} · 原因：${reason} · 操作人：${operator}`);
      } else {
        const control = document.createElement('button');
        control.type = 'button';
        control.className = 'btn btn-ghost';
        control.textContent = '冲正';
        control.ariaLabel = `冲正单号 ${grant.saleReference}`;
        control.disabled = !!reversal?.body;
        control.addEventListener('click', () => {
          if (generation === session && sequence === grantsSequence) openReversal(grant);
        });
        cell(row, '').append(control);
      }
      $('allGrantRows').append(row);
    }
    $('grantsSummary').textContent = data.total ? `共 ${data.total} 笔发券记录。` : '暂无发券记录。';
    $('grantPreviousBtn').disabled = nextOffset === 0; $('grantNextBtn').disabled = nextOffset + limit >= data.total;
    $('grantPageLabel').textContent = `第 ${Math.floor(nextOffset / limit) + 1} / ${Math.max(1, Math.ceil(data.total / limit))} 页`;
  } catch (error) {
    if (generation !== session || sequence !== grantsSequence) return;
    if (error.status === 401 || error.status === 403) logout();
    else $('grantsSummary').textContent = '发券记录加载失败，请点击刷新重试。';
    status(adminErrorText(error), true);
  }
}
$('grantFilter').addEventListener('change', () => loadGrants(0));
$('refreshGrantsBtn').addEventListener('click', () => loadGrants(0));
$('grantPreviousBtn').addEventListener('click', () => loadGrants(Math.max(0, grantOffset - limit)));
$('grantNextBtn').addEventListener('click', () => loadGrants(grantOffset + limit));

void page.start(apiRequest, '/api/admin/telegram-login', data => {
  adminToken = data.token;
  $('salesmanLink').hidden = true;
  return openDashboard(++session);
}, logout);
