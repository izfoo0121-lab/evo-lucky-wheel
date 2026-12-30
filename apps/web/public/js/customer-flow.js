// Menu links only choose a screen. Keep the destination through failed sign-ins,
// then consume it so it cannot redirect a different member on this page.
export function createClubEntry(params) {
  const views = params.getAll('view');
  let view = views.length === 1 && ['wheel', 'member', 'vouchers'].includes(views[0]) ? views[0] : null;
  return (flow, { afterLogin = false, claiming = false, autoLogin = false } = {}) => {
    const { complete, token, pending, user } = flow.state;
    if (!complete || !token || !user || pending) {
      let hint = '';
      if (!pending && view === 'vouchers') hint = 'Log masuk untuk melihat baucar anda.';
      if (!pending && view === 'member') hint = 'Log masuk untuk melihat akaun ahli anda.';
      return { screen: 'wheel', hint };
    }
    const destination = view || (autoLogin ? 'wheel' : null);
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

export function memberPool(user, pools, preferPurchase = false) {
  if (user?.purchaseTickets && pools.purchase.length && (preferPurchase || pools.purchase[0].purchaseFirst)) return 'purchase';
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
    guestRevision: wheel.status === 'fulfilled' ? wheel.value.guestRevision : undefined,
    guestPaused: wheel.status === 'fulfilled' ? wheel.value.guestPaused : undefined,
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

// Old tabs remove their own trial keys when their local timer fires. Keep
// new trials outside that namespace. Existing v1 trials stay in place so
// they remain recoverable even if storage is full. Login, member retry keys
// and the shared browser fingerprint are intentionally unchanged.
export function trialStorageV2(storage) {
  const token = 'tgg_guest_claim_token';
  const modern = key => key.replace('tgg_guest_', 'tgg_guest_v2_');
  const details = ['tgg_guest_expiry','tgg_guest_sales','tgg_guest_claim_title','tgg_guest_claim_prize'];
  // Once a page has seen v2, clearing that reference must never make it
  // adopt a legacy tab's identity on the very next read.
  let modernSeen = false;
  function slot(key) {
    if (!key.startsWith('tgg_guest_') || key === 'tgg_guest_fp') return key;
    if (storage?.getItem(modern(token))) modernSeen = true;
    if (!modernSeen && storage?.getItem(token)) return key;
    return modern(key);
  }
  function forgetCopy(ref) {
    if (!ref || storage?.getItem(token) !== ref) return;
    for (const key of details) storage.removeItem(key);
    if (storage.getItem(token) === ref) storage.removeItem(token);
  }
  return {
    ownsV2Trial: value => storage?.getItem(modern(token)) === value,
    installTrial(value, previous) {
      // The previous condition was resolved by a complete success response.
      // Do not pair a new reference with an old 'd' marker or old details.
      const prior = storage?.getItem(modern(token));
      if (prior && prior !== previous) return false;
      const expiry = modern('tgg_guest_expiry');
      const marker = storage?.getItem(expiry);
      try {
        for (const key of details) {
          const target = modern(key);
          if (storage?.getItem(target) != null) storage.removeItem(target);
          if (storage?.getItem(target) != null) return false;
        }
        storage?.setItem(modern(token), value);
        if (storage?.getItem(modern(token)) !== value) return false;
        modernSeen = true;
        forgetCopy(previous);
        return true;
      } finally {
        if (prior && marker != null && storage?.getItem(modern(token)) === prior) storage.setItem(expiry, marker);
      }
    },
    getItem: key => storage?.getItem(slot(key)),
    setItem: (key, value) => storage?.setItem(slot(key), value),
    removeItem(key) {
      const target = slot(key);
      if (key === token && target !== token) forgetCopy(storage?.getItem(target));
      storage?.removeItem(target);
    },
  };
}

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
function updateRequired() {
  return Object.assign(new Error('GUEST_CLIENT_UPDATE_REQUIRED'), { code:'GUEST_CLIENT_UPDATE_REQUIRED' });
}
const hasPrize = reward => nonempty(reward?.prize?.id);
function requireResponse(valid) {
  if (!valid) throw new Error('Sambungan gagal. Semak internet anda dan cuba lagi.');
}

function validBalance(total, { introAvailable, purchaseTickets, legacyTickets }, reserved = false) {
  // A pending guest claim reserves the welcome ticket, which is excluded from spinTickets.
  return typeof introAvailable === 'boolean' && (!reserved || introAvailable)
    && [total, purchaseTickets, legacyTickets].every(n => Number.isSafeInteger(n) && n >= 0)
    && total === Number(introAvailable && !reserved) + purchaseTickets + legacyTickets;
}

function validProfile(user) {
  return nonempty(user?.id) && (user.phoneE164 === null || nonempty(user.phoneE164))
    && typeof user.pendingGuestReward === 'boolean'
    && validBalance(user.spinTickets, user, user.pendingGuestReward);
}

// Only an unambiguous terminal reply may retire the reference or its sales data.
function guestStatus(result) {
  requireResponse(result && typeof result === 'object' && !Array.isArray(result));
  const keys = Object.keys(result);
  if (keys.length === 1 && result.claimed === true) return 'claimed';
  if (keys.length === 1 && result.uncertain === true) return 'uncertain';
  if (result.elapsed === true && result.expiresAt === null && result.salesCode === null && keys.length === 3) return 'elapsed';
  const deadline = Number.isSafeInteger(result.expiresAt) && result.expiresAt > 0;
  if (result.reserved === true && deadline && result.salesCode === null && keys.length === 3) return 'reserved';
  requireResponse(keys.every(key => key === 'expiresAt' || key === 'salesCode'));
  if (result.expiresAt === null && result.salesCode == null) return 'expired';
  requireResponse(deadline && (result.salesCode == null || nonempty(result.salesCode)));
  return 'pending';
}

export function createCustomerFlow({ api, storage, miniApp = false }) {
  const raw = key => { try { return storage?.getItem(key) ?? null; } catch { return null; } };
  const read = key => raw(key) || '';
  // H5 reuses the existing slot even at quota. Missing means legacy, '' is a
  // single verification, '0' means another attempt may also be outstanding.
  const expiryKey = 'tgg_guest_expiry';
  const overlapping = '0';
  // Distinguish a retired invitation from a missing legacy deadline even if
  // a frozen tab missed all intervening storage events.
  const retired = 'x';
  const deadlineOnly = 'd';
  let expiredReference = '';
  const readInterrupted = '?';
  const suspended = value => value === '' || value === overlapping;
  const shared = new Map(['tgg_user_token', 'tgg_guest_claim_token', expiryKey].map(key => [key, raw(key)]));
  function write(key, value, keepEmpty = false) {
    const next = (value || keepEmpty) ? value : null;
    try {
      if (next !== null) storage?.setItem(key, next);
      else storage?.removeItem(key);
      if (shared.has(key) && raw(key) === next) shared.set(key, next);
    } catch { /* Continue in memory when storage is unavailable. */ }
  }
  const state = {
    token: shared.get('tgg_user_token') || '', user: null, complete: false, pending: null, elapsed: null, trialExpired: false,
    guestAllowed: !miniApp, preferPurchase: false,
  };
  let epoch = 0;
  let refreshSequence = 0;
  let statusSequence = 0;
  let readingStatus = 0;
  let verifying = 0;
  let detached = false;
  const spinSlot = () => 'club_spin:' + state.user.id;
  let pendingSpinKey = '';
  function recoveryKey() {
    return state.user ? pendingSpinKey || read(spinSlot()) : '';
  }
  function expireTrial() {
    if (readingStatus && readingStatus === statusSequence) return false;
    if (!state.pending?.expiresAt || !sessionCurrent() || Date.now() < state.pending.expiresAt * 1000) return false;
    retireDeadline();
    state.trialExpired = true;
    return true;
  }
  function retireDeadline() {
    const ref = state.pending?.claimToken;
    // An old tab can have its own copy of an active result and submit OTP
    // without touching our timer. Retire the invitation normally, but keep
    // the v2 reference solely as a condition for the next guest admission.
    let protectedRef = false;
    try { protectedRef = ref && storage?.ownsV2Trial?.(ref); } catch { /* keep the in-memory condition */ }
    if (!protectedRef) {
      clearPending();
      if (ref && storage?.ownsV2Trial) expiredReference = ref;
      return;
    }
    expiredReference = ref;
    state.pending = state.elapsed = null;
    for (const key of ['tgg_guest_claim_prize', 'tgg_guest_claim_title', 'tgg_guest_sales']) write(key, '');
    // Replace the old timestamp in place, including at quota. If rejected,
    // its original numeric deadline still triggers this check on next load.
    write(expiryKey, deadlineOnly);
  }
  function removeDeadline(keepReference = false) {
    if (keepReference && !miniApp) {
      write(expiryKey, retired);
      if (raw(expiryKey) === retired) return;
    }
    write(expiryKey, '');
    if (raw(expiryKey) !== null) write(expiryKey, keepReference ? retired : readInterrupted);
  }
  function clearTrialDetails(keepReference = false) {
    for (const key of ['tgg_guest_claim_prize', 'tgg_guest_claim_title', 'tgg_guest_sales']) write(key, '');
    removeDeadline(keepReference);
  }
  function clearPending() {
    expiredReference = '';
    state.pending = state.elapsed = null;
    // The token identifies which generation owns these details.
    clearTrialDetails();
    write('tgg_guest_claim_token', '');
  }
  function holdReference(trial, status) {
    state.pending = { [status]:true, ownerOnly:true, claimToken:trial.claimToken, prize:null, salesCode:'', expiresAt:0 };
  }
  function suspendUnknown(trial) {
    if (trial.uncertain || trial.ownerOnly) return;
    // A failed read has no side effects. A later valid pending reply may
    // resume this timer, unlike one suspended by an OTP write.
    trial.uncertain = true;
    trial.readFailed = true;
    trial.expiresAt = 0;
    // Keep interrupted reads distinct from a failed retirement write that
    // falls back to deletion. Frozen tabs may miss every event in between.
    if (!suspended(raw(expiryKey))) {
      write(expiryKey, readInterrupted);
      if (raw(expiryKey) !== readInterrupted) removeDeadline();
    }
  }
  if (state.token) clearPending();
  else if (shared.get('tgg_guest_claim_token') && shared.get(expiryKey) === deadlineOnly) {
    expiredReference = shared.get('tgg_guest_claim_token');
    state.trialExpired = true;
  } else if (shared.get('tgg_guest_claim_token')) {
    let prize = null;
    try { prize = JSON.parse(read('tgg_guest_claim_prize')); } catch { /* Legacy title is intentionally not displayed. */ }
    state.pending = { salesCode: read('tgg_guest_sales'), claimToken: shared.get('tgg_guest_claim_token'),
      expiresAt: Number(shared.get(expiryKey)) || 0, prize };
    if (!miniApp && suspended(shared.get(expiryKey))) state.pending.uncertain = true;
    if (!miniApp && shared.get(expiryKey) === readInterrupted) {
      state.pending.uncertain = true;
      state.pending.readFailed = true;
    }
    if (!miniApp && shared.get(expiryKey) === retired) holdReference(state.pending, 'uncertain');
    expireTrial();
  }
  function forgetSession() {
    epoch++; pendingSpinKey = ''; expiredReference = ''; state.trialExpired = false;
    if (miniApp) state.guestAllowed = false;
    state.preferPurchase = false;
    state.token = ''; state.user = null; state.complete = false; state.pending = state.elapsed = null;
  }
  function sessionCurrent() {
    if (miniApp) return true;
    if (detached) return false;
    for (const [key, value] of shared) {
      // OTP in another tab suspends the same claim's deadline. Retire the old
      // timer and any outstanding status read before either can expire the claim.
      const current = raw(key);
      if (current === value) continue;
      // Another attempt may join, or a confirmed claim may remove the suspension.
      // The login and claim identity checks above still take precedence.
      if (key === expiryKey && !shared.get('tgg_guest_claim_token')) continue;
      if (key === expiryKey && suspended(value)) {
        if (current === overlapping) continue;
        if (current === null || current === retired) {
          // A sibling retired the details for this same reference. Keep an
          // outstanding login valid, never reuse the previous invitation.
          if (state.pending) holdReference(state.pending, 'uncertain');
          shared.set(expiryKey, current);
          continue;
        }
      }
      // Never adopt or erase another tab's login, trial or salesman on this page.
      detached = true;
      shared.clear();
      forgetSession();
      state.guestAllowed = false;
      return false;
    }
    return true;
  }
  function signOut() {
    if (!sessionCurrent()) return;
    forgetSession();
    write('tgg_user_token', ''); clearPending();
  }
  const flow = {
    state,
    sessionCurrent,
    signOut,
    expireTrial,
    hasUnresolvedSpin: () => Boolean(recoveryKey()),
    salesCode(visit) {
      if (!sessionCurrent()) return '';
      expireTrial();
      // Viewing an already delivered result is not another acquisition.
      if (state.pending?.ownerOnly || state.elapsed) return '';
      return state.pending?.salesCode || visit.getCode();
    },
    async restore() {
      if (!sessionCurrent()) return;
      if (state.elapsed && !verifying) {
        state.pending = state.elapsed;
        state.elapsed = null;
        state.trialExpired = false;
      }
      // A lost OTP response can leave a completed claim in either browser cache.
      if (state.pending) {
        const trial = state.pending;
        if (verifying || trial.claimed) return;
        const sequence = ++statusSequence;
        readingStatus = sequence;
        const marker = raw(expiryKey);
        const savedSales = raw('tgg_guest_sales');
        const savedPrize = raw('tgg_guest_claim_prize');
        const current = () => {
          if (sequence !== statusSequence || !sessionCurrent() || state.pending !== trial) return false;
          if (miniApp) return true;
          if (raw(expiryKey) !== marker) return false;
          // Legacy missing deadlines can look unchanged if updates failed.
          // Never restore details retired by a sibling while the read waited.
          if (marker === null && (raw('tgg_guest_sales') !== savedSales || raw('tgg_guest_claim_prize') !== savedPrize)) {
            holdReference(trial, 'uncertain');
            return false;
          }
          return true;
        };
        let result, status;
        try {
          // A rolled-back handler cannot distinguish "elapsed" from a final expiry.
          // Never retry this read on the unversioned route.
          result = await api('/api/wheel/v2/guest-status', { method: 'POST', body: { claimToken: trial.claimToken } });
          if (!current()) return;
          status = guestStatus(result);
        } catch (error) {
          if (!current()) return;
          if (trial.expiresAt) suspendUnknown(trial);
          if (error.status === 404) {
            // Keep login available even if the older browser stored no timer.
            // A bare token may be a retired invitation, never adopt another link.
            if (!miniApp && marker === null && !savedSales && !savedPrize) holdReference(trial,'uncertain');
            else suspendUnknown(trial);
            throw updateRequired();
          }
          throw error;
        } finally {
          if (readingStatus === sequence) readingStatus = 0;
        }
        if (trial.reserved && status !== 'claimed') return;
        if (status === 'claimed' || status === 'reserved') {
          // Keep only the opaque reference until the phone owner signs in.
          holdReference(trial, status);
          clearTrialDetails(true);
          state.trialExpired = false;
          return;
        }
        if (status === 'expired' || status === 'elapsed') {
          // A pending OTP may commit after this snapshot. Stop presenting the
          // elapsed trial, keeping only its reference until final resolution.
          if (status === 'elapsed' && !miniApp && !trial.expiresAt) {
            state.elapsed = { claimToken:trial.claimToken, ownerOnly:true, uncertain:true, expiresAt:0, prize:null, salesCode:'' };
            state.pending = null;
            clearTrialDetails(true);
          } else if (status === 'elapsed') retireDeadline();
          else clearPending();
          state.trialExpired = true;
          return;
        }
        if (status === 'uncertain') {
          suspendUnknown(trial);
          return;
        }
        // A legacy token alone looks identical to a retired reference after
        // failed storage writes. Keep it usable for OTP, without a timer.
        if (!miniApp && marker === null && !savedSales && !savedPrize) {
          holdReference(trial, 'uncertain');
          return;
        }
        // A tab opened mid-verification can still read the earlier pending snapshot.
        // Only a terminal status or a definite OTP response can end the suspension.
        if (!miniApp && trial.uncertain && !trial.readFailed) return;
        delete trial.uncertain;
        delete trial.readFailed;
        if (result.salesCode !== undefined) {
          trial.salesCode = result.salesCode || '';
          write('tgg_guest_sales', trial.salesCode);
        }
        trial.expiresAt = result.expiresAt;
        write('tgg_guest_expiry', String(trial.expiresAt));
      }
      expireTrial();
      if (!state.token) return;
      const version = epoch;
      const sequence = ++refreshSequence;
      try {
        const response = await api('/api/auth/me', { token: state.token });
        if (version !== epoch || sequence !== refreshSequence || !sessionCurrent()) return;
        requireResponse(validProfile(response?.user) && (!state.user || response.user.id === state.user.id));
        state.user = response.user;
        state.complete = Boolean(response.user?.phoneE164);
      } catch (error) {
        if (version !== epoch || sequence !== refreshSequence || !sessionCurrent()) return;
        if (error.status === 401 || error.status === 404) signOut();
        else throw error;
      }
    },
    async verify(challenge, code) {
      if (!sessionCurrent()) return null;
      expireTrial();
      const version = epoch;
      // The server may commit while the browser is offline. A local timer cannot
      // decide expiry until the request is rejected or the claim is checked again.
      const trial = state.pending || state.elapsed;
      const deadline = trial?.expiresAt;
      const sharedTrial = !miniApp && trial && !trial.ownerOnly && shared.get('tgg_guest_claim_token');
      if (sharedTrial) {
        // A rejection only resolves its own attempt. Keep overlapping attempts
        // suspended until sign-in or a definitive claim status resolves them.
        const before = raw(expiryKey);
        const marker = deadline && !suspended(before) ? '' : overlapping;
        if (before !== marker || shared.get(expiryKey) !== marker) write(expiryKey, marker, true);
        if (raw(expiryKey) !== marker) {
          throw new Error('Pengesahan belum dihantar. Semak storan pelayar dan cuba lagi.');
        }
      }
      if (trial) delete trial.readFailed;
      if (deadline) {
        if (!miniApp) trial.uncertain = true;
        trial.expiresAt = 0;
        if (!sharedTrial) write(expiryKey, '', !miniApp);
      }
      let response;
      ++statusSequence;
      ++verifying;
      try {
        response = await api('/api/auth/otp/verify', { method: 'POST', body: {
          challengeId: challenge.challengeId, phone: challenge.phone, code,
          guestClaimToken: trial?.claimToken || undefined,
        } });
        if (version !== epoch || !sessionCurrent()) return null;
        // Invalid success bodies are ambiguous too. Keep the pending claim for recovery.
        requireResponse(nonempty(response?.token) && validProfile(response.user) && nonempty(response.user.phoneE164)
          && [response.claimedReward, response.previousGuestReward].every(reward => reward == null || hasPrize(reward)));
      } catch (error) {
        if (trial && sessionCurrent() && state.pending === trial && !trial.ownerOnly) {
          if (deadline && (!sharedTrial || raw(expiryKey) === '') && error.status >= 400 && error.status < 500 &&
              ['INVALID_OTP_FORMAT', 'OTP_NOT_FOUND', 'OTP_EXPIRED', 'OTP_INVALID'].includes(error.code)) {
            write(expiryKey, String(deadline));
            // A timer private to this tab could erase another tab's later attempt.
            if (!sharedTrial || raw(expiryKey) === String(deadline)) {
              trial.expiresAt = deadline;
              if (!miniApp) delete trial.uncertain;
            }
          } else {
            trial.uncertain = true;
          }
        }
        throw error;
      } finally {
        --verifying;
      }
      state.token = response.token; state.user = response.user;
      if (miniApp) state.guestAllowed = false;
      state.preferPurchase = false;
      state.complete = Boolean(response.user?.phoneE164);
      write('tgg_user_token', response.token);
      // A successful auth response has processed the claim, including expired/already-used claims.
      clearPending(); state.trialExpired = false; epoch++; pendingSpinKey = '';
      return response;
    },
    async telegram(initData, bind, { automatic = false } = {}) {
      expireTrial();
      if (!initData || state.pending || (bind ? !state.complete : state.token)) {
        throw new Error('Sahkan nombor telefon di halaman ini dahulu.');
      }
      if (miniApp && !bind) state.guestAllowed = false;
      const version = epoch;
      let response, timer;
      try {
        const request = api('/api/auth/telegram/' + (bind ? 'bind' : 'miniapp'), {
          method: 'POST', token: state.token || undefined,
          body: automatic ? { initData, preferPurchase: true } : { initData },
        });
        // Bound only the read-only login lookup. A late response must never install a session.
        response = bind ? await request : await Promise.race([request, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Sambungan gagal. Semak internet anda dan cuba lagi.')), 10000);
        })]);
      } catch (error) {
        if (version !== epoch) return;
        // Only a verified Telegram identity with no membership may use the guest wheel.
        if (!bind && error.status === 409 && error.code === 'TG_PHONE_REQUIRED') {
          state.guestAllowed = true;
          if (automatic) return;
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
      if (version !== epoch) return;
      const member = response?.user;
      if (!validProfile(member) || !member.phoneE164 || (bind && member.id !== state.user.id) ||
          (!bind && !nonempty(response.token)) ||
          (automatic && (!nonempty(member.telegramId) || response.preferPurchase !== true))) {
        throw new Error('Butiran ahli tidak sepadan.');
      }
      epoch++; refreshSequence++;
      if (!bind) {
        state.token = response.token;
        state.preferPurchase = automatic && response.preferPurchase === true;
      }
      state.guestAllowed = !miniApp;
      state.user = response.user;
      state.trialExpired = false;
      state.complete = true;
    },
    async recoverGuest() {
      if (!sessionCurrent() || !state.user?.pendingGuestReward) return null;
      const version = epoch;
      const response = await api('/api/wheel/recover-guest', { method: 'POST', token: state.token });
      if (version !== epoch || !sessionCurrent()) return null;
      requireResponse(validProfile(response?.user) && response.user.id === state.user.id &&
        !response.user.pendingGuestReward && hasPrize(response.claimedReward));
      refreshSequence++;
      state.user = response.user;
      state.trialExpired = false;
      return response.claimedReward;
    },
    async spin(fingerprint, salesCode = '', preview, guestRevision) {
      if (!sessionCurrent()) return null;
      const version = epoch;
      // The earlier OTP could have committed since the deadline snapshot.
      if (state.elapsed) {
        if (verifying) return null;
        await flow.restore();
        if (version !== epoch || !sessionCurrent()) return null;
      }
      expireTrial();
      const token = state.token;
      if (token && !state.user) throw new Error('Muat semula akaun dahulu.');
      if (!token && state.pending) throw new Error('Sahkan nombor telefon untuk melengkapkan putaran ini.');
      if (!token && !state.guestAllowed) throw new Error('Log masuk semula untuk meneruskan.');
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
          if (version !== epoch || !sessionCurrent()) return null;
          if (['NO_SPIN_TICKETS', 'IDEMPOTENCY_CONFLICT', 'NO_PRIZES_AVAILABLE', 'WHEEL_CHANGED'].includes(error.code)) finish();
          throw error;
        }
        if (version !== epoch || !sessionCurrent()) return null;
        // A 2xx body may be incomplete after the server has already debited the ticket.
        // Keep the original key for replay until the result and balances agree.
        requireResponse(hasPrize(response?.reward) && validBalance(response.remainingTickets, response));
        refreshSequence++;
        state.trialExpired = false;
        state.user.spinTickets = response.remainingTickets;
        state.user.introAvailable = response.introAvailable;
        state.user.purchaseTickets = response.purchaseTickets;
        state.user.legacyTickets = response.legacyTickets;
        finish();
      } else {
        // Missing metadata on a cached preview must not turn into a legacy write.
        if (!Number.isSafeInteger(guestRevision) || guestRevision < 1) throw updateRequired();
        const previous = state.elapsed;
        const condition = previous?.claimToken || expiredReference;
        const current = () => version === epoch && sessionCurrent() && state.elapsed === previous;
        try {
          response = await api('/api/wheel/v2/guest-spin', { method: 'POST', body: {
            preview, guestRevision, guestFingerprint: fingerprint, salesCode: salesCode || undefined, utmSource: 'h5',
            ...(condition ? { previousClaimToken: condition } : {}),
          } });
        } catch (error) {
          if (!current()) return null;
          if (error.status === 404) throw updateRequired();
          if (condition && error.status === 409 && error.code === 'GUEST_STATUS_CHANGED') {
            // Refresh the original reference once. Never resubmit a draw on conflict.
            if (!previous) {
              state.elapsed = {claimToken:condition, ownerOnly:true, uncertain:true, expiresAt:0, prize:null, salesCode:''};
              expiredReference = '';
            }
            await flow.restore();
            if (version !== epoch || !sessionCurrent() || !state.elapsed) return null;
          }
          throw error;
        }
        if (!current()) return null;
        // A truncated success must not discard the only recovery reference.
        requireResponse(nonempty(response?.claimToken) && response.claimToken !== condition && hasPrize(response)
          && Number.isSafeInteger(response.expiresAt) && response.expiresAt > 0
          && ((!condition && response.salesCode === undefined) || response.salesCode === null || nonempty(response.salesCode)));
        state.trialExpired = false;
        state.elapsed = null;
        expiredReference = '';
        const { id, code, prizeType, discountCents, discountBps } = response.prize;
        if (response.salesCode !== undefined) salesCode = response.salesCode || '';
        state.pending = { salesCode, expiresAt: response.expiresAt, claimToken: response.claimToken, prize: { id, code, prizeType, discountCents, discountBps } };
        if (storage?.installTrial) {
          try { storage.installTrial(response.claimToken,condition); } catch { /* Check actual state below. */ }
          shared.set('tgg_guest_claim_token',raw('tgg_guest_claim_token'));
          shared.set(expiryKey,raw(expiryKey));
        } else write('tgg_guest_claim_token', response.claimToken);
        // An unpersisted response remains claimable in this page only.
        if (raw('tgg_guest_claim_token') !== response.claimToken) return response.prize;
        write('tgg_guest_expiry', String(response.expiresAt));
        write('tgg_guest_sales', salesCode);
        write('tgg_guest_claim_prize', JSON.stringify(state.pending.prize));
        // The reference and compact amount have priority when the store is full.
        if (prizeType === 'COUPON_FIXED' && typeof response.prize.label === 'string' && response.prize.label) {
          state.pending.prize.label = response.prize.label;
          if (raw('tgg_guest_claim_token') === response.claimToken) {
            write('tgg_guest_claim_prize', JSON.stringify(state.pending.prize));
          }
        }
      }
      return token ? response.reward.prize : response.prize;
    },
  };
  return flow;
}
