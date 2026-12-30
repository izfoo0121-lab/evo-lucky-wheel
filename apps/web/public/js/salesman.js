import { setupCheckout, formatClubTime } from './redemptions.js?v=3';
import { apiRequest } from './api.js';
import { createStaffPage } from './staff.js';
import { createSalesmanFlow, salesmanErrorText } from './salesman-flow.js?v=3';
const $ = id => document.getElementById(id);
const flow = createSalesmanFlow({ api: apiRequest });
const page = createStaffPage();
let offset = 0, refreshSequence = 0, lookupBusy = false, loginAttempt = null;
const limit = 25;
function status(message, error = false) { $('status').textContent = message; $('status').classList.toggle('error', error); }
// One live region per operation. Keep the message in the form; never scroll or focus it.
function feedback(id, text, kind = 'info', anchor) {
  const node = $(id);
  const scan = anchor === 'scanVoucher' && kind !== 'locked';
  node.className = 'action-feedback ' + kind + (scan ? ' scan-note' : '');
  if (node.textContent !== text) node.textContent = text;
  if (!node.style) return;
  node.style.removeProperty('--notice-offset');
  if (!text || !anchor) return;
  // A scanner, expanding form or a button near the viewport edge can put the
  // inline slot off-screen. Only offset this same node until the seller scrolls.
  requestAnimationFrame(() => {
    if (node.textContent !== text || !node.offsetHeight) return;
    const bounds = node.getBoundingClientRect();
    const view = window.visualViewport;
    const top = Math.max(view?.offsetTop || 0, document.querySelector('.workspace-nav').getBoundingClientRect().bottom) + 8;
    const bottom = (view?.offsetTop || 0) + (view?.height || window.innerHeight) - 8;
    const active = kind === 'locked' ? 'useDetails'
      : $(anchor).hidden && id === 'useStatus' ? ($('useForm').hidden ? 'lockBtn' : 'useSubmit') : anchor;
    const button = $(active).getBoundingClientRect();
    const panel = node.closest('section').getBoundingClientRect();
    if (panel.bottom < top || panel.top > bottom) return;
    const beside = button.height && button.bottom > top && button.top < bottom;
    if (bounds.top >= top && bounds.bottom <= bottom) return;
    const y = beside && button.bottom + bounds.height + 8 <= bottom
      ? button.bottom + 8 : (beside ? button.top - bounds.height - 8 : bottom - bounds.height);
    const offset = Math.max(top, Math.min(y, bottom - bounds.height)) - bounds.top;
    node.style.setProperty('--notice-offset', offset + 'px');
  });
}
function grantNote(text, kind) { feedback('grantStatus', text, kind, 'grantBtn'); }
function useNote(text, kind, anchor) { feedback('useStatus', text, kind, anchor); }
for (const event of ['scroll','resize']) window.addEventListener(event, () => {
  for (const id of ['useStatus','grantStatus']) $(id).style?.removeProperty('--notice-offset');
}, {passive:true});
function render() {
  const s = flow.state;
  $('loginPanel').hidden = Boolean(s.token); $('dashboard').hidden = !s.token;
  $('identity').textContent = s.salesman ? `${s.salesman.name} · ${s.salesman.code}` : '';
  const locked = Boolean(s.pending || s.receipt || s.busy);
  $('memberCode').disabled = locked; $('lookupBtn').disabled = locked || lookupBusy;
  const noPassword = s.salesman?.passwordConfigured === false;
  $('purchaseFields').disabled = noPassword || locked || !s.customer;
  $('grantBtn').disabled = noPassword || s.busy || Boolean(s.receipt) || (!s.pending && !s.customer);
  if (noPassword) grantNote('请联系管理员设置备用密码后再发放', 'error');
  $('grantBtn').textContent = s.pending && !s.busy ? '用原单据编号重试并查询结果' : '确认购买并发放 1 次抽奖机会';
  $('nextPurchaseBtn').hidden = !s.receipt;
  const customer = s.customer ? `请核对会员编号 ${s.customer.memberCode} 和手机号 ${s.customer.maskedPhone}` : '请顾客出示 EVO 会员编号。';
  if ($('customer').textContent !== customer) $('customer').textContent = customer;
  if (s.receipt) $('receipt').textContent = `单据编号 ${s.receipt.saleReference}\n发放编号 ${s.receipt.id}`;
}
const checkout=setupCheckout(flow.request,sessionExpired,useNote,page.telegram ? page.ask : null);
function pendingWarnings() {
  const invoice = checkout.pendingReference();
  const grant = flow.state.pending?.body.saleReference;
  const warnings = [];
  if (invoice) warnings.push('核销未确认，单据编号 ' + invoice);
  if (grant) warnings.push('发放未确认，单据编号 ' + grant);
  if (warnings.length) warnings.push('请记下单号，重新登录后先查核销记录和发放记录，切勿重复发放或抵扣。');
  return warnings;
}
function sessionExpired() {
  // Capture unresolved references before clearing both in-memory flows.
  const warnings = pendingWarnings();
  if (!warnings.length) warnings.push('请先查核销记录和发放记录，切勿重复发放或抵扣。');
  logout(['登录已过期或失效，请从 Telegram 菜单重新打开。', ...warnings].join('\n'));
  status('登录已失效，请重新登录。如已提交，请按原单号查核销记录，按正式 AutoCount 单据编号、会员和条数查发放记录。无法确认时请联系管理员，切勿另开单或重复发放。',true);
}
function endLogin() {
  if (loginAttempt?.button) loginAttempt.button.disabled = false;
  loginAttempt = null;
}
function logout(notice) {
  page.end(notice);
  checkout.reset(); flow.logout(); refreshSequence++; lookupBusy = false; endLogin();
  grantNote('请填写正式 AutoCount 单据编号，重试时请沿用原编号。');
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
    for (const g of data.grants) { const row = document.createElement('tr'); for (const value of [`${formatClubTime(g.createdAt)} / ${g.saleReference}`, `${g.memberCode} / ${g.maskedPhone}`, `${g.purchaseQuantity} / ${g.tickets}`, g.reversedAt != null ? '已冲正' : g.reconciliationStatus === 'PENDING' ? '待对账' : '状态未知']) { const td = document.createElement('td'); td.textContent = value; row.append(td); } $('grantRows').append(row); }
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
      saleReference: '请输入 3 至 80 个字符的正式 AutoCount 单据编号。',
      purchaseQuantity: '请输入 1 至 1,000,000 之间的整数。',
      useMember:'请输入会员编号。',
      usePin:'请输入六位动态码。',
      useQty:'请核对最低购买条数并输入整数。',
      useInvoice:'请输入正式 AutoCount 单据编号。',
      useAmount:'金额需达到最低消费和抵扣面额，最多两位小数。',
      useCheck:'请确认会员、单据和用券条件。',
      confirmed: '请核对购买凭证并勾选确认框。',
    };
    const hint = hints[first.id] || '请检查提示的输入项。';
    if (form.id === 'grantForm') return grantNote(hint, 'error');
    if (form.id === 'useForm' || form.id === 'lockForm')
      return useNote(hint, 'error', form.id === 'useForm' ? 'useSubmit' : 'lockBtn');
    status(hint, true);
    first.focus();
  }, true);
}
$('loginForm').addEventListener('submit', async event => {
  event.preventDefault(); if (page.telegram || loginAttempt) return;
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
for (const id of ['saleReference', 'purchaseQuantity']) $(id).addEventListener('input', () => { $('confirmed').checked = false; });
$('grantForm').addEventListener('submit', async event => {
  event.preventDefault(); if (flow.state.salesman?.passwordConfigured === false || flow.state.busy || flow.state.receipt) return;
  if (!flow.state.pending && (!flow.state.customer || !$('confirmed').checked)) return;
  const generation = flow.current(); const payload = { memberCode: flow.state.customer?.memberCode, saleReference: $('saleReference').value.trim().toUpperCase(), purchaseQuantity: Number($('purchaseQuantity').value) };
  const promise = flow.grant(payload); render();
  grantNote('正在发放，请勿关闭页面或重复提交。', 'busy');
  try {
    await promise;
    if (!flow.isCurrent(generation)) return;
    render();
    grantNote('发放成功 · 已发放 1 次抽奖机会。\n请顾客刷新剩余抽奖次数。', 'success');
    await refresh(0);
  } catch (error) {
    if (!flow.isCurrent(generation)) return;
    if ([401, 403].includes(error.status)) return fail(error, generation);
    // A rejection on retry cannot establish what happened on the first attempt.
    if (flow.state.pending) {
      grantNote('发放结果尚未确认，请保留此页面。\n用原单据编号重试，不要换单号重发。', 'unknown');
    } else if (!flow.state.receipt) {
      grantNote(salesmanErrorText(error), 'error');
    }
  }
  finally { if (flow.isCurrent(generation)) render(); }
});
$('nextPurchaseBtn').addEventListener('click', () => { flow.newPurchase(); $('lookupForm').reset(); $('grantForm').reset(); $('receipt').textContent = ''; grantNote('请核对下一笔交易。'); render(); });
$('refreshBtn').addEventListener('click', () => refresh());
$('previousBtn').addEventListener('click', () => refresh(Math.max(0, offset - limit)));
$('nextBtn').addEventListener('click', () => refresh(offset + limit));
$('logoutBtn').addEventListener('click', async () => {
  const warnings = pendingWarnings();
  if (warnings.length) {
    const prompt = warnings.join('\n') + '\n确定退出登录吗？';
    if (!(page.telegram ? await page.ask(prompt) : window.confirm(prompt))) return;
  }
  logout(['已退出。', ...warnings].join('\n'));
  status('已退出登录。');
});
window.addEventListener('beforeunload', event => { if (flow.state.pending) { event.preventDefault(); event.returnValue = ''; } });
window.addEventListener('pagehide', () => {
  const uncertain = checkout.pendingReference() || flow.state.pending;
  if (uncertain && page.telegram) sessionExpired();
  else logout();
  status(uncertain ? '请重新登录，先查核销记录和发放记录，切勿重复抵扣或发放。' : '');
});
render();
void page.start(apiRequest, '/api/salesman/telegram-login', async data => {
  flow.logout();
  flow.state.token = data.token;
  flow.state.salesman = data.salesman;
  render();
  void checkout.load();
  await refresh(0);
}, sessionExpired);
