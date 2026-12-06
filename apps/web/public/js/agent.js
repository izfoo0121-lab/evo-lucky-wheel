import { apiRequest, formatDateTime, formatMoneyCents } from './api.js';

const AGENT_TOKEN_KEY = 'tgg_agent_token';

const state = {
  token: localStorage.getItem(AGENT_TOKEN_KEY) || '',
  agent: null,
  currentCoupon: null,
  mediaStream: null,
  scanTimer: null,
};

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), 3200);
}

function setLoggedInUI(loggedIn) {
  document.getElementById('agentLoginCard').classList.toggle('hidden', loggedIn);
  document.getElementById('agentWorkspace').classList.toggle('hidden', !loggedIn);
  document.getElementById('agentLogoutBtn').classList.toggle('hidden', !loggedIn);
  if (loggedIn && state.agent) {
    document.getElementById('agentStoreName').textContent = state.agent.store_name || state.agent.storeName;
    document.getElementById('agentIdentity').textContent = `${state.agent.name} (${state.agent.agent_code || state.agent.agentCode})`;
  }
}

async function lookupCoupon(code) {
  const clean = (code || '').trim().toUpperCase();
  if (!clean) return showToast('Enter a coupon code');
  document.getElementById('couponCodeInput').value = clean;
  document.getElementById('redeemReceiptCard').classList.add('hidden');

  try {
    const { coupon } = await apiRequest(`/api/agent/coupons/${encodeURIComponent(clean)}`, {
      token: state.token,
    });
    state.currentCoupon = coupon;
    renderCouponPreview(coupon);
  } catch (err) {
    document.getElementById('couponDetailCard').classList.add('hidden');
    showToast(err.message);
  }
}

function renderCouponPreview(c) {
  const card = document.getElementById('couponDetailCard');
  card.classList.remove('hidden');
  document.getElementById('detailTitle').textContent = c.title;
  document.getElementById('detailCode').textContent = c.code;

  const badge = document.getElementById('detailStatusBadge');
  badge.textContent = c.status;
  badge.className = `badge ${
    c.status === 'ISSUED' ? 'badge-issued' : c.status === 'REDEEMED' ? 'badge-redeemed' : 'badge-danger'
  }`;

  const refNote = c.customer.hasReferrer
    ? 'Referrer linked (Level-1 commission triggers on redemption)'
    : 'No referrer linked';
  document.getElementById('detailCustomer').textContent = `Customer: ${c.customer.displayName} ${
    c.customer.maskedPhone || (c.customer.telegramUsername ? '@' + c.customer.telegramUsername : '')
  } • ${refNote}`;

  const discountDesc =
    c.discountBps > 0
      ? `${(c.discountBps / 100).toFixed(0)}% OFF`
      : `${formatMoneyCents(c.discountCents)} OFF`;
  document.getElementById('detailRules').textContent = `Discount: ${discountDesc} • Min spend: ${formatMoneyCents(
    c.minSpendCents
  )} • Expires: ${formatDateTime(c.expiresAt)}`;

  const canRedeem = c.status === 'ISSUED';
  document.getElementById('redeemForm').classList.toggle('hidden', !canRedeem);
  updateDiscountPreview();
}

function updateDiscountPreview() {
  const c = state.currentCoupon;
  const out = document.getElementById('netPayableText');
  if (!c) {
    out.textContent = '-';
    return;
  }
  const dollars = Number(document.getElementById('dealAmountInput').value);
  if (!Number.isFinite(dollars) || dollars <= 0) {
    out.textContent = '-';
    return;
  }
  const dealCents = Math.round(dollars * 100);
  if (dealCents < c.minSpendCents) {
    out.textContent = `Below min spend (${formatMoneyCents(c.minSpendCents)})`;
    return;
  }
  const disc =
    c.discountBps > 0 ? Math.floor((dealCents * c.discountBps) / 10000) : Math.min(dealCents, c.discountCents);
  const net = Math.max(0, dealCents - disc);
  out.textContent = `${formatMoneyCents(net)} (Discount: -${formatMoneyCents(disc)})`;
}

async function loadRecentRedemptions() {
  const list = document.getElementById('recentRedemptionsList');
  const { redemptions } = await apiRequest('/api/agent/redemptions', { token: state.token });
  if (!redemptions.length) {
    list.innerHTML = '<div class="muted">No redemptions recorded yet.</div>';
    return;
  }
  list.innerHTML = redemptions
    .map(
      (r) => `
      <div class="list-item">
        <div>
          <strong>${r.coupon_code}</strong> <span class="muted">• ${r.customer_name}</span>
          <div class="muted" style="font-size: 11px">${formatDateTime(r.created_at)}</div>
        </div>
        <div style="text-align: right">
          <strong>${formatMoneyCents(r.deal_amount_cents)}</strong>
          <div class="muted" style="font-size: 11px">Net ${formatMoneyCents(r.net_amount_cents)}</div>
        </div>
      </div>
    `
    )
    .join('');
}

