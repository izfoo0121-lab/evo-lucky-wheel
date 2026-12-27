class SalesmanInputError extends Error {}

const messages = {
  INVALID_CREDENTIALS: '销售员编号或密码错误。',
  INVALID_SALES_CODE: '请检查销售员编号。',
  SALESMAN_NOT_FOUND: '找不到销售员账号，请联系管理员。',
  INVALID_MEMBER_CODE: '会员编号格式不正确，请重新查询顾客。',
  CUSTOMER_NOT_FOUND: '找不到已验证手机号的会员，请核对会员编号。',
  INVALID_SALE_REFERENCE: '正式 AutoCount 单据编号须为 3 至 80 个字符，以英文字母或数字开头。可使用空格、下划线、英文句点、斜杠和连字符。',
  TEMPORARY_REFERENCE_NOT_ALLOWED: '暂不支持临时单号发放，请使用正式单号',
  GRANT_REVERSED: '这笔发放已冲正，请联系管理员',
  INVALID_PURCHASE_QUANTITY: '购买数量须为 1 至 1,000,000 之间的整数。',
  INVOICE_CONFLICT: '单据与核销记录的销售员、会员或条数不符，请核对。',
  SALE_REFERENCE_EXISTS: '这张单据已发放过，本次没有再发。\n不要换单号重发，请核对发放记录。',
  QUOTA_EXCEEDED: '发放额度不足，请刷新额度或联系管理员。',
  RATE_LIMITED: '操作过于频繁，请稍后再试。',
  IDEMPOTENCY_CONFLICT: '本次提交的信息与原记录不一致，请联系管理员核对。',
  INVALID_IDEMPOTENCY_KEY: '请求标识无效，请先核对发放记录。',
  INVALID_BODY: '提交的资料格式不正确，请检查后重试。',
};

export function salesmanErrorText(error) {
  if (error instanceof SalesmanInputError) return error.message;
  if (Object.hasOwn(messages, error.code)) return messages[error.code];
  if (error instanceof TypeError) return '网络连接失败，请检查网络后重试。';
  return '请求失败，请稍后重试。';
}

function matchesGrant(receipt, pending) {
  const { memberCode, saleReference, purchaseQuantity } = pending.body;
  return typeof receipt?.id === 'string' && receipt.id.trim().length > 0 &&
    receipt.salesmanId === pending.salesmanId && receipt.memberCode === memberCode &&
    receipt.saleReference === saleReference && receipt.purchaseQuantity === purchaseQuantity &&
    receipt.tickets === 1; // Current ticket_grants CHECK. Never derive a count from the quantity.
}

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
    if (state.pending || state.busy) throw new SalesmanInputError('上一单的发放结果尚未确认，请用原单据编号重试或联系管理员。');
    clearCustomer(); state.receipt = null;
  }
  async function grant(payload) {
    if (state.busy) throw new SalesmanInputError('正在处理，请稍候。');
    if (state.receipt && !state.pending) throw new SalesmanInputError('本单已发放抽奖机会，请先点击“处理下一单”。');
    const generation = epoch;
    const retryingUnknownOutcome = Boolean(state.pending);
    if (!state.pending) {
      const memberCode = typeof payload.memberCode === 'string' ? payload.memberCode.trim().toUpperCase() : '';
      const saleReference = typeof payload.saleReference === 'string' ? payload.saleReference.trim().toUpperCase() : '';
      if (!/^[A-Z0-9_-]{3,64}$/.test(memberCode)) throw new SalesmanInputError(messages.INVALID_MEMBER_CODE);
      if (!/^[A-Z0-9][A-Z0-9 _./-]{2,79}$/.test(saleReference)) throw new SalesmanInputError(messages.INVALID_SALE_REFERENCE);
      if (!Number.isSafeInteger(payload.purchaseQuantity) || payload.purchaseQuantity < 1 || payload.purchaseQuantity > 1000000) throw new SalesmanInputError(messages.INVALID_PURCHASE_QUANTITY);
      if (/^TMP(?:[-_./ ]|[0-9A-F]{32}$)/.test(saleReference)) throw new SalesmanInputError(messages.TEMPORARY_REFERENCE_NOT_ALLOWED);
      const salesmanId = state.salesman?.id;
      if (typeof salesmanId !== 'string' || !salesmanId.trim()) throw new SalesmanInputError('无法确认销售员身份，请重新登录后再发放。');
      state.pending = Object.freeze({ key: key(), salesmanId, body: Object.freeze({ memberCode, saleReference, purchaseQuantity: payload.purchaseQuantity }) });
    }
    const pending = state.pending; state.busy = true;
    try {
      const data = await request('/grants', { method: 'POST', body: pending.body, headers: { 'Idempotency-Key': pending.key } });
      if (generation !== epoch) return;
      if (!matchesGrant(data?.grant, pending)) throw new SalesmanInputError('返回结果不完整或回执与原交易不符。');
      state.receipt = data.grant;
      state.pending = null;
      return data;
    } catch (error) {
      // A reversal explicitly resolves even a lost receipt. Other retry rejections cannot.
      const rejections = { INVOICE_CONFLICT: 409, INVALID_MEMBER_CODE: 400, INVALID_SALE_REFERENCE: 400, TEMPORARY_REFERENCE_NOT_ALLOWED: 400, INVALID_PURCHASE_QUANTITY: 400, INVALID_IDEMPOTENCY_KEY: 400, CUSTOMER_NOT_FOUND: 404, SALE_REFERENCE_EXISTS: 409, QUOTA_EXCEEDED: 409 };
      const reversed = error.code === 'GRANT_REVERSED' && error.status === 409;
      const rejected = !retryingUnknownOutcome && Object.hasOwn(rejections, error.code) && rejections[error.code] === error.status;
      if (generation === epoch && (reversed || rejected)) state.pending = null;
      throw error;
    } finally { if (generation === epoch) state.busy = false; }
  }
  return { state, current, isCurrent, login, logout, request, lookup, clearCustomer, grant, newPurchase };
}
