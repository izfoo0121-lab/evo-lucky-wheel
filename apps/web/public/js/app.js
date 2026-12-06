import { apiRequest, formatDateTime, formatMoneyCents } from './api.js';
import { renderQrSvg } from './qr.js';
import { createTurnstileController } from './turnstile.js';
import { createSalesVisit, createOtpLifecycle } from './sales-attribution.js';

let salesStorage;
try { salesStorage = window.sessionStorage; } catch {}
const salesVisit = createSalesVisit(window.location.search, salesStorage);
let salesCode = salesVisit.getCode();
const otpLifecycle = createOtpLifecycle();

const STORAGE = {
  token: 'tgg_user_token',
  refCode: 'tgg_ref_code',
  guestFp: 'tgg_guest_fp',
  claimToken: 'tgg_guest_claim_token',
  claimTitle: 'tgg_guest_claim_title',
  shareTrackedKey: 'tgg_share_tracked_date',
};

const WHEEL_COLORS = ['#f59e0b', '#0ea5e9', '#10b981', '#8b5cf6', '#f43f5e', '#14b8a6'];

const state = {
  config: null,
  token: localStorage.getItem(STORAGE.token) || '',
  user: null,
  prizes: [],
  wheelAngle: 0,
  spinning: false,
  bindMode: false,
  turnstile: null,
};

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), 3200);
}

function getOrCreateGuestFp() {
  let fp = localStorage.getItem(STORAGE.guestFp);
  if (!fp) {
    fp = 'gfp_' + crypto.randomUUID().replace(/-/g, '');
    localStorage.setItem(STORAGE.guestFp, fp);
  }
  return fp;
}

function captureAttributionParams() {
  if (salesCode) {
    document.getElementById('salesBanner').classList.remove('hidden');
    document.getElementById('salesBannerCode').textContent = salesCode;
    document.getElementById('claimVerifyBtn').textContent = '验证手机号并领取';
    document.getElementById('wheelSubtitle').textContent = '欢迎通过销售员邀请参加活动。点击 Sign In，使用短信验证码完成手机号验证；也可先体验转盘。';
    document.getElementById('rewardsGuideTitle').textContent = '如何完成邀请注册';
    const steps = document.getElementById('rewardsGuideSteps');
    steps.replaceChildren();
    for (const text of [
      '1. 点击 Sign In，输入手机号并发送短信验证码。',
      '2. 完成手机号验证后，新用户将计入邀请销售员的有效注册；已有账号不重复计数。',
      '3. 抽奖及优惠券按各自活动规则处理，与销售员获客统计分开。',
    ]) { const item = document.createElement('div'); item.textContent = text; steps.append(item); }
  }
  if (!salesCode && new URLSearchParams(window.location.search).has('sales')) {
    const banner = document.getElementById('salesBanner');
    banner.classList.remove('hidden');
    banner.textContent = '销售员邀请代码无效，本次注册不会计入销售员。请向销售员索取正确链接。';
  }
  const params = new URLSearchParams(window.location.search);
  const ref = params.get('ref') || params.get('tgWebAppStartParam')?.replace(/^ref_/, '');
  const utm = params.get('utm_source') || 'link';
  if (ref) {
    const clean = ref.trim().toUpperCase();
    localStorage.setItem(STORAGE.refCode, clean);
    document.getElementById('refBanner').classList.remove('hidden');
    document.getElementById('refBannerCode').textContent = clean;

    const today = new Date().toISOString().slice(0, 10);
    const trackKey = `${clean}:${today}`;
    if (localStorage.getItem(STORAGE.shareTrackedKey) !== trackKey) {
      localStorage.setItem(STORAGE.shareTrackedKey, trackKey);
      apiRequest('/api/tasks/share-click', {
        method: 'POST',
        body: {
          refCode: clean,
          visitorFingerprint: getOrCreateGuestFp(),
          source: utm,
        },
      }).catch(() => {});
    }
  } else {
    const saved = localStorage.getItem(STORAGE.refCode);
    if (saved) {
      document.getElementById('refBanner').classList.remove('hidden');
      document.getElementById('refBannerCode').textContent = saved;
    }
  }
}

