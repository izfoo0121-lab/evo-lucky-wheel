// Session credentials and in-flight purchase identity deliberately live only in memory.
export function createSalesmanFlow({ api, key = () => crypto.randomUUID() }) {
  const state = { token: '', salesman: null, customer: null, pending: null, receipt: null, busy: false };
  let epoch = 0, lookupSequence = 0;
  const current = () => epoch;
  const isCurrent = (value) => value === epoch;
  function logout() { epoch++; lookupSequence++; Object.assign(state, { token: '', salesman: null, customer: null, pending: null, receipt: null, busy: false }); }
  async function login(code, password) {
    logout(); const generation = epoch;
    const data = await api('/api/salesman/login', { method: 'POST', body: { code, password } });
    if (generation === epoch) { state.token = data.token; state.salesman = data.salesman; }
  }
  async function request(path, options = {}) { return api(`/api/salesman${path}`, { ...options, token: state.token }); }
  async function lookup(memberCode) {
    const generation = epoch, sequence = ++lookupSequence; state.customer = null;
    const data = await request('/customer', { method: 'POST', body: { memberCode } });
    if (generation === epoch && sequence === lookupSequence) state.customer = data.customer;
  }
  function clearCustomer() { lookupSequence++; state.customer = null; }
  function newPurchase() {
    if (state.pending || state.busy) throw Error('The previous result is unconfirmed. Retry with the original reference or ask your manager to check.');
    clearCustomer(); state.receipt = null;
  }
  async function grant(payload) {
    if (state.busy) throw Error('Processing. Please wait.');
    if (state.receipt && !state.pending) throw Error('A spin has already been issued. Start the next purchase first.');
    const generation = epoch;
    const retryingUnknownOutcome = Boolean(state.pending);
    if (!state.pending) {
      const memberCode = typeof payload.memberCode === 'string' ? payload.memberCode.trim().toUpperCase() : '';
      const saleReference = typeof payload.saleReference === 'string' ? payload.saleReference.trim().toUpperCase() : '';
      if (!/^[A-Z0-9_-]{3,64}$/.test(memberCode)) throw Error('Invalid member code. Find the customer again.');
      if (!/^[A-Z0-9][A-Z0-9 _./-]{2,79}$/.test(saleReference)) throw Error('Enter 3–80 characters starting with a letter or digit. Spaces, underscores, dots, slashes and hyphens are allowed.');
      if (!Number.isSafeInteger(payload.purchaseQuantity) || payload.purchaseQuantity < 1 || payload.purchaseQuantity > 1000000) throw Error('Enter a whole number from 1 to 1,000,000.');
      state.pending = Object.freeze({ key: key(), body: Object.freeze({ memberCode, saleReference, purchaseQuantity: payload.purchaseQuantity }) });
    }
    const pending = state.pending; state.busy = true;
    try {
      const data = await request('/grants', { method: 'POST', body: pending.body, headers: { 'Idempotency-Key': pending.key } });
      if (!data.grant?.id) throw Error('Incomplete response. Retry with the original reference.');
      if (generation === epoch) { state.receipt = data.grant; state.pending = null; }
      return data;
    } catch (error) {
      // Only a first definitive rejection proves this request did not commit. A retry may follow a lost success.
      const rejections = { INVALID_MEMBER_CODE: 400, INVALID_SALE_REFERENCE: 400, INVALID_PURCHASE_QUANTITY: 400, INVALID_IDEMPOTENCY_KEY: 400, CUSTOMER_NOT_FOUND: 404, SALE_REFERENCE_EXISTS: 409, QUOTA_EXCEEDED: 409 };
      if (generation === epoch && !retryingUnknownOutcome && Object.hasOwn(rejections, error.code) && rejections[error.code] === error.status) state.pending = null;
      throw error;
    } finally { if (generation === epoch) state.busy = false; }
  }
  return { state, current, isCurrent, login, logout, request, lookup, clearCustomer, grant, newPurchase };
}
