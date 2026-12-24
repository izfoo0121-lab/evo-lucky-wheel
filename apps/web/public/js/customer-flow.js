// Menu links only choose a screen. Keep the destination through failed sign-ins,
// then consume it so it cannot redirect a different member on this page.
export function createClubEntry(params) {
  const views = params.getAll('view');
  let view = views.length === 1 && ['wheel', 'member', 'vouchers'].includes(views[0]) ? views[0] : null;
  return (flow, { afterLogin = false, claiming = false } = {}) => {
    const { complete, token, pending, user } = flow.state;
    if (!complete || !token || !user || pending) {
      let hint = '';
      if (!pending && view === 'vouchers') hint = 'Log masuk untuk melihat baucar anda.';
      if (!pending && view === 'member') hint = 'Log masuk untuk melihat akaun ahli anda.';
      return { screen: 'wheel', hint };
    }
    const destination = view;
    view = null;
    if (!destination) return { screen: afterLogin || !flow.hasUnresolvedSpin() ? 'success' : 'wheel' };
    if (claiming || user.pendingGuestReward) return { screen: 'success' };
    if (flow.hasUnresolvedSpin()) return { screen: 'wheel' };
    return { screen: destination === 'member' ? 'success' : destination };
  };
}

export function memberTitle(action, response) {
  switch (action) {
    case 'otp': return response?.isNewMember ? 'Pendaftaran berjaya' : 'Selamat kembali!';
    case 'login': return 'Selamat kembali!';
    case 'bind': return 'Akaun Telegram berjaya dipautkan!';
    case 'recover': return 'Hadiah berjaya dituntut!';
    default: return 'Keahlian EVO Club';
  }
}

export function memberPool(user, pools) {
  if (user?.purchaseTickets && pools.purchase[0]?.purchaseFirst) return 'purchase';
  if (!user || (user.introAvailable && pools.welcome.length)) return 'welcome';
  if (user.purchaseTickets && pools.purchase.length) return 'purchase';
  if (user.legacyTickets && pools.legacy.length) return 'legacy';
  return user.introAvailable ? 'welcome' : user.legacyTickets ? 'legacy' : 'purchase';
}

export function prizeLabel(prize, index = -1) {
  if (prize?.pool === 'LEGACY' && prize.discountCents > 0) return prize.title || 'Baucar terdahulu';
  if (prize?.discountCents > 0) return 'RM ' + (prize.discountCents / 100).toFixed(2);
  if (prize?.discountBps > 0) return (prize.discountBps / 100) + '%';
  if (prize?.prizeType === 'TICKET_BONUS') return 'Putaran bonus';
  if (prize?.prizeType === 'NONE') return 'Terima kasih';
  return index >= 0 ? `Hadiah ${index + 1}` : 'Hadiah';
}

export function wheelTarget(current, index, count) {
  const circle = Math.PI * 2;
  const target = (circle - (index + .5) * circle / count) % circle;
  return current + circle * 5 + (target - current % circle + circle) % circle;
}

export async function loadCustomerSetup(api) {
  const [auth, wheel] = await Promise.allSettled([
    api('/api/auth/config'), api('/api/wheel/prizes'),
  ]);
  if (auth.status === 'rejected') throw auth.reason;
  const prizes = wheel.status === 'fulfilled' && Array.isArray(wheel.value.prizes) ? wheel.value.prizes : [];
  return {
    config: auth.value,
    legacyPrizes: wheel.status === 'fulfilled' ? wheel.value.legacyPrizes ?? [] : [],
    purchasePrizes: wheel.status === 'fulfilled' ? wheel.value.purchasePrizes ?? [] : [],
    prizes,
    wheelError: wheel.status === 'rejected' ? wheel.reason : prizes.length ? null : new Error('Roda belum dibuka.'),
  };
}

// Only OTP verification may claim the pending trial.
export function miniAppTrialStorage(session) {
  // Keep trial state across refreshes in this tab. Never reuse a stored login.
  const allowed = key => key.startsWith('tgg_guest_') || key.startsWith('club_spin:');
  return {
    getItem: key => allowed(key) ? session?.getItem('club:' + key) : null,
    setItem: (key, value) => { if (allowed(key)) session?.setItem('club:' + key, value); },
    removeItem: key => session?.removeItem('club:' + key),
  };
}

