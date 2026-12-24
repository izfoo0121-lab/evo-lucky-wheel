import { apiRequest } from './api.js';
import { createTurnstileController } from './turnstile.js';
import { createSalesVisit, createOtpLifecycle } from './sales-attribution.js';
import { memberTitle, miniAppTrialStorage, createCustomerFlow, loadCustomerSetup, prizeLabel, wheelTarget } from './customer-flow.js';

const $ = (id) => document.getElementById(id);
let local, session;
try { local = window.localStorage; } catch { /* In-memory flow remains available. */ }
try { session = window.sessionStorage; } catch { /* Explicit sales link remains available. */ }
const initData = new URLSearchParams(location.hash.slice(1)).get('tgWebAppData') || '';
const source = new URLSearchParams(location.search);
const start = new URLSearchParams(initData).get('start_param');
if (!source.has('sales') && start?.startsWith('sales_')) source.set('sales', start.slice(6));
const salesVisit = createSalesVisit(source.toString(), session);
let botUrl = '';
// Do not restore another Telegram account's cached phone session.
if (initData) local = miniAppTrialStorage(session);
const flow = createCustomerFlow({ api: apiRequest, storage: local });
let otp = createOtpLifecycle();
let turnstile;
let prizes = [];
let angle = 0;
let ready = false;
let wheelReady = false;
let busy = false;
let screen = 'wheel';
let fingerprint;
try { fingerprint = local?.getItem('tgg_guest_fp'); } catch {}
if (!fingerprint) {
  fingerprint = 'gfp_' + crypto.randomUUID().replace(/-/g, '');
  try { local?.setItem('tgg_guest_fp', fingerprint); } catch {}
}

