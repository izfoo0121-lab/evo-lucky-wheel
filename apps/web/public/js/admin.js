import { apiRequest, formatDateTime } from './api.js';
const $ = (id) => document.getElementById(id);
let adminKey = '';
let session = 0;
let selected = null;
let offset = 0;
let detailRequest = 0;
const limit = 25;
function status(message, error = false) { $('status').textContent = message; $('status').classList.toggle('error', error); }
function request(path = '', options = {}) { return apiRequest(`/api/admin/salesmen${path}`, { ...options, headers: { 'X-Admin-Key': adminKey } }); }
function cell(row, value) { const el = document.createElement('td'); el.textContent = String(value ?? ''); row.append(el); return el; }
function button(text, handler) { const el = document.createElement('button'); el.type = 'button'; el.className = 'btn btn-ghost'; el.textContent = text; el.addEventListener('click', () => action(el, handler)); return el; }
async function action(control, handler) {
  const generation = session;
  control.disabled = true;
  try { await handler(); } catch (error) {
    if (generation !== session) return;
    if (error.status === 401 || error.status === 403) logout();
    status(error.message || '请求失败，请重试。', true);
  } finally { control.disabled = false; }
}
function logout() {
  adminKey = ''; session++; detailRequest++; selected = null;
  $('adminKey').value = ''; $('dashboard').hidden = true; $('loginPanel').hidden = false;
  $('salesRows').replaceChildren(); $('detailRows').replaceChildren(); $('detailsPanel').hidden = true;
  $('createForm').reset(); status('已退出。');
}
function renderSales(data) {
  $('totalVerified').textContent = String(data.totalVerified);
  $('salesCount').textContent = String(data.salesmen.length);
  $('salesRows').replaceChildren(); $('emptySales').hidden = data.salesmen.length !== 0;
  for (const salesman of data.salesmen) {
    const row = document.createElement('tr');
    const name = cell(row, salesman.name); const code = document.createElement('small'); code.className = 'muted'; code.textContent = salesman.code; name.append(code);
    cell(row, salesman.isActive ? '启用' : '已停用'); cell(row, salesman.verifiedCount);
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
    }), button('查看明细', () => loadDetails(salesman, 0)));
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
  $('detailsPanel').hidden = false; $('detailsTitle').textContent = `${salesman.name} · 注册明细`;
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
$('loginForm').addEventListener('submit', (event) => {
  event.preventDefault();
  session++;
  action(event.submitter, async () => {
    const generation = session;
    adminKey = $('adminKey').value.trim(); $('adminKey').value = '';
    try { await loadSales(); } catch (error) { adminKey = ''; throw error; }
    if (generation !== session) return;
    $('loginPanel').hidden = true; $('dashboard').hidden = false;
  });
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
$('refreshBtn').addEventListener('click', (event) => action(event.currentTarget, async () => { await loadSales(); if (selected) await loadDetails(selected, offset); }));
$('logoutBtn').addEventListener('click', logout);
$('closeDetailsBtn').addEventListener('click', () => { detailRequest++; selected = null; $('detailsPanel').hidden = true; });
// Paging manages disabled states itself; prevent overlapping loads with both controls.
for (const [id, delta] of [['previousBtn', -limit], ['nextBtn', limit]]) {
  $(id).addEventListener('click', async () => {
    try { if (selected) await loadDetails(selected, Math.max(0, offset + delta)); }
    catch (error) { if (error.status === 401 || error.status === 403) logout(); status(error.message, true); $('detailsSummary').textContent = '加载失败，请重新打开明细。'; }
  });
}
window.addEventListener('pagehide', logout);
