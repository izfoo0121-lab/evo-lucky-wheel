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
  $('grantBtn').textContent = s.busy ? 'Submitting… Keep this page open.' : s.pending ? 'Retry with original reference / Check result' : 'Confirm purchase and issue 1 spin';
  $('nextPurchaseBtn').hidden = !s.receipt;
  $('customer').textContent = s.customer ? `Verify: ${s.customer.memberCode} · ${s.customer.maskedPhone}` : 'Ask the customer to show their EVO member code.';
  if (s.receipt) $('receipt').textContent = `Spins issued: ${s.receipt.tickets ?? 1}\nReference: ${s.receipt.saleReference}\nGrant ID: ${s.receipt.id}\nAsk the customer to refresh their spin balance.`;
}
function logout() { flow.logout(); refreshSequence++; lookupBusy = false; $('password').value = ''; $('grantRows').replaceChildren(); $('receipt').textContent = ''; $('quota').textContent = ''; $('historyStatus').textContent = ''; $('lookupForm').reset(); $('grantForm').reset(); render(); }
function fail(error, generation) { if (!flow.isCurrent(generation)) return; if (error.code === 'INVALID_CREDENTIALS') return status('Invalid salesman code or password.', true); if (error.status === 401 || error.status === 403) { const reference = flow.state.pending?.body.saleReference || flow.state.receipt?.saleReference; status(`Session expired. Log in again. ${reference ? `Keep reference ${reference}. ` : ''}If you submitted a purchase, check its original reference in your history before retrying. Do not create another reference.`, true); logout(); } else status(error.message || 'Request failed. Please try again.', true); }
async function refresh(nextOffset = offset) {
  const generation = flow.current(), sequence = ++refreshSequence;
  $('previousBtn').disabled = true; $('nextBtn').disabled = true;
  $('historyStatus').textContent = 'Updating limits and history…';
  const results = await Promise.allSettled([flow.request('/me'), flow.request(`/grants?limit=${limit}&offset=${nextOffset}`)]);
  if (!flow.isCurrent(generation) || sequence !== refreshSequence) return;
  const [me, history] = results;
  for (const result of results) if (result.status === 'rejected' && [401, 403].includes(result.reason.status)) { fail(result.reason, generation); return; }
  if (me.status === 'fulfilled') { flow.state.salesman = me.value.salesman; const s = me.value.salesman; $('quota').textContent = `Spins remaining today: ${s.remainingToday} / ${s.dailyLimit} · Overall: ${s.remainingTotal} / ${s.totalLimit}\nIssued today: ${s.dailyUsed} · Total issued: ${s.totalUsed} (Singapore time)`; }
  if (history.status === 'fulfilled') {
    const data = history.value; offset = nextOffset; $('grantRows').replaceChildren();
    for (const g of data.grants) { const row = document.createElement('tr'); for (const value of [`${formatDateTime(g.createdAt)} / ${g.saleReference}`, `${g.memberCode} / ${g.maskedPhone}`, `${g.purchaseQuantity} / ${g.tickets}`, g.reconciliationStatus === 'PENDING' ? 'Pending' : g.reconciliationStatus]) { const td = document.createElement('td'); td.textContent = value; row.append(td); } $('grantRows').append(row); }
    $('previousBtn').disabled = offset === 0; $('nextBtn').disabled = offset + limit >= data.total;
    $('pageLabel').textContent = `Page ${Math.floor(offset / limit) + 1} · Records: ${data.total}`;
  }
  $('historyStatus').textContent = results.some(r => r.status === 'rejected') ? 'Some limits or records could not be loaded. Refresh to try again. Confirmed spins are unaffected.' : history.value.total ? 'History updated.' : 'No spins issued yet.';
  render();
}
for (const form of document.querySelectorAll('form')) {
  form.addEventListener('invalid', (event) => {
    event.preventDefault();
    const first = form.querySelector('input:invalid');
    if (event.target !== first) return;
    const hints = {
      code: 'Enter your salesman code.',
      password: 'Enter your password.',
      memberCode: 'Enter the customer’s member code.',
      saleReference: 'Enter an invoice number or reference of 3–80 characters.',
      purchaseQuantity: 'Enter a whole number from 1 to 1,000,000.',
      confirmed: 'Verify the purchase and tick the confirmation box.',
    };
    status(hints[first.id] || 'Check the highlighted field.', true);
    first.focus();
  }, true);
}
$('loginForm').addEventListener('submit', async event => {
  event.preventDefault(); if (loginBusy) return; loginBusy = true; event.submitter.disabled = true;
  const password = $('password').value; $('password').value = '';
  const promise = flow.login($('code').value.trim().toUpperCase(), password); const generation = flow.current();
  try { await promise; if (!flow.isCurrent(generation)) return; render(); status('Logged in.'); await refresh(0); }
  catch (error) { fail(error, generation); } finally { loginBusy = false; event.submitter.disabled = false; }
});
$('memberCode').addEventListener('input', () => { flow.clearCustomer(); $('confirmed').checked = false; render(); });
$('lookupForm').addEventListener('submit', async event => {
  event.preventDefault(); if (lookupBusy || flow.state.pending) return; lookupBusy = true;
  const generation = flow.current(); $('confirmed').checked = false;
  const promise = flow.lookup($('memberCode').value.trim().toUpperCase()); render();
  try { await promise; if (flow.isCurrent(generation)) status('Check the customer details and proof of purchase.'); } catch (error) { fail(error, generation); } finally { if (flow.isCurrent(generation)) { lookupBusy = false; render(); } }
});
$('temporaryBtn').addEventListener('click', () => { $('saleReference').value = `TMP-${crypto.randomUUID().toUpperCase()}`; $('confirmed').checked = false; });
for (const id of ['saleReference', 'purchaseQuantity']) $(id).addEventListener('input', () => { $('confirmed').checked = false; });
$('grantForm').addEventListener('submit', async event => {
  event.preventDefault(); if (flow.state.busy || flow.state.receipt) return;
  if (!flow.state.pending && (!flow.state.customer || !$('confirmed').checked)) return;
  const generation = flow.current(); const payload = { memberCode: flow.state.customer?.memberCode, saleReference: $('saleReference').value.trim().toUpperCase(), purchaseQuantity: Number($('purchaseQuantity').value) };
  const promise = flow.grant(payload); render(); status('Confirming purchase…');
  try { await promise; if (!flow.isCurrent(generation)) return; render(); status('Spin issued successfully.'); await refresh(0); }
  catch (error) { fail(error, generation); if (flow.isCurrent(generation) && flow.state.pending) status(`${error.message} Result unconfirmed. Keep this page open and retry with the original reference. Do not create another purchase.`, true); }
  finally { if (flow.isCurrent(generation)) render(); }
});
$('nextPurchaseBtn').addEventListener('click', () => { flow.newPurchase(); $('lookupForm').reset(); $('grantForm').reset(); $('receipt').textContent = ''; status('Check the next purchase.'); render(); });
$('refreshBtn').addEventListener('click', () => refresh());
$('previousBtn').addEventListener('click', () => refresh(Math.max(0, offset - limit)));
$('nextBtn').addEventListener('click', () => refresh(offset + limit));
$('logoutBtn').addEventListener('click', () => { if (flow.state.pending && !window.confirm(`Result unconfirmed. Save reference ${flow.state.pending.body.saleReference} and check your history after logging back in to avoid issuing another spin. Log out?`)) return; logout(); status('Logged out.'); });
window.addEventListener('beforeunload', event => { if (flow.state.pending) { event.preventDefault(); event.returnValue = ''; } });
window.addEventListener('pagehide', logout);
render();