function errorText(error) {
  const messages = {
    UNAUTHORIZED: 'Log masuk semula untuk meneruskan.',
    INVALID_TOKEN: 'Sesi telah tamat. Log masuk semula.',
    USER_NOT_FOUND: 'Akaun tidak ditemui. Log masuk semula.',
    GUEST_REWARD_PENDING: 'Tuntut hadiah percubaan dahulu.',
    NO_GUEST_REWARD: 'Tiada hadiah percubaan untuk dituntut. Muat semula akaun.',
    GUEST_SPIN_RATE_LIMIT: 'Had putaran percubaan telah dicapai. Cuba lagi kemudian.',
    INVALID_GUEST_FP: 'Muat semula halaman untuk memulakan percubaan.',
    IDEMPOTENCY_CONFLICT: 'Putaran tidak sepadan. Muat semula halaman dan semak keputusan.',
    NO_PRIZES_AVAILABLE: 'Tiada hadiah tersedia buat masa ini. Cuba lagi kemudian.',
    STOCK_CONTENTION: 'Roda sedang sibuk. Cuba lagi sebentar nanti.',
    TG_PHONE_REQUIRED: 'Akaun belum dipautkan. Log masuk dengan nombor telefon asal dahulu, kemudian pautkan Telegram.',
    TG_ALREADY_BOUND: 'Akaun sudah dipautkan kepada akaun lain. Semak akaun ahli atau hubungi khidmat pelanggan. Akaun asal tidak berubah.',
    TG_LEGACY_ACCOUNT: 'Hubungi khidmat pelanggan untuk menyemak keahlian akaun Telegram lama ini.',
    TG_PROOF_EXPIRED: 'Kebenaran Telegram telah tamat. Buka semula EVO Club melalui bot atau gunakan nombor telefon. Hadiah yang sudah dituntut kekal dalam akaun anda.',
    INVALID_TG_INIT_DATA: 'Sesi Telegram telah tamat. Buka semula EVO Club atau gunakan nombor telefon.',
    INVALID_TG_PROOF: 'Buka semula EVO Club melalui Telegram sebelum memautkan akaun.',
      OTP_CONFIG_MISSING: 'Pengesahan telefon belum tersedia. Hubungi pentadbir.',
    OTP_INVALID: 'Kod tidak sah. Semak kod terkini atau minta kod baharu.', OTP_EXPIRED: 'Kod telah tamat tempoh. Minta kod baharu.',
    NO_SPIN_TICKETS: 'Tiada baki putaran.', GUEST_ALREADY_CLAIMED: 'Percubaan ini telah dituntut. Sahkan nombor telefon untuk log masuk.',
    INVALID_PHONE: 'Masukkan nombor telefon yang sah dengan kod negara.', RATE_LIMITED: 'Terlalu banyak cubaan. Cuba lagi sebentar nanti.',
    OTP_COOLDOWN: 'Kod sudah dihantar. Tunggu satu minit sebelum mencuba lagi.',
    OTP_PHONE_LIMIT: 'Had permintaan kod untuk nombor ini telah dicapai. Cuba lagi kemudian.',
    OTP_IP_LIMIT: 'Terlalu banyak permintaan daripada rangkaian ini. Cuba lagi kemudian.',
    OTP_LOCKED: 'Kod tidak lagi sah atau had cubaan telah dicapai. Minta kod baharu.',
    OTP_ALREADY_USED: 'Kod sudah digunakan. Minta kod baharu.', OTP_NOT_FOUND: 'Minta kod pengesahan baharu.',
    OTP_CONCURRENT_USE: 'Kod sudah digunakan atau tamat tempoh. Minta kod baharu.',
    INVALID_OTP_FORMAT: 'Masukkan kod pengesahan 6 digit.',
    SALESMAN_LINK_INVALID: 'Pautan jemputan tidak sah atau tidak aktif. Minta pautan baharu daripada jurujual.',
    TURNSTILE_FAILED: 'Semakan keselamatan gagal. Cuba lagi.', USER_SUSPENDED: 'Akaun tidak aktif. Hubungi penganjur.',
  };
  if (error instanceof TypeError) return 'Sambungan gagal. Semak internet anda dan cuba lagi.';
  if (Object.hasOwn(messages, error.code)) return messages[error.code];
  if (!error.code && error.constructor === Error && error.message) return error.message;
  return 'Permintaan gagal. Sila cuba lagi.';
}
function showStatus(text) {
  $('pageStatus').textContent = text;
  $('pageStatus').classList.toggle('hidden', !text);
}
function salesBanner() {
  const code = flow.salesCode(salesVisit);
  const hasLink = !flow.state.pending?.claimed && new URLSearchParams(location.search).has('sales');
  $('salesBanner').classList.toggle('hidden', !code && !hasLink);
  $('salesBanner').textContent = code
    ? `Kod jemputan: ${code}. Daftar dengan nombor telefon. Akaun sedia ada tidak dikira sebagai pendaftaran baharu.`
    : 'Pautan jemputan tidak sah atau telah tamat tempoh. Buka semula pautan daripada jurujual.';
}
let expiryTimer;
function checkExpiry() {
  if (flow.expireTrial()) render();
}
function render() {
  clearTimeout(expiryTimer);
  flow.expireTrial();
  if (flow.state.pending?.expiresAt) {
    expiryTimer = setTimeout(checkExpiry, Math.max(1, flow.state.pending.expiresAt * 1000 - Date.now()));
  }
  if (flow.state.trialExpired) {
    salesBanner();
    $('drawResult').textContent = 'Percubaan anda telah tamat tempoh. Cuba lagi atau log masuk dengan nombor telefon.';
  }
  const recovering = flow.hasUnresolvedSpin();
  const { user, token, pending, complete } = flow.state;
  $('memberPanel').classList.toggle('hidden', !complete);
  $('memberCode').textContent = complete ? user.referralCode || '' : '';
  $('memberTickets').textContent = complete ? String(user.spinTickets) : '0';
  $('recoverGuestBtn').classList.toggle('hidden', !user?.pendingGuestReward);
  $('recoverGuestBtn').disabled = busy || !ready;
  $('refreshAccountBtn').disabled = !ready || busy;
  $('wheelPanel').classList.toggle('hidden', screen !== 'wheel');
  $('authPanel').classList.toggle('hidden', screen !== 'auth');
  $('successPanel').classList.toggle('hidden', screen !== 'success');
  $('authActionBtn').textContent = complete ? 'Status ahli' : 'Daftar / Log masuk';
  $('authActionBtn').disabled = !ready || busy;
  $('retryInitBtn').disabled = busy;
  $('ticketCount').textContent = user ? String(user.spinTickets) : token ? '—' : pending ? '0' : '1';
  $('spinBtn').disabled = Boolean(user?.pendingGuestReward) || !ready || busy || Boolean(pending) || (!recovering && (!wheelReady || Boolean(token && (!user || user.spinTickets <= 0))));
  $('spinBtn').textContent = user?.pendingGuestReward ? 'Tuntut hadiah percubaan dahulu' : busy ? 'Sedang diproses…' : recovering ? 'Sambung putaran terakhir' : !wheelReady ? 'Roda tidak tersedia' : pending ? 'Sahkan nombor telefon dahulu' : user && user.spinTickets <= 0 ? 'Tiada baki putaran' : 'Putar sekarang';
  $('pendingClaimCard').classList.toggle('hidden', !ready || !pending);
  if (pending?.claimed) {
    $('pendingClaimText').textContent = 'Putaran ini telah dituntut. Log masuk dengan nombor telefon asal untuk melihat keputusan.';
  } else if (pending?.uncertain) {
    $('pendingClaimText').textContent = 'Keputusan belum dapat disahkan. Muat semula halaman atau minta kod pengesahan baharu untuk nombor asal.';
  } else if (ready && pending) {
    const index = prizes.findIndex(p => p.id === pending.prize?.id);
    $('pendingClaimText').textContent = `Keputusan direkodkan: ${prizeLabel(pending.prize, index)}. Sahkan nombor telefon dalam masa 30 minit selepas putaran.`;
  }
  if (complete) {
    const phone = user.phoneE164;
    $('verifiedPhone').textContent = phone.slice(0, 3) + ' •••• ' + phone.slice(-4);
  }
  $('tgLogin').classList.toggle('hidden', !initData || Boolean(token || pending) || screen !== 'wheel');
  $('tgLogin').disabled = busy || !ready;
  $('connectTg').classList.toggle('hidden', !complete || Boolean(user?.telegramId) || !(initData || botUrl));
  $('connectTg').disabled = busy || !ready;
  $('tgNote').textContent = user?.telegramId ? 'Akaun Telegram telah dipautkan.' :
    initData ? 'Selepas dipautkan, akaun Telegram ini boleh digunakan untuk log masuk ke akaun ahli di atas.' :
    botUrl ? 'Untuk memautkan Telegram, buka EVO Club melalui bot, sahkan nombor telefon yang sama dan sahkan pautan akaun.' : '';
  $('switchPhoneBtn').disabled = busy;
  $('closeAuthBtn').disabled = busy;
  $('verifyOtpBtn').disabled = busy || !ready;
  $('authFields').disabled = busy || !ready;
  $('otpPhoneInput').readOnly = busy;
  $('otpCodeInput').readOnly = busy;
  $('claimVerifyBtn').disabled = busy || !ready;
}
function go(next, action, response) {
  if (next === 'success') $('successTitle').textContent = memberTitle(action, response);
  screen = next; render();
  if (next === 'success') $('successPanel').focus();
  if (next === 'auth') $('otpPhoneInput').focus();
}
function openAuth() {
  if (!ready || busy) return;
  if (flow.state.complete) {
    $('claimOutcome').textContent = '';
    go('success');
    return;
  }
  salesBanner(); go('auth'); void turnstile.init();
}