function drawWheel(angleRad = 0) {
  const canvas = document.getElementById('wheelCanvas');
  const ctx = canvas.getContext('2d');
  const size = canvas.width;
  const cx = size / 2;
  const cy = size / 2;
  const radius = cx - 12;

  ctx.clearRect(0, 0, size, size);
  const prizes = state.prizes;
  if (!prizes.length) return;

  const arc = (Math.PI * 2) / prizes.length;
  // Pointer is at -Math.PI / 2 (12 o'clock)
  for (let i = 0; i < prizes.length; i++) {
    const start = angleRad - Math.PI / 2 + i * arc;
    const end = start + arc;

    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, radius, start, end);
    ctx.closePath();
    ctx.fillStyle = WHEEL_COLORS[i % WHEEL_COLORS.length];
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#0b1020';
    ctx.stroke();

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(start + arc / 2);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#0b1020';
    ctx.font = 'bold 20px Inter, sans-serif';
    const label = prizes[i].title.length > 18 ? prizes[i].title.slice(0, 17) + '…' : prizes[i].title;
    ctx.fillText(label, radius - 26, 7);
    ctx.restore();
  }

  ctx.beginPath();
  ctx.arc(cx, cy, 34, 0, Math.PI * 2);
  ctx.fillStyle = '#0b1020';
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#fbbf24';
  ctx.stroke();
}

