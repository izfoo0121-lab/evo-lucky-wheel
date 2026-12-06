export function prizeLabel(prize, index = -1) {
  if (prize?.prizeType === 'TICKET_BONUS') return '额外抽奖机会';
  if (prize?.prizeType === 'NONE') return '谢谢参与';
  return index >= 0 ? `幸运奖 ${index + 1}` : '幸运奖';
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
    prizes,
    wheelError: wheel.status === 'rejected' ? wheel.reason : prizes.length ? null : new Error('转盘暂未开放。'),
  };
}

// Only phone authentication and wheel APIs belong to this customer journey.
export function createCustomerFlow({ api, storage }) {
  const read = (key) => { try { return storage?.getItem(key) || ''; } catch { return ''; } };
  const write = (key, value) => { try { if (value) storage?.setItem(key, value); else storage?.removeItem(key); } catch { /* Continue in memory when storage is unavailable. */ } };
  const state = { token: read('tgg_user_token'), user: null, complete: false, pending: null };
  let epoch = 0;
  let refreshSequence = 0;
  let pendingSpinKey = '';
  function clearPending() {
    state.pending = null;
    for (const key of ['tgg_guest_claim_token', 'tgg_guest_claim_prize', 'tgg_guest_claim_title']) write(key, '');
  }
  if (state.token) clearPending();
  else if (read('tgg_guest_claim_token')) {
    let prize = null;
    try { prize = JSON.parse(read('tgg_guest_claim_prize')); } catch { /* Legacy title is intentionally not displayed. */ }
    state.pending = { claimToken: read('tgg_guest_claim_token'), prize };
  }
  function signOut() {
    epoch++; pendingSpinKey = '';
    state.token = ''; state.user = null; state.complete = false;
    write('tgg_user_token', ''); clearPending();
  }
  return {
    state,
    signOut,
    async restore() {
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
      const version = epoch;
      const response = await api('/api/auth/otp/verify', { method: 'POST', body: {
        challengeId: challenge.challengeId, phone: challenge.phone, code,
        guestClaimToken: state.pending?.claimToken || undefined,
      } });
      if (version !== epoch) return null;
      state.token = response.token; state.user = response.user;
      state.complete = Boolean(response.user?.phoneE164);
      write('tgg_user_token', response.token);
      // A successful auth response has processed the claim, including expired/already-used claims.
      clearPending(); epoch++; pendingSpinKey = '';
      return response;
    },
    async spin(fingerprint) {
      const version = epoch;
      const token = state.token;
      if (token && !state.user) throw new Error('请先重试加载账号。');
      if (!token && state.pending) throw new Error('请先验证手机号，完成本次抽奖。');
      refreshSequence++;
      if (token && !pendingSpinKey) pendingSpinKey = crypto.randomUUID();
      const response = token
        ? await api('/api/wheel/spin', { method: 'POST', token, headers: { 'Idempotency-Key': pendingSpinKey } })
        : await api('/api/wheel/guest-spin', { method: 'POST', body: { guestFingerprint: fingerprint, utmSource: 'h5' } });
      if (version !== epoch) return null;
      if (token) { refreshSequence++; state.user.spinTickets = response.remainingTickets; pendingSpinKey = ''; }
      else {
        const { id, code, prizeType } = response.prize;
        state.pending = { claimToken: response.claimToken, prize: { id, code, prizeType } };
        write('tgg_guest_claim_token', response.claimToken);
        write('tgg_guest_claim_prize', JSON.stringify(state.pending.prize));
      }
      return token ? response.reward.prize : response.prize;
    },
  };
}
