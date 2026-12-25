import { setupCheckout, formatClubTime } from './redemptions.js?v=2';
import { apiRequest } from './api.js';
import { createSalesmanFlow, salesmanErrorText } from './salesman-flow.js';
const $ = id => document.getElementById(id);
const flow = createSalesmanFlow({ api: apiRequest });
let offset = 0, refreshSequence = 0, lookupBusy = false, loginAttempt = null;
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
  $('grantBtn').textContent = s.busy ? '正在发放，请勿关闭页面…' : s.pending ? '用原单据编号重试并查询结果' : '确认购买并发放 1 次抽奖机会';
  $('nextPurchaseBtn').hidden = !s.receipt;
  $('customer').textContent = s.customer ? `请核对会员编号 ${s.customer.memberCode} 和手机号 ${s.customer.maskedPhone}` : '请顾客出示 EVO 会员编号。';
  if (s.receipt) $('receipt').textContent = `已发放 ${s.receipt.tickets} 次抽奖机会\n单据编号 ${s.receipt.saleReference}\n发放编号 ${s.receipt.id}\n请顾客刷新剩余抽奖次数。`;
}
const checkout=setupCheckout(flow.request,sessionExpired);
function sessionExpired() {
  logout();
  status('登录已失效，请重新登录。如已提交，请按原单号查核销记录，按时间、会员和条数查发放记录。临时编号不明请联系老板，切勿另开单或重复发放。',true);
}
function endLogin() {
  if (loginAttempt?.button) loginAttempt.button.disabled = false;
  loginAttempt = null;
}
function logout() {
  checkout.reset(); flow.logout(); refreshSequence++; lookupBusy = false; endLogin();
  offset = 0; $('password').value = ''; $('grantRows').replaceChildren();
  for (const id of ['receipt','quota','historyStatus','pageLabel']) $(id).textContent = '';
  $('lookupForm').reset(); $('grantForm').reset(); render();
}
function fail(error, generation) {
  if (!flow.isCurrent(generation)) return;
  if (error.code !== 'INVALID_CREDENTIALS' && [401, 403].includes(error.status)) {
    sessionExpired();
    return;
  }
  status(salesmanErrorText(error), true);
}
async function refresh(nextOffset = offset) {
  const generation = flow.current(), sequence = ++refreshSequence;
  $('previousBtn').disabled = true; $('nextBtn').disabled = true;
  $('historyStatus').textContent = '正在更新额度和发放记录…';
  const results = await Promise.allSettled([flow.request('/me'), flow.request(`/grants?limit=${limit}&offset=${nextOffset}`)]);
  if (!flow.isCurrent(generation) || sequence !== refreshSequence) return;
  const [me, history] = results;
  for (const result of results) if (result.status === 'rejected' && [401, 403].includes(result.reason.status)) { fail(result.reason, generation); return; }
  if (me.status === 'fulfilled') { flow.state.salesman = me.value.salesman; const s = me.value.salesman; $('quota').textContent = `今日剩余次数 ${s.remainingToday} / ${s.dailyLimit} · 累计剩余次数 ${s.remainingTotal} / ${s.totalLimit}\n今日已发放 ${s.dailyUsed} · 累计已发放 ${s.totalUsed} （马来西亚时间 MYT）`; }
  if (history.status === 'fulfilled') {
    const data = history.value; offset = nextOffset; $('grantRows').replaceChildren();
    for (const g of data.grants) { const row = document.createElement('tr'); for (const value of [`${formatClubTime(g.createdAt)} / ${g.saleReference}`, `${g.memberCode} / ${g.maskedPhone}`, `${g.purchaseQuantity} / ${g.tickets}`, g.reconciliationStatus === 'PENDING' ? '待对账' : '状态未知']) { const td = document.createElement('td'); td.textContent = value; row.append(td); } $('grantRows').append(row); }
    $('previousBtn').disabled = offset === 0; $('nextBtn').disabled = offset + limit >= data.total;
    $('pageLabel').textContent = `第 ${Math.floor(offset / limit) + 1} 页 · 共 ${data.total} 条`;
  }
  $('historyStatus').textContent = results.some(r => r.status === 'rejected') ? '部分额度或记录加载失败，请点击“刷新额度和记录”。已确认的发放不受影响。' : history.value.total ? '发放记录已更新。' : '暂无发放记录。';
  render();
}
for (const form of document.querySelectorAll('form')) {
  form.addEventListener('invalid', (event) => {
    event.preventDefault();
    const first = form.querySelector('input:invalid');
    if (event.target !== first) return;
    const hints = {
      code: '请输入销售员编号。',
      password: '请输入密码。',
      memberCode: '请输入顾客的会员编号。',
      saleReference: '请输入 3 至 80 个字符的单据编号或临时编号。',
      purchaseQuantity: '请输入 1 至 1,000,000 之间的整数。',
      useMember:'请输入会员编号。',
      usePin:'请输入六位动态码。',
      useQty:'请核对最低购买条数并输入整数。',
      useInvoice:'请输入正式 AutoCount 单据编号。',
      useAmount:'金额需达到最低消费和抵扣面额，最多两位小数。',
      useCheck:'请确认会员、单据和用券条件。',
      confirmed: '请核对购买凭证并勾选确认框。',
    };
    if(form.id==='useForm'||form.id==='lockForm') $('useStatus').textContent=hints[first.id]||'请检查输入项。';
    else status(hints[first.id] || '请检查提示的输入项。', true);
    first.focus();
  }, true);
}
$('loginForm').addEventListener('submit', async event => {
  event.preventDefault(); if (loginAttempt) return;
  const attempt = loginAttempt = { button: event.submitter };
  if (attempt.button) attempt.button.disabled = true;
  const password = $('password').value; $('password').value = '';
  const promise = flow.login($('code').value.trim().toUpperCase(), password); const generation = flow.current();
  try { await promise; if (!flow.isCurrent(generation)) return; render(); status('登录成功。'); void checkout.load(); await refresh(0); }
  catch (error) { fail(error, generation); } finally { if (attempt === loginAttempt) endLogin(); }
});
$('memberCode').addEventListener('input', () => { flow.clearCustomer(); $('confirmed').checked = false; render(); });
$('lookupForm').addEventListener('submit', async event => {
  event.preventDefault(); if (lookupBusy || flow.state.pending) return; lookupBusy = true;
  const generation = flow.current(); $('confirmed').checked = false;
  const promise = flow.lookup($('memberCode').value.trim().toUpperCase()); render();
  try { await promise; if (flow.isCurrent(generation)) status('请核对顾客资料和购买凭证。'); } catch (error) { fail(error, generation); } finally { if (flow.isCurrent(generation)) { lookupBusy = false; render(); } }
});
$('temporaryBtn').addEventListener('click', () => {
  $('saleReference').value = `TMP-${crypto.randomUUID().toUpperCase()}`;
  $('confirmed').checked = false;
  status('请先记下临时编号，保留与正式 AutoCount 单据的对应关系。同一笔购买勿重复发放。');
});
for (const id of ['saleReference', 'purchaseQuantity']) $(id).addEventListener('input', () => { $('confirmed').checked = false; });
$('grantForm').addEventListener('submit', async event => {
  event.preventDefault(); if (flow.state.busy || flow.state.receipt) return;
  if (!flow.state.pending && (!flow.state.customer || !$('confirmed').checked)) return;
  const generation = flow.current(); const payload = { memberCode: flow.state.customer?.memberCode, saleReference: $('saleReference').value.trim().toUpperCase(), purchaseQuantity: Number($('purchaseQuantity').value) };
  const promise = flow.grant(payload); render(); status('正在确认交易…');
  try { await promise; if (!flow.isCurrent(generation)) return; render(); status('抽奖机会已发放。'); await refresh(0); }
  catch (error) { fail(error, generation); if (flow.isCurrent(generation) && flow.state.pending) status(`${salesmanErrorText(error)} 发放结果尚未确认，请保留此页面并用原单据编号重试，切勿另开新单。`, true); }
  finally { if (flow.isCurrent(generation)) render(); }
});
$('nextPurchaseBtn').addEventListener('click', () => { flow.newPurchase(); $('lookupForm').reset(); $('grantForm').reset(); $('receipt').textContent = ''; status('请核对下一笔交易。'); render(); });
$('refreshBtn').addEventListener('click', () => refresh());
$('previousBtn').addEventListener('click', () => refresh(Math.max(0, offset - limit)));
$('nextBtn').addEventListener('click', () => refresh(offset + limit));
$('logoutBtn').addEventListener('click', () => {
  const invoice = checkout.pendingReference();
  const grant = flow.state.pending?.body.saleReference;
  const warnings = [];
  if (invoice) warnings.push('核销结果尚未确认，请记下单据编号 ' + invoice + '，重新登录后先查核销记录，避免重复抵扣。');
  if (grant) warnings.push('发放结果尚未确认，请记下单据编号 ' + grant + '，重新登录后先查发放记录，避免重复发放。');
  if (warnings.length && !window.confirm(warnings.join('\n') + '\n确定退出登录吗？')) return;
  logout();
  status('已退出登录。');
});
window.addEventListener('beforeunload', event => { if (flow.state.pending) { event.preventDefault(); event.returnValue = ''; } });
window.addEventListener('pagehide', () => {
  const uncertain = checkout.pendingReference() || flow.state.pending;
  logout();
  status(uncertain ? '请重新登录，先查核销记录和发放记录，切勿重复抵扣或发放。' : '');
});
render();
