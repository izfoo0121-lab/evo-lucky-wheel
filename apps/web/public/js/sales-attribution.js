export const SALES_STORAGE_KEY = 'tgg_sales_visit';
export const SALES_TTL_MS = 24 * 60 * 60 * 1000;

export function normalizeSalesCode(value) {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return /^[A-Z0-9_-]{3,32}$/.test(code) ? code : '';
}

// An explicit empty/invalid parameter clears prior attribution. Storage is optional.
export function captureSalesAttribution(search, storage, now = Date.now()) {
  const params = new URLSearchParams(search);
  if (params.has('sales')) {
    const values = params.getAll('sales');
    const code = values.length === 1 ? normalizeSalesCode(values[0]) : '';
    try {
      if (code) storage?.setItem(SALES_STORAGE_KEY, JSON.stringify({ code, capturedAt: now }));
      else storage?.removeItem(SALES_STORAGE_KEY);
    } catch { /* Browsers may deny session storage. Keep this visit usable. */ }
    return code;
  }
  try {
    const saved = JSON.parse(storage?.getItem(SALES_STORAGE_KEY) || 'null');
    if (saved && normalizeSalesCode(saved.code) === saved.code && saved.code &&
        Number.isFinite(saved.capturedAt) && now >= saved.capturedAt && now - saved.capturedAt < SALES_TTL_MS) {
      return saved.code;
    }
    storage?.removeItem(SALES_STORAGE_KEY);
  } catch { /* Ignore malformed or inaccessible storage. */ }
  return '';
}

// Capture once, then check the original deadline without refreshing it on send.
export function createSalesVisit(search, storage, now = Date.now()) {
  const code = captureSalesAttribution(search, storage, now);
  let capturedAt = now;
  if (code && !new URLSearchParams(search).has('sales')) {
    try { capturedAt = JSON.parse(storage.getItem(SALES_STORAGE_KEY)).capturedAt; } catch { /* use memory */ }
  }
  return {
    getCode(at = Date.now()) {
      return at >= capturedAt && at - capturedAt < SALES_TTL_MS ? code : '';
    },
  };
}

// A failed resend must not destroy the still-valid challenge. Its phone is immutable.
export function createOtpLifecycle() {
  let challenge = null;
  return {
    async send(phone, request) {
      const response = await request();
      challenge = { challengeId: response.challengeId, phone };
      return response;
    },
    forPhone(phone) {
      if (!challenge) throw new Error('Sila minta kod pengesahan terlebih dahulu.');
      if (phone !== challenge.phone) throw new Error('Nombor telefon telah berubah. Minta kod baharu atau gunakan nombor asal untuk pengesahan.');
      return { ...challenge };
    },
  };
}