function animateWheelToIndex(targetIndex) {
  const n = state.prizes.length || 1;
  const arc = (Math.PI * 2) / n;
  // We want segment center (i + 0.5) * arc + wheelAngle === 0 mod 2pi
  const desiredMod = (Math.PI * 2 - ((targetIndex + 0.5) * arc) % (Math.PI * 2)) % (Math.PI * 2);
  const currentMod = ((state.wheelAngle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const delta = (desiredMod - currentMod + Math.PI * 2) % (Math.PI * 2);
  const finalAngle = state.wheelAngle + Math.PI * 2 * 5 + delta;

  const startAngle = state.wheelAngle;
  const startTime = performance.now();
  const duration = 2600;

  return new Promise((resolve) => {
    function frame(now) {
      const t = Math.min(1, (now - startTime) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      state.wheelAngle = startAngle + (finalAngle - startAngle) * eased;
      drawWheel(state.wheelAngle);
      if (t < 1) {
        requestAnimationFrame(frame);
      } else {
        state.wheelAngle = finalAngle % (Math.PI * 2);
        resolve();
      }
    }
    requestAnimationFrame(frame);
  });
}

function updatePendingClaimUI() {
  const token = localStorage.getItem(STORAGE.claimToken);
  const title = localStorage.getItem(STORAGE.claimTitle);
  const card = document.getElementById('pendingClaimCard');
  if (!state.user && token) {
    card.classList.remove('hidden');
    document.getElementById('pendingClaimText').textContent = `You won "${title || 'Store Voucher'}"! ${salesCode ? 'Verify your phone' : 'Verify your phone or Telegram'} within 30 mins to unlock the QR code.`;
  } else {
    card.classList.add('hidden');
  }
}

function updateHeaderUI() {
  const authBtn = document.getElementById('authActionBtn');
  const trialPill = document.getElementById('guestTrialPill');
  const ticketEl = document.getElementById('ticketCount');

  if (state.user) {
    authBtn.textContent = state.user.displayName;
    trialPill.textContent = 'Verified Account';
    trialPill.className = 'badge badge-issued';
    ticketEl.textContent = String(state.user.spinTickets);
  } else {
    authBtn.textContent = 'Sign In';
    trialPill.textContent = localStorage.getItem(STORAGE.claimToken)
      ? 'Reward Pending Verification'
      : 'Free Trial Spin Ready';
    trialPill.className = 'badge badge-pending';
    ticketEl.textContent = localStorage.getItem(STORAGE.claimToken) ? '0' : '1';
  }
  updatePendingClaimUI();
}

function refreshSalesVisit() {
  const currentCode = salesVisit.getCode();
  const changed = currentCode !== salesCode;
  if (salesCode && !currentCode) {
    document.getElementById('salesBanner').textContent = '销售员邀请已过期，请重新打开销售员的邀请链接后注册。';
    document.getElementById('claimVerifyBtn').textContent = 'Verify Phone / Telegram to Claim';
  }
  salesCode = currentCode;
  return changed;
}

function openAuthModal(bindMode = false) {
  refreshSalesVisit();
  state.bindMode = bindMode;
  document.getElementById('authModal').classList.remove('hidden');
  void state.turnstile?.init();
  const phoneOnly = Boolean(salesCode) && !bindMode;
  document.getElementById('tgLoginSection').classList.toggle('hidden', phoneOnly);
  document.getElementById('salesAuthHint').classList.toggle('hidden', !phoneOnly);
  if (phoneOnly) return;
  const isMockTg = state.config?.tgApiMode === 'mock';
  const mockBtn = document.getElementById('mockTgLoginBtn');
  if (isMockTg) {
    mockBtn.classList.remove('hidden');
    mockBtn.textContent = bindMode
      ? 'Local Mock: Bind Telegram Account'
      : 'Local Mock: Telegram 1-Click Login';
  } else {
    mockBtn.classList.add('hidden');
    renderLiveTelegramWidget();
  }
}

function closeAuthModal() {
  document.getElementById('authModal').classList.add('hidden');
  state.bindMode = false;
}

function renderLiveTelegramWidget() {
  const container = document.getElementById('tgWidgetContainer');
  if (container.childElementCount > 0 || !state.config?.tgBotUsername) return;
  window.onTelegramAuth = async (tgUser) => {
    try {
      if (state.bindMode && state.token) {
        const res = await apiRequest('/api/auth/telegram/bind', {
          method: 'POST',
          token: state.token,
          body: { widgetPayload: tgUser },
        });
        state.user = res.user;
        showToast('Telegram bound successfully!');
        closeAuthModal();
        await refreshAllSignedInData();
      } else {
        const res = await apiRequest('/api/auth/telegram/widget', {
          method: 'POST',
          body: {
            widgetPayload: tgUser,
            refCode: localStorage.getItem(STORAGE.refCode) || undefined,
            guestClaimToken: localStorage.getItem(STORAGE.claimToken) || undefined,
          },
        });
        await handleAuthSuccess(res);
      }
    } catch (err) {
      showToast(err.message);
    }
  };
  const s = document.createElement('script');
  s.async = true;
  s.src = 'https://telegram.org/js/telegram-widget.js?22';
  s.setAttribute('data-telegram-login', state.config.tgBotUsername);
  s.setAttribute('data-size', 'large');
  s.setAttribute('data-onauth', 'onTelegramAuth(user)');
  s.setAttribute('data-request-access', 'write');
  container.appendChild(s);
}

async function handleAuthSuccess(res) {
  state.token = res.token;
  state.user = res.user;
  localStorage.setItem(STORAGE.token, res.token);
  if (res.claimedReward) {
    localStorage.removeItem(STORAGE.claimToken);
    localStorage.removeItem(STORAGE.claimTitle);
    showToast(`Claimed: ${res.claimedReward.prize.title}!`);
    switchTab('coupons');
  } else {
    showToast(`Welcome, ${res.user.displayName}!`);
  }
  closeAuthModal();
  await refreshAllSignedInData();
}

async function handleSpinClick() {
  if (state.spinning) return;
  state.spinning = true;
  document.getElementById('spinBtn').disabled = true;

  try {
    if (!state.token) {
      const res = await apiRequest('/api/wheel/guest-spin', {
        method: 'POST',
        body: {
          guestFingerprint: getOrCreateGuestFp(),
          refCode: localStorage.getItem(STORAGE.refCode) || undefined,
          utmSource: new URLSearchParams(window.location.search).get('utm_source') || 'h5',
        },
      });
      const idx = Math.max(0, state.prizes.findIndex((p) => p.id === res.prize.id));
      await animateWheelToIndex(idx);
      localStorage.setItem(STORAGE.claimToken, res.claimToken);
      localStorage.setItem(STORAGE.claimTitle, res.prize.title);
      updateHeaderUI();
      showToast(`Won "${res.prize.title}"! Verify to claim.`);
      openAuthModal(false);
    } else {
      const res = await apiRequest('/api/wheel/spin', {
        method: 'POST',
        token: state.token,
        headers: { 'Idempotency-Key': crypto.randomUUID() },
      });
      const idx = Math.max(0, state.prizes.findIndex((p) => p.id === res.reward.prize.id));
      await animateWheelToIndex(idx);
      state.user.spinTickets = res.remainingTickets;
      updateHeaderUI();
      if (res.reward.coupon) {
        showToast(`Won ${res.reward.coupon.title} (${res.reward.coupon.code})!`);
      } else {
        showToast(`Won: ${res.reward.prize.title}!`);
      }
      await loadCoupons();
    }
  } catch (err) {
    if (err.code === 'GUEST_ALREADY_CLAIMED') {
      openAuthModal(false);
    }
    showToast(err.message);
  } finally {
    state.spinning = false;
    document.getElementById('spinBtn').disabled = false;
  }
}

async function loadCoupons() {
  const list = document.getElementById('couponsList');
  if (!state.token) {
    list.innerHTML = '<div class="muted">Sign in to view and present your store vouchers.</div>';
    return;
  }
  const { coupons } = await apiRequest('/api/wheel/coupons', { token: state.token });
  if (!coupons.length) {
    list.innerHTML = '<div class="muted">No vouchers yet. Spin the lucky wheel to win one!</div>';
    return;
  }
  list.innerHTML = coupons
    .map((c) => {
      const badgeClass =
        c.status === 'ISSUED' ? 'badge-issued' : c.status === 'REDEEMED' ? 'badge-redeemed' : 'badge-danger';
      const qrSvg = c.status === 'ISSUED' ? `<div class="qr-wrap">${renderQrSvg(c.code, 160)}</div>` : '';
      return `
        <div class="coupon-card">
          <div class="row" style="justify-content: space-between">
            <strong>${c.title}</strong>
            <span class="badge ${badgeClass}">${c.status}</span>
          </div>
          ${qrSvg}
          <div class="row" style="justify-content: space-between; font-size: 13px">
            <span>Code: <strong>${c.code}</strong></span>
            <span class="muted">Min spend: ${formatMoneyCents(c.min_spend_cents)}</span>
          </div>
          <div class="muted" style="font-size: 12px">
            Expires: ${formatDateTime(c.expires_at)}
          </div>
        </div>
      `;
    })
    .join('');
}

async function loadTasks() {
  if (!state.token) return;
  const data = await apiRequest('/api/tasks/overview', { token: state.token });
  state.user.spinTickets = data.spinTickets;
  updateHeaderUI();

  document.getElementById('checkinStatusText').textContent = data.checkin.doneToday
    ? `Checked in today! Streak: ${data.checkin.currentStreak} day(s)`
    : `Current streak: ${data.checkin.currentStreak} day(s)`;
  document.getElementById('checkinBtn').disabled = data.checkin.doneToday;
  document.getElementById('checkinBtn').textContent = data.checkin.doneToday ? 'Done Today' : 'Check In (+1)';

  document.getElementById('shareStatusText').textContent = data.shareTask.rewardedToday
    ? `Completed today (${data.shareTask.todayUniqueClicks}/${data.shareTask.targetClicks} clicks)`
    : `Today clicks: ${data.shareTask.todayUniqueClicks}/${data.shareTask.targetClicks}`;

  const tgBadge = document.getElementById('tgTaskBadge');
  const bindBtn = document.getElementById('bindTgBtn');
  const verifyBtn = document.getElementById('verifyChannelBtn');
  document.getElementById('joinChannelLink').href = data.tgChannelTask.channelUrl;

  if (data.tgChannelTask.verified) {
    tgBadge.textContent = 'Verified';
    tgBadge.className = 'badge badge-issued';
    verifyBtn.disabled = true;
    verifyBtn.textContent = 'Claimed';
  } else {
    tgBadge.textContent = data.tgChannelTask.telegramBound ? 'TG Bound' : 'Pending';
    verifyBtn.disabled = false;
  }

  if (data.tgChannelTask.telegramBound) {
    bindBtn.disabled = true;
    bindBtn.textContent = data.tgChannelTask.telegramUsername
      ? `@${data.tgChannelTask.telegramUsername}`
      : 'TG Bound';
  } else {
    bindBtn.disabled = false;
    bindBtn.textContent = 'Bind Telegram';
  }
}

async function loadWallet() {
  const ledgerEl = document.getElementById('ledgerList');
  if (!state.token) {
    ledgerEl.innerHTML = '<div class="muted">Sign in to track commissions and withdraw rewards.</div>';
    return;
  }
  const data = await apiRequest('/api/wallet', { token: state.token });
  document.getElementById('walletPending').textContent = formatMoneyCents(data.wallet.pending_cents);
  document.getElementById('walletAvailable').textContent = formatMoneyCents(data.wallet.available_cents);
  document.getElementById('walletWithdrawn').textContent = formatMoneyCents(data.wallet.withdrawn_cents);
  document.getElementById('statInvited').textContent = String(data.referralStats.invitedCount);
  document.getElementById('statRedeemed').textContent = String(data.referralStats.redeemedInviteesCount);

  if (!data.ledger.length) {
    ledgerEl.innerHTML = '<div class="muted">No commission ledger entries yet. Share your link — commissions accrue when friends redeem in-store!</div>';
    return;
  }
  ledgerEl.innerHTML = data.ledger
    .map((row) => {
      const sign = row.delta_cents >= 0 ? '+' : '';
      return `
        <div class="list-item">
          <div>
            <strong style="font-size: 13px">${row.entry_type}</strong>
            <div class="muted" style="font-size: 11px">${row.bucket} • ${formatDateTime(row.created_at)}</div>
          </div>
          <strong style="color: ${row.delta_cents >= 0 ? '#34d399' : '#fb7185'}">
            ${sign}${formatMoneyCents(row.delta_cents)}
          </strong>
        </div>
      `;
    })
    .join('');
}

async function refreshAllSignedInData() {
  updateHeaderUI();
  if (!state.token) return;
  await Promise.all([loadCoupons(), loadTasks(), loadWallet()]);
}

function switchTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('hidden', v.id !== `view-${tabName}`);
  });
}