async function startCameraScan() {
  const video = document.getElementById('qrVideo');
  const hint = document.getElementById('scannerHint');
  if (!('BarcodeDetector' in window)) {
    hint.textContent =
      'Browser BarcodeDetector is unavailable here; please enter or paste the coupon code below.';
    return showToast('Camera QR scan unsupported in this browser; use manual input');
  }
  try {
    state.mediaStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' },
    });
    video.srcObject = state.mediaStream;
    await video.play();
    video.classList.remove('hidden');
    document.getElementById('startScanBtn').classList.add('hidden');
    document.getElementById('stopScanBtn').classList.remove('hidden');
    hint.textContent = 'Point camera at customer voucher QR code...';

    const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
    state.scanTimer = setInterval(async () => {
      if (!state.mediaStream) return;
      try {
        const codes = await detector.detect(video);
        if (codes.length > 0 && codes[0].rawValue) {
          const raw = codes[0].rawValue.trim();
          stopCameraScan();
          // Support either raw code (TG-XXXX-XXXX) or URL (?code=TG-XXXX-XXXX)
          let extracted = raw;
          try {
            const url = new URL(raw);
            extracted = url.searchParams.get('code') || raw;
          } catch {}
          await lookupCoupon(extracted);
        }
      } catch {}
    }, 350);
  } catch (err) {
    hint.textContent = `Camera unavailable: ${err.message}`;
  }
}

function stopCameraScan() {
  clearInterval(state.scanTimer);
  state.scanTimer = null;
  if (state.mediaStream) {
    state.mediaStream.getTracks().forEach((t) => t.stop());
    state.mediaStream = null;
  }
  document.getElementById('qrVideo').classList.add('hidden');
  document.getElementById('startScanBtn').classList.remove('hidden');
  document.getElementById('stopScanBtn').classList.add('hidden');
}

async function init() {
  if (state.token) {
    try {
      const me = await apiRequest('/api/agent/me', { token: state.token });
      state.agent = me.agent;
      setLoggedInUI(true);
      await loadRecentRedemptions();
    } catch {
      state.token = '';
      localStorage.removeItem(AGENT_TOKEN_KEY);
      setLoggedInUI(false);
    }
  }

  const presetCode = new URLSearchParams(window.location.search).get('code');
  if (presetCode && state.token) {
    await lookupCoupon(presetCode);
  }

  document.getElementById('agentLoginBtn').addEventListener('click', async () => {
    try {
      const res = await apiRequest('/api/agent/login', {
        method: 'POST',
        body: {
          agentCode: document.getElementById('agentCodeInput').value.trim(),
          pin: document.getElementById('agentPinInput').value.trim(),
        },
      });
      state.token = res.token;
      state.agent = res.agent;
      localStorage.setItem(AGENT_TOKEN_KEY, res.token);
      setLoggedInUI(true);
      await loadRecentRedemptions();
      showToast('Agent signed in');
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('agentLogoutBtn').addEventListener('click', () => {
    stopCameraScan();
    state.token = '';
    state.agent = null;
    localStorage.removeItem(AGENT_TOKEN_KEY);
    setLoggedInUI(false);
  });

  document.getElementById('startScanBtn').addEventListener('click', startCameraScan);
  document.getElementById('stopScanBtn').addEventListener('click', stopCameraScan);
  document.getElementById('lookupCouponBtn').addEventListener('click', () => {
    lookupCoupon(document.getElementById('couponCodeInput').value);
  });
  document.getElementById('dealAmountInput').addEventListener('input', updateDiscountPreview);

  document.getElementById('confirmRedeemBtn').addEventListener('click', async () => {
    if (!state.currentCoupon) return;
    const dollars = Number(document.getElementById('dealAmountInput').value);
    const dealAmountCents = Math.round(dollars * 100);
    if (!Number.isFinite(dealAmountCents) || dealAmountCents <= 0) {
      return showToast('Enter a valid deal amount');
    }

    try {
      const res = await apiRequest('/api/agent/redeem', {
        method: 'POST',
        token: state.token,
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: {
          couponCode: state.currentCoupon.code,
          dealAmountCents,
          notes: document.getElementById('redeemNotesInput').value.trim() || undefined,
        },
      });

      const receiptCard = document.getElementById('redeemReceiptCard');
      receiptCard.classList.remove('hidden');
      const commInfo = res.commissions?.length
        ? res.commissions
            .map((c) => `Level-${c.level}: ${formatMoneyCents(c.commissionCents)} (${c.status})`)
            .join(', ')
        : 'None (customer has no referrer)';

      document.getElementById('redeemReceiptBody').innerHTML = `
        <div>Redemption ID: <code>${res.redemption.id}</code></div>
        <div>Deal Amount: <strong>${formatMoneyCents(res.redemption.dealAmountCents)}</strong></div>
        <div>Discount Applied: <strong>-${formatMoneyCents(res.redemption.discountAppliedCents)}</strong></div>
        <div>Net Paid: <strong>${formatMoneyCents(res.redemption.netAmountCents)}</strong></div>
        <div>Referral Commission Triggered: <strong>${commInfo}</strong></div>
      `;

      showToast('Redemption complete!');
      await Promise.all([lookupCoupon(state.currentCoupon.code), loadRecentRedemptions()]);
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('refreshRedemptionsBtn').addEventListener('click', () => {
    loadRecentRedemptions().catch((e) => showToast(e.message));
  });
}

init().catch((err) => {
  console.error(err);
  showToast(err.message || 'Agent console failed to initialize');
});
