import { apiRequest, formatDateTime } from './api.js';
import { createSalesmanFlow } from './salesman-flow.js';
const $ = id => document.getElementById(id);
const flow = createSalesmanFlow({ api: apiRequest });
let offset = 0, refreshSequence = 0, lookupBusy = false, loginBusy = false;
const limit = 25;
function status(message, error = false) { $('status').textContent = message; $('status').classList.toggle('error', error); }
function render() {
  const s = flow.state;
  $('loginPanel').hidden = Boolean(s.token); $('dashboard').hidden = !s.token;
  $('identity').textContent = s.salesman ? `${s.salesman.name} · ${s.salesman.code}` : '';
  const locked = Boolean(s.pending || s.receipt || s.busy);
  $('memberCode').disabled = locked; $('lookupBtn').disabled = locked || lookupBusy;
  $('purchaseFields').disabled = locked || !s.customer;
  $('grantBtn').disabled = s.busy || Boolean(s.receipt) || (!s.pending && !s.customer);
  $('grantBtn').textContent = s.busy ? '正在提交，请保留此页…' : s.pending ? '使用原单据重试 / 确认结果' : '确认购买并发放 1 次机会';
  $('nextPurchaseBtn').hidden = !s.receipt;
  $('customer').textContent = s.customer ? `请核对：${s.customer.memberCode} · ${s.customer.maskedPhone}` : '请客户出示注册成功页面的会员码。';
  if (s.receipt) $('receipt').textContent = `已成功发放 ${s.receipt.tickets ?? 1} 次机会\n单据：${s.receipt.saleReference}\n发券编号：${s.receipt.id}。请客户刷新抽奖机会。`;
}
function logout() { flow.logout(); refreshSequence++; lookupBusy = false; $('password').value = ''; $('grantRows').replaceChildren(); $('receipt').textContent = ''; $('quota').textContent = ''; $('historyStatus').textContent = ''; $('lookupForm').reset(); $('grantForm').reset(); render(); }
function fail(error, generation) { if (!flow.isCurrent(generation)) return; if (error.status === 401 || error.status === 403) { const reference = flow.state.pending?.body.saleReference || flow.state.receipt?.saleReference; status(`登录已失效，请重新登录。${reference ? `请保存原参考号 ${reference}，` : ''}若曾提交发券，请先用原参考号核对记录，勿重新生成单据。`, true); logout(); } else status(error.message || '请求失败，请重试。', true); }
async function refresh(nextOffset = offset) {
  const generation = flow.current(), sequence = ++refreshSequence;
  $('previousBtn').disabled = true; $('nextBtn').disabled = true;
  $('historyStatus').textContent = '正在更新配额与记录…';
  const results = await Promise.allSettled([flow.request('/me'), flow.request(`/grants?limit=${limit}&offset=${nextOffset}`)]);
  if (!flow.isCurrent(generation) || sequence !== refreshSequence) return;
  const [me, history] = results;
  for (const result of results) if (result.status === 'rejected' && [401, 403].includes(result.reason.status)) { fail(result.reason, generation); return; }
  if (me.status === 'fulfilled') { flow.state.salesman = me.value.salesman; const s = me.value.salesman; $('quota').textContent = `今日剩余 ${s.remainingToday} / ${s.dailyLimit} 次 · 累计剩余 ${s.remainingTotal} / ${s.totalLimit} 次\n今日已发 ${s.dailyUsed} 次 · 累计已发 ${s.totalUsed} 次（日界线：新加坡时间）`; }
  if (history.status === 'fulfilled') {
    const data = history.value; offset = nextOffset; $('grantRows').replaceChildren();
    for (const g of data.grants) { const row = document.createElement('tr'); for (const value of [`${formatDateTime(g.createdAt)} / ${g.saleReference}`, `${g.memberCode} / ${g.maskedPhone}`, `${g.purchaseQuantity} 件 / ${g.tickets} 次`, g.reconciliationStatus === 'PENDING' ? '待核对' : g.reconciliationStatus]) { const td = document.createElement('td'); td.textContent = value; row.append(td); } $('grantRows').append(row); }
    $('previousBtn').disabled = offset === 0; $('nextBtn').disabled = offset + limit >= data.total;
    $('pageLabel').textContent = `第 ${Math.floor(offset / limit) + 1} 页 · 共 ${data.total} 笔`;
  }
  $('historyStatus').textContent = results.some(r => r.status === 'rejected') ? '部分配额或记录加载失败，请刷新；已显示的成功发券结果不受影响。' : history.value.total ? '记录已更新。' : '暂无发券记录。';
  render();
}
$('loginForm').addEventListener('submit', async event => {
  event.preventDefault(); if (loginBusy) return; loginBusy = true; event.submitter.disabled = true;
  const password = $('password').value; $('password').value = '';
  const promise = flow.login($('code').value.trim().toUpperCase(), password); const generation = flow.current();
  try { await promise; if (!flow.isCurrent(generation)) return; render(); status('登录成功。'); await refresh(0); }
  catch (error) { fail(error, generation); } finally { loginBusy = false; event.submitter.disabled = false; }
});
$('memberCode').addEventListener('input', () => { flow.clearCustomer(); $('confirmed').checked = false; render(); });
$('lookupForm').addEventListener('submit', async event => {
  event.preventDefault(); if (lookupBusy || flow.state.pending) return; lookupBusy = true;
  const generation = flow.current(); $('confirmed').checked = false;
  const promise = flow.lookup($('memberCode').value.trim().toUpperCase()); render();
  try { await promise; if (flow.isCurrent(generation)) status('请核对客户与销售凭据。'); } catch (error) { fail(error, generation); } finally { if (flow.isCurrent(generation)) { lookupBusy = false; render(); } }
});
$('temporaryBtn').addEventListener('click', () => { $('saleReference').value = `TMP-${crypto.randomUUID().toUpperCase()}`; $('confirmed').checked = false; });
for (const id of ['saleReference', 'purchaseQuantity']) $(id).addEventListener('input', () => { $('confirmed').checked = false; });
$('grantForm').addEventListener('submit', async event => {
  event.preventDefault(); if (flow.state.busy || flow.state.receipt) return;
  if (!flow.state.pending && (!flow.state.customer || !$('confirmed').checked)) return;
  const generation = flow.current(); const payload = { memberCode: flow.state.customer?.memberCode, saleReference: $('saleReference').value.trim().toUpperCase(), purchaseQuantity: Number($('purchaseQuantity').value) };
  const promise = flow.grant(payload); render(); status('正在确认发券…');
  try { await promise; if (!flow.isCurrent(generation)) return; render(); status('本笔已成功发券。'); await refresh(0); }
  catch (error) { fail(error, generation); if (flow.isCurrent(generation) && flow.state.pending) status(`${error.message}。结果未确认：请保留本页，使用原单据重试；不要创建另一笔。`, true); }
  finally { if (flow.isCurrent(generation)) render(); }
});
$('nextPurchaseBtn').addEventListener('click', () => { flow.newPurchase(); $('lookupForm').reset(); $('grantForm').reset(); $('receipt').textContent = ''; status('请核对下一笔购买。'); render(); });
$('refreshBtn').addEventListener('click', () => refresh());
$('previousBtn').addEventListener('click', () => refresh(Math.max(0, offset - limit)));
$('nextBtn').addEventListener('click', () => refresh(offset + limit));
$('logoutBtn').addEventListener('click', () => { if (flow.state.pending && !window.confirm(`本笔结果未确认。请保存参考号 ${flow.state.pending.body.saleReference}，重新登录后先核对记录，勿重复发券。确认退出？`)) return; logout(); status('已退出。'); });
window.addEventListener('beforeunload', event => { if (flow.state.pending) { event.preventDefault(); event.returnValue = ''; } });
window.addEventListener('pagehide', logout);
render();