async function init() {
  captureAttributionParams();

  const [cfg, prizesRes] = await Promise.all([
    apiRequest('/api/auth/config'),
    apiRequest('/api/wheel/prizes'),
  ]);
  state.config = cfg;
  const turnstile = createTurnstileController(cfg);
  state.turnstile = turnstile;
  state.prizes = prizesRes.prizes;
  drawWheel(0);

  // Telegram Mini App auto-login if running inside Telegram WebApp with initData
  const tgInitData = window.Telegram?.WebApp?.initData;
  if (tgInitData && !state.token && !salesCode) {
    try {
      window.Telegram.WebApp.ready();
      const res = await apiRequest('/api/auth/telegram/miniapp', {
        method: 'POST',
        body: {
          initData: tgInitData,
          refCode: localStorage.getItem(STORAGE.refCode) || undefined,
          guestClaimToken: localStorage.getItem(STORAGE.claimToken) || undefined,
        },
      });
      await handleAuthSuccess(res);
    } catch (err) {
      showToast(err.message);
    }
  } else if (state.token) {
    try {
      const me = await apiRequest('/api/auth/me', { token: state.token });
      state.user = me.user;
      await refreshAllSignedInData();
    } catch {
      state.token = '';
      state.user = null;
      localStorage.removeItem(STORAGE.token);
      updateHeaderUI();
    }
  } else {
    updateHeaderUI();
  }

  // Event listeners
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('spinBtn').addEventListener('click', handleSpinClick);
  document.getElementById('claimVerifyBtn').addEventListener('click', () => openAuthModal(false));
  document.getElementById('closeAuthModalBtn').addEventListener('click', closeAuthModal);
  document.getElementById('authActionBtn').addEventListener('click', () => {
    if (state.user) {
      if (confirm('Sign out of current account?')) {
        state.token = '';
        state.user = null;
        localStorage.removeItem(STORAGE.token);
        updateHeaderUI();
      }
    } else {
      openAuthModal(false);
    }
  });

  document.getElementById('sendOtpBtn').addEventListener('click', async () => {
    if (refreshSalesVisit()) openAuthModal(state.bindMode);
    let submitted = false;
    try {
      const phone = document.getElementById('otpPhoneInput').value.trim();
      const turnstileToken = turnstile.takeToken();
      submitted = true;
      const res = await otpLifecycle.send(phone, () => apiRequest('/api/auth/otp/send', {
        method: 'POST',
        body: { phone, turnstileToken, salesCode: salesCode || undefined },
      }));
      document.getElementById('otpCodeInput').value = '';
      const hint = document.getElementById('mockOtpHint');
      if (res.debugCode) {
        hint.textContent = `Local Debug OTP: ${res.debugCode}`;
        hint.classList.remove('hidden');
        document.getElementById('otpCodeInput').value = res.debugCode;
      } else {
        hint.classList.add('hidden');
      }
      showToast('Verification code sent!');
    } catch (err) {
      showToast(err.message);
    } finally {
      if (submitted) turnstile.finishSubmission();
    }
  });

  document.getElementById('verifyOtpBtn').addEventListener('click', async () => {
    try {
      const challenge = otpLifecycle.forPhone(document.getElementById('otpPhoneInput').value.trim());
      const res = await apiRequest('/api/auth/otp/verify', {
        method: 'POST',
        body: {
          challengeId: challenge.challengeId,
          phone: challenge.phone,
          code: document.getElementById('otpCodeInput').value.trim(),
          refCode: localStorage.getItem(STORAGE.refCode) || undefined,
          guestClaimToken: localStorage.getItem(STORAGE.claimToken) || undefined,
        },
      });
      await handleAuthSuccess(res);
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('mockTgLoginBtn').addEventListener('click', async () => {
    try {
      const mockId = prompt('Enter mock Telegram User ID (e.g. 777001):', '777001');
      if (!mockId) return;
      if (state.bindMode && state.token) {
        const res = await apiRequest('/api/auth/telegram/bind', {
          method: 'POST',
          token: state.token,
          body: { mockUserId: mockId, mockUsername: `tg_${mockId}` },
        });
        state.user = res.user;
        showToast('Mock Telegram bound!');
        closeAuthModal();
        await refreshAllSignedInData();
      } else {
        const res = await apiRequest('/api/auth/telegram/miniapp', {
          method: 'POST',
          body: {
            mockUserId: mockId,
            mockUsername: `tg_${mockId}`,
            refCode: localStorage.getItem(STORAGE.refCode) || undefined,
            guestClaimToken: localStorage.getItem(STORAGE.claimToken) || undefined,
          },
        });
        await handleAuthSuccess(res);
      }
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('refreshCouponsBtn').addEventListener('click', () => loadCoupons().catch((e) => showToast(e.message)));

  document.getElementById('checkinBtn').addEventListener('click', async () => {
    if (!state.token) return openAuthModal(false);
    try {
      const res = await apiRequest('/api/tasks/checkin', { method: 'POST', token: state.token });
      showToast(`Checked in! Streak: ${res.streak}, +${res.rewardTickets} ticket`);
      await loadTasks();
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('copyShareBtn').addEventListener('click', async () => {
    if (!state.user) return openAuthModal(false);
    const url = `${window.location.origin}/?ref=${encodeURIComponent(state.user.referralCode)}&utm_source=share`;
    await navigator.clipboard?.writeText(url).catch(() => {});
    showToast(`Copied invite link: ${url}`);
  });

  document.getElementById('bindTgBtn').addEventListener('click', () => {
    if (!state.token) return openAuthModal(false);
    openAuthModal(true);
  });

  document.getElementById('verifyChannelBtn').addEventListener('click', async () => {
    if (!state.token) return openAuthModal(false);
    try {
      const res = await apiRequest('/api/tasks/tg-channel/verify', {
        method: 'POST',
        token: state.token,
      });
      showToast(
        res.alreadyRewarded
          ? 'Channel membership already verified!'
          : `Verified! +${res.rewardTicketsGranted} spin tickets`
      );
      await loadTasks();
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('withdrawBtn').addEventListener('click', async () => {
    if (!state.token) return openAuthModal(false);
    try {
      const dollars = Number(document.getElementById('withdrawAmount').value);
      const amountCents = Math.round(dollars * 100);
      await apiRequest('/api/wallet/withdraw', {
        method: 'POST',
        token: state.token,
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: {
          amountCents,
          payoutChannel: document.getElementById('withdrawChannel').value,
          payoutAccount: document.getElementById('withdrawAccount').value.trim(),
        },
      });
      showToast('Withdrawal request submitted!');
      await loadWallet();
    } catch (err) {
      showToast(err.message);
    }
  });
}

init().catch((err) => {
  console.error(err);
  showToast(err.message || 'Initialization failed');
});