export function createCustomerFlow({ api, storage }) {
  const read = (key) => { try { return storage?.getItem(key) || ''; } catch { return ''; } };
  const write = (key, value) => { try { if (value) storage?.setItem(key, value); else storage?.removeItem(key); } catch { /* Continue in memory when storage is unavailable. */ } };
  const state = { token: read('tgg_user_token'), user: null, complete: false, pending: null, trialExpired: false };
  let epoch = 0;
  let refreshSequence = 0;
  const spinSlot = () => 'club_spin:' + state.user.id;
  let pendingSpinKey = '';
  function recoveryKey() {
    return state.user ? pendingSpinKey || read(spinSlot()) : '';
  }
  function expireTrial() {
    if (!state.pending?.expiresAt || Date.now() < state.pending.expiresAt * 1000) return false;
    clearPending();
    state.trialExpired = true;
    return true;
  }
  function clearPending() {
    state.pending = null;
    for (const key of ['tgg_guest_claim_token', 'tgg_guest_claim_prize', 'tgg_guest_claim_title', 'tgg_guest_sales', 'tgg_guest_expiry']) write(key, '');
  }
  if (state.token) clearPending();
  else if (read('tgg_guest_claim_token')) {
    let prize = null;
    try { prize = JSON.parse(read('tgg_guest_claim_prize')); } catch { /* Legacy title is intentionally not displayed. */ }
    state.pending = { salesCode: read('tgg_guest_sales'), claimToken: read('tgg_guest_claim_token'),
      expiresAt: Number(read('tgg_guest_expiry')), prize };
    expireTrial();
  }
  function signOut() {
    epoch++; pendingSpinKey = ''; state.trialExpired = false;
    state.token = ''; state.user = null; state.complete = false;
    write('tgg_user_token', ''); clearPending();
  }
  return {
    state,
    signOut,
    expireTrial,
    hasUnresolvedSpin: () => Boolean(recoveryKey()),
    salesCode(visit) {
      expireTrial();
      // Viewing an already delivered result is not another acquisition.
      if (state.pending?.claimed) return '';
      return state.pending?.salesCode || visit.getCode();
    },
    async restore() {
      // A lost OTP response can leave a completed claim in either browser cache.
      if (state.pending) {
        const trial = state.pending;
        const result = await api('/api/wheel/guest-status', { method: 'POST', body: { claimToken: trial.claimToken } });
        if (state.pending !== trial) return;
        if (result.claimed) {
          // Keep only the opaque reference until the phone owner signs in.
          state.pending = { claimed: true, claimToken: trial.claimToken, prize: null, salesCode: '', expiresAt: 0 };
          for (const key of ['tgg_guest_claim_prize', 'tgg_guest_claim_title', 'tgg_guest_sales', 'tgg_guest_expiry']) write(key, '');
          state.trialExpired = false;
          return;
        }
        if (result.salesCode !== undefined) {
          trial.salesCode = result.salesCode || '';
          write('tgg_guest_sales', trial.salesCode);
        }
        trial.expiresAt = result.expiresAt || 1;
        write('tgg_guest_expiry', String(trial.expiresAt));
      }
      expireTrial();
      if (!state.token) return;
      const version = epoch;
      const sequence = ++refreshSequence;
      try {
        const response = await api('/api/auth/me', { token: state.token });
        if (version !== epoch || sequence !== refreshSequence) return;
        state.user = response.user;
        state.complete = Boolean(response.user?.phoneE164);
      } catch (error) {
        if (version !== epoch || sequence !== refreshSequence) return;
        if (error.status === 401 || error.status === 404) signOut();
        else throw error;
      }
    },
    async verify(challenge, code) {
      expireTrial();
      const version = epoch;
      // The server may commit while the browser is offline. A local timer cannot
      // decide expiry until the request is rejected or the claim is checked again.
      const trial = state.pending;
      const deadline = trial?.expiresAt;
      if (deadline) {
        trial.expiresAt = 0;
        write('tgg_guest_expiry', '');
      }
      let response;
      try {
        response = await api('/api/auth/otp/verify', { method: 'POST', body: {
          challengeId: challenge.challengeId, phone: challenge.phone, code,
          guestClaimToken: trial?.claimToken || undefined,
        } });
      } catch (error) {
        if (trial && state.pending === trial && !trial.claimed) {
          if (deadline && error.status >= 400 && error.status < 500 &&
              !['OTP_ALREADY_USED', 'OTP_CONCURRENT_USE'].includes(error.code)) {
            trial.expiresAt = deadline;
            write('tgg_guest_expiry', String(deadline));
          } else {
            trial.uncertain = true;
          }
        }
        throw error;
      }
      if (version !== epoch) return null;
      state.token = response.token; state.user = response.user;
      state.complete = Boolean(response.user?.phoneE164);
      write('tgg_user_token', response.token);
      // A successful auth response has processed the claim, including expired/already-used claims.
      clearPending(); state.trialExpired = false; epoch++; pendingSpinKey = '';
      return response;
    },
    async telegram(initData, bind) {
      expireTrial();
      if (!initData || state.pending || (bind ? !state.complete : state.token)) {
        throw new Error('Sahkan nombor telefon di halaman ini dahulu.');
      }
      const version = epoch;
      const response = await api('/api/auth/telegram/' + (bind ? 'bind' : 'miniapp'), {
        method: 'POST', token: state.token || undefined, body: { initData },
      });
      if (version !== epoch) return;
      if (!response.user?.phoneE164 || (bind && response.user.id !== state.user.id)) {
        throw new Error('Butiran ahli tidak sepadan.');
      }
      epoch++; refreshSequence++;
      if (!bind) state.token = response.token;
      state.user = response.user;
      state.trialExpired = false;
      state.complete = true;
    },
    async recoverGuest() {
      if (!state.user?.pendingGuestReward) return null;
      const version = epoch;
      const response = await api('/api/wheel/recover-guest', { method: 'POST', token: state.token });
      if (version !== epoch || response.user.id !== state.user.id) return null;
      refreshSequence++;
      state.user = response.user;
      state.trialExpired = false;
      return response.claimedReward;
    },
    async spin(fingerprint, salesCode = '', preview) {
      const version = epoch;
      expireTrial();
      const token = state.token;
      if (token && !state.user) throw new Error('Muat semula akaun dahulu.');
      if (!token && state.pending) throw new Error('Sahkan nombor telefon untuk melengkapkan putaran ini.');
      refreshSequence++;
      let response;
      if (token) {
        if (state.user.pendingGuestReward) throw new Error('Tuntut hadiah percubaan dahulu.');
        const slot = spinSlot();
        const key = recoveryKey() || crypto.randomUUID();
        write(slot, key);
        // Storage may reject writes silently. Do not spend a ticket without a durable retry key.
        if (read(slot) !== key) throw new Error('Putaran tidak dapat disimpan. Baki putaran tidak ditolak. Benarkan storan pelayar atau kosongkan ruang dan cuba lagi.');
        pendingSpinKey = key;
        const finish = () => {
          if (read(slot) === key) write(slot, '');
          if (pendingSpinKey === key) pendingSpinKey = '';
        };
        try {
          response = await api('/api/wheel/spin', { method: 'POST', token, body:{ preview }, headers: { 'Idempotency-Key': key } });
        } catch (error) {
          // Keep uncertain requests through timeouts, logout, and page reload.
          if (['NO_SPIN_TICKETS', 'IDEMPOTENCY_CONFLICT', 'NO_PRIZES_AVAILABLE', 'WHEEL_CHANGED'].includes(error.code)) finish();
          throw error;
        }
        if (version !== epoch) return null;
        refreshSequence++;
        state.trialExpired = false;
        state.user.spinTickets = response.remainingTickets;
        state.user.introAvailable = response.introAvailable ?? false;
        state.user.purchaseTickets = response.purchaseTickets ?? 0;
        state.user.legacyTickets = response.legacyTickets ?? 0;
        finish();
      } else {
        response = await api('/api/wheel/guest-spin', { method: 'POST', body: { preview, guestFingerprint: fingerprint, salesCode: salesCode || undefined, utmSource: 'h5' } });
        if (version !== epoch) return null;
        state.trialExpired = false;
        write('tgg_guest_expiry', String(response.expiresAt || ''));
        const { id, code, prizeType, discountCents, discountBps } = response.prize;
        if (response.salesCode !== undefined) salesCode = response.salesCode || '';
        write('tgg_guest_sales', salesCode);
        state.pending = { salesCode, expiresAt: response.expiresAt, claimToken: response.claimToken, prize: { id, code, prizeType, discountCents, discountBps } };
        write('tgg_guest_claim_token', response.claimToken);
        write('tgg_guest_claim_prize', JSON.stringify(state.pending.prize));
      }
      return token ? response.reward.prize : response.prize;
    },
  };
}