const colors = ['#f59e0b', '#0ea5e9', '#10b981', '#8b5cf6', '#f43f5e', '#14b8a6'];
function drawWheel() {
  const canvas = $('wheelCanvas'); const ctx = canvas.getContext('2d');
  const center = canvas.width / 2; const radius = center - 12;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!prizes.length) return;
  const arc = Math.PI * 2 / prizes.length;
  prizes.forEach((prize, index) => {
    const start = angle - Math.PI / 2 + index * arc;
    ctx.beginPath(); ctx.moveTo(center, center); ctx.arc(center, center, radius, start, start + arc); ctx.closePath();
    ctx.fillStyle = colors[index % colors.length]; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = '#0b1020'; ctx.stroke();
    ctx.save(); ctx.translate(center, center); ctx.rotate(start + arc / 2);
    ctx.textAlign = 'right'; ctx.fillStyle = '#0b1020'; ctx.font = 'bold 22px sans-serif';
    ctx.fillText(prizeLabel(prize, index), radius - 26, 7, radius * 0.65); ctx.restore();
  });
  ctx.beginPath(); ctx.arc(center, center, 34, 0, Math.PI * 2); ctx.fillStyle = '#0b1020'; ctx.fill();
  ctx.strokeStyle = '#fbbf24'; ctx.lineWidth = 4; ctx.stroke();
}
async function animate(prize) {
  let index = prizes.findIndex(p => p.id === prize.id);
  // A prize configuration change must never make the pointer show another prize.
  if (index < 0) { prizes.push(prize); index = prizes.length - 1; }
  const start = angle; const target = wheelTarget(start, index, prizes.length);
  const duration = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 2200;
  const began = performance.now();
  await new Promise(resolve => {
    function frame(now) {
      const t = duration ? Math.min(1, (now - began) / duration) : 1;
      angle = start + (target - start) * (1 - (1 - t) ** 3); drawWheel();
      if (t < 1) requestAnimationFrame(frame); else resolve();
    }
    requestAnimationFrame(frame);
  });
  angle %= Math.PI * 2;
}
async function init() {
  if (busy) return;
  ready = false; wheelReady = false; render(); showStatus('Memuatkan aktiviti…'); $('retryInitBtn').classList.add('hidden');
  try {
    const { config, prizes: availablePrizes, wheelError } = await loadCustomerSetup(apiRequest);
    botUrl = /^[a-zA-Z0-9_]{2,29}bot$/i.test(config.tgBotUsername || '') ? 'https://t.me/' + config.tgBotUsername : '';
    if (config.appEnv === 'staging' && config.smsProvider === 'staging_owner') {
      $('otpInstructions').textContent = 'Ujian dalaman: gunakan nombor yang diluluskan dan dapatkan kod daripada pentadbir. Tiada SMS dihantar.';
      $('sendOtpBtn').textContent = 'Minta kod ujian';
      $('otpCodeLabel').textContent = 'Kod ujian 6 digit';
    }
    prizes = availablePrizes;
    wheelReady = !wheelError;
    if (!turnstile) turnstile = createTurnstileController(config);
    await flow.restore();
    $('successTitle').textContent = memberTitle();
    $('claimOutcome').textContent = '';
    ready = true; screen = flow.state.complete && !flow.hasUnresolvedSpin() ? 'success' : 'wheel';
    drawWheel(); salesBanner();
    showStatus(wheelError ? 'Roda tidak tersedia buat masa ini. Tekan “Daftar / Log masuk” untuk mengesahkan nombor telefon. Cuba putar semula kemudian.' : '');
    $('retryInitBtn').classList.toggle('hidden', !wheelError);
    render();
  } catch (error) {
    showStatus(errorText(error)); $('retryInitBtn').classList.remove('hidden'); render();
  }
}
$('retryInitBtn').addEventListener('click', init);
async function refreshAccount(announce = true) {
  checkExpiry();
  if (!ready || busy || !flow.state.token) return;
  busy = true; render();
  try {
    await flow.restore();
    if (!flow.state.complete && screen === 'success') screen = 'wheel';
    if (announce) showStatus(flow.state.token ? 'Baki putaran dikemas kini.' : 'Sesi telah tamat. Sahkan nombor telefon semula.');
  } catch (error) { showStatus(errorText(error)); }
  finally { busy = false; render(); }
}
$('recoverGuestBtn').addEventListener('click', async () => {
  if (!ready || busy) return;
  busy = true; render();
  try {
    const reward = await flow.recoverGuest();
    if (reward) {
      $('claimOutcome').textContent = 'Hasil percubaan berjaya dituntut: ' + prizeLabel(reward.prize, prizes.findIndex(p => p.id === reward.prize.id));
      showStatus(''); go('success', 'recover');
    }
  } catch { showStatus('Tuntutan belum berjaya. Cuba lagi kemudian tanpa mendaftar semula.'); }
  finally { busy = false; render(); }
});
$('refreshAccountBtn').addEventListener('click', () => void refreshAccount());
window.addEventListener('focus', () => void refreshAccount(false));
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshAccount(false); });
$('authActionBtn').addEventListener('click', openAuth);
$('claimVerifyBtn').addEventListener('click', openAuth);
$('returnWheelBtn').addEventListener('click', () => go('wheel'));
$('closeAuthBtn').addEventListener('click', () => { if (!busy) go('wheel'); });
$('switchPhoneBtn').addEventListener('click', () => {
  if (busy) return;
  $('claimOutcome').textContent = ''; flow.signOut(); otp = createOtpLifecycle(); $('otpForm').reset();
  $('otpHint').textContent = ''; $('authStatus').textContent = ''; $('drawResult').textContent = '';
  go('wheel'); openAuth();
});
$('spinBtn').addEventListener('click', async () => {
  if (!ready || (!wheelReady && !flow.hasUnresolvedSpin()) || busy) return;
  busy = true; render(); showStatus('');
  try {
    const prize = await flow.spin(fingerprint, salesVisit.getCode());
    if (!prize) return;
    salesBanner();
    await animate(prize);
    $('drawResult').textContent = `Keputusan direkodkan: ${prizeLabel(prize, prizes.findIndex(p => p.id === prize.id))}.`;
  } catch (error) { showStatus(errorText(error)); }
  finally { busy = false; render(); }
});
$('sendOtpBtn').addEventListener('click', async () => {
  if (busy || !ready) return;
  const phone = $('otpPhoneInput').value.trim();
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) { $('authStatus').textContent = 'Masukkan nombor telefon bermula dengan + dan kod negara, contohnya +60 untuk Malaysia.'; return; }
  let submitted = false;
  busy = true; render(); $('authStatus').textContent = '';
  try {
    const turnstileToken = turnstile.takeToken(); submitted = true;
    salesBanner();
    const response = await otp.send(phone, () => apiRequest('/api/auth/otp/send', {
      method: 'POST', body: { phone, turnstileToken, salesCode: flow.salesCode(salesVisit) || undefined },
    }));
    $('otpCodeInput').value = '';
    if (response.provider === 'staging_owner') {
      $('otpHint').textContent = `Rujukan: ${response.challengeId.slice(-8)}. Jika nombor ini layak, minta kod daripada pentadbir dalam masa 5 minit. Tiada SMS dihantar.`;
      $('authStatus').textContent = response.salesInactive ? 'Jurujual tidak aktif. Anda masih boleh mendaftar.' : 'Permintaan kod diterima.';
      return;
    }
    $('otpHint').textContent = response.debugCode ? `Kod ujian tempatan: ${response.debugCode}` : 'Kod dihantar. Semak SMS anda.';
    $('authStatus').textContent = response.salesInactive
      ? 'Kod dihantar. Jurujual ini tidak aktif. Anda masih boleh mendaftar tetapi pendaftaran ini tidak dikreditkan kepada jurujual.'
      : 'Kod dihantar.';
  } catch (error) { $('authStatus').textContent = errorText(error); }
  finally { busy = false; if (submitted) turnstile.finishSubmission(); render(); $('otpCodeInput').focus(); }
});
$('otpForm').addEventListener('invalid', (event) => {
  event.preventDefault();
  const first = event.currentTarget.querySelector('input:invalid');
  if (event.target !== first) return;
  $('authStatus').textContent = first.id === 'otpPhoneInput'
    ? 'Masukkan nombor telefon dengan kod negara.'
    : 'Masukkan kod pengesahan 6 digit.';
  first.focus();
}, true);
$('otpForm').addEventListener('submit', async (event) => {
  event.preventDefault(); if (busy || !ready) return;
  busy = true; render(); $('authStatus').textContent = 'Sedang mengesahkan…';
  try {
    const challenge = otp.forPhone($('otpPhoneInput').value.trim());
    const claiming = Boolean(flow.state.pending);
    const response = await flow.verify(challenge, $('otpCodeInput').value.trim());
    if (response && flow.state.complete) {
      $('drawResult').textContent = '';
      const reward = response.claimedReward || response.previousGuestReward;
      let outcome = '';
      if (response.user.pendingGuestReward) {
        outcome = 'Nombor telefon disahkan. Hadiah percubaan masih perlu dituntut.';
      } else if (reward) {
        const label = prizeLabel(reward.prize, prizes.findIndex(p => p.id === reward.prize.id));
        outcome = 'Hasil putaran percubaan yang telah dituntut: ' + label;
      } else if (claiming) {
        outcome = 'Tiada hadiah tambahan. Percubaan sudah dituntut atau tamat tempoh.';
      }
      $('claimOutcome').textContent = outcome;
      $('authStatus').textContent = ''; showStatus(''); go('success', 'otp', response);
    }
  } catch (error) { $('authStatus').textContent = errorText(error); }
  finally { busy = false; render(); }
});
async function telegram(bind) {
  if (!ready || busy) return;
  if (!initData && bind && botUrl) { location.assign(botUrl); return; }
  busy = true; render();
  try {
    if (bind) {
      const profile = JSON.parse(new URLSearchParams(initData).get('user') || '{}');
      const account = profile.username ? '@' + profile.username : profile.id;
      if (!account || !window.confirm('Benarkan akaun Telegram ' + account + ' log masuk ke akaun ahli ' + flow.state.user.referralCode + '?')) return;
    }
    await flow.telegram(initData, bind);
    if (!bind) $('drawResult').textContent = '';
    $('claimOutcome').textContent = '';
    showStatus(''); go('success', bind ? 'bind' : 'login');
  } catch (error) { showStatus(errorText(error)); }
  finally { busy = false; render(); }
}
$('tgLogin').addEventListener('click', () => void telegram(false));
$('connectTg').addEventListener('click', () => void telegram(true));
void init();
