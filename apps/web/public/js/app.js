import { renderQrSvg } from './qr.js';
import { createVouchers } from './vouchers.js';
import { customerLanguage, message } from './customer-i18n.js?v=5';
import { apiRequest } from './api.js';
import { createTurnstileController } from './turnstile.js';
import { createSalesVisit, createOtpLifecycle } from './sales-attribution.js';
import { createClubEntry, memberPool, memberTitle, miniAppTrialStorage, trialStorageV2, createCustomerFlow, loadCustomerSetup, prizeLabel, wheelTarget } from './customer-flow.js?v=5';

const $ = (id) => document.getElementById(id);
let local, session;
try { local = window.localStorage; } catch { /* In-memory flow remains available. */ }
try { session = window.sessionStorage; } catch { /* Explicit sales link remains available. */ }
const ui = customerLanguage(local, () => {
  drawWheel(); vouchers.render();
  if (turnstile) turnstile.changeLanguage(screen === 'auth');
});
function prizeText(prize, index, compact = false) {
  const label = prizeLabel(prize, index);
  if (!compact && prize?.prizeType === 'COUPON_FIXED' && prize.discountCents > 0 && typeof prize.label === 'string' && prize.label) {
    return message('{0} · {1}', label, prize.label);
  }
  return label === `Hadiah ${index + 1}` ? message('Hadiah {0}', index + 1) : message(label);
}
const launchParams = new URLSearchParams(location.hash.slice(1));
const miniApp = launchParams.has('tgWebAppData') || launchParams.has('tgWebAppPlatform');
const initData = launchParams.get('tgWebAppData') || '';
const source = new URLSearchParams(location.search);
const start = new URLSearchParams(initData).get('start_param');
if (!source.has('sales') && start?.startsWith('sales_')) source.set('sales', start.slice(6));
const salesVisit = createSalesVisit(source.toString(), session);
const resolveEntry = createClubEntry(source);
let botUrl = '';
// Do not restore another Telegram account's cached phone session.
if (miniApp) local = miniAppTrialStorage(session);
const flow = createCustomerFlow({ api: apiRequest, storage: trialStorageV2(local), miniApp });
let otp = createOtpLifecycle();
let turnstile;
const vouchers = createVouchers({ renderQrSvg, api:apiRequest, ui, getToken:() => flow.sessionCurrent() ? flow.state.token : '', errorText });
let pools = { welcome:[], purchase:[], legacy:[] };
const poolNames = { welcome:'Roda alu-aluan', purchase:'Roda pembelian', legacy:'Roda terdahulu' };
let selectedPool;
let prizes = [];
let angle = 0;
let ready = false;
let initializing = false;
let allowAutoLogin = miniApp;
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
    WHEEL_CHANGED: 'Roda berubah. Tiada putaran ditolak. Semak roda sebelum memutar lagi.',
    NO_PRIZES_AVAILABLE: 'Tiada hadiah tersedia buat masa ini. Cuba lagi kemudian.',
    STOCK_CONTENTION: 'Roda sedang sibuk. Cuba lagi sebentar nanti.',
    GUEST_STATUS_CHANGED: 'Roda sedang sibuk. Cuba lagi sebentar nanti.',
    GUEST_TRIAL_PAUSED: 'Putaran percubaan baharu dijeda sementara. Anda masih boleh menuntut hadiah yang sah.',
    GUEST_CLIENT_UPDATE_REQUIRED: 'Gunakan versi terkini EVO Club untuk putaran percubaan baharu. Jangan padam data pelayar anda.',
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
    OTP_COOLDOWN: 'Sila tunggu satu minit sebelum meminta kod baharu.',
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
  if (!error.code && error.constructor === Error && error.message && ui.known(error.message)) return error.message;
  return 'Permintaan gagal. Sila cuba lagi.';
}
function showStatus(text) {
  ui.set('pageStatus', text);
  $('pageStatus').classList.toggle('hidden', !text);
}
function salesBanner() {
  const code = flow.salesCode(salesVisit);
  const hasLink = !flow.state.pending?.ownerOnly && !flow.state.elapsed && new URLSearchParams(location.search).has('sales');
  $('salesBanner').classList.toggle('hidden', !code && !hasLink);
  ui.set('salesBanner', code
    ? message('Kod jemputan: {0}. Daftar dengan nombor telefon. Akaun sedia ada tidak dikira sebagai pendaftaran baharu.', code)
    : 'Pautan jemputan tidak sah atau telah tamat tempoh. Buka semula pautan daripada jurujual.');
}
let expiryTimer;
function checkExpiry() {
  if (flow.expireTrial()) render();
}
// Keep the dial and the last live result together. Replayed rewards never pin old slices.
let winningUserId = null;
let recoveredUserId = null;
let previewLocked = false;
// Separate the previous tap target from the next debit. Preserve the choice
// through voucher navigation, pool previews and a same-tab page reload.
let lastDrawMember = null;
let repeatLocked = false;
let repeatTimer;
if (!miniApp) {
  try { lastDrawMember = session?.getItem('evo_last_draw_member') || null; } catch { /* Memory only. */ }
}
function syncWheel(user) {
  const pool = memberPool(user, pools, flow.state.preferPurchase);
  if (winningUserId && (winningUserId !== user?.id || !selectedPool)) {
    winningUserId = null;
    ui.set('drawResult', '');
  }
  const held = Boolean(winningUserId && selectedPool !== pool);
  if (recoveredUserId && recoveredUserId !== user?.id) {
    recoveredUserId = null;
    ui.set('drawResult', '');
  }
  // The recovered prize may have been retired. Never draw it on a different dial.
  const recovered = Boolean(recoveredUserId);
  $('wheelPanel').classList.toggle('recovered-result', recovered);
  const preview = (held || (recovered && pools[pool].length > 0)) && user.spinTickets > 0;
  $('nextWheelBtn').hidden = !preview;
  $('nextWheelBtn').disabled = busy || !ready;
  $('spinBtn').hidden = preview;
  if (held) return;
  if (selectedPool !== pool) {
    selectedPool = pool;
    prizes = [...pools[pool]];
    wheelReady = prizes.length > 0;
    angle = prizes.length ? Math.PI * 2 - Math.PI / prizes.length : 0; drawWheel();
    ui.set('poolName', poolNames[pool]);
  }
}

$('nextWheelBtn').onclick = () => {
  if (busy || !ready || previewLocked || $('nextWheelBtn').hidden) return;
  // The spin button occupies the same touch target after preview.
  previewLocked = true;
  setTimeout(() => {
    previewLocked = false;
    render();
  }, 650);
  recoveredUserId = null;
  winningUserId = null;
  ui.set('drawResult', '');
  render();
};

// Stored guest data is display-only. Never add a retired prize to the live pool.
function guestPrizeIndex(prize) {
  if (!prize?.id) return -1;
  return prizes.findIndex(item => item.id === prize.id && item.code === prize.code &&
    item.prizeType === prize.prizeType && item.discountCents === prize.discountCents &&
    item.discountBps === prize.discountBps);
}

function syncGuestDial(pending) {
  const index = pending && !pending.ownerOnly && !pending.uncertain
    ? guestPrizeIndex(pending.prize) : -1;
  $('wheelPanel').classList.toggle('guest-receipt', Boolean(pending && index < 0));
  if (index >= 0) {
    const target = wheelTarget(0, index, prizes.length) % (Math.PI * 2);
    if (Math.abs(angle - target) > 1e-8) {
      angle = target;
      drawWheel();
    }
  }
  return index;
}

function rememberDraw(user) {
  if (miniApp || !user) return;
  clearTimeout(repeatTimer);
  lastDrawMember = user.id;
  try { session?.setItem('evo_last_draw_member', user.id); } catch { /* Keep the in-memory guard. */ }
  repeatLocked = true;
  repeatTimer = setTimeout(() => { repeatLocked = false; render(); }, 650);
}

const spinLabels = {
  purchase: ['Guna 1 putaran pembelian', 'Putar lagi\n1 putaran pembelian'],
  welcome: ['Guna 1 putaran alu-aluan', 'Putar lagi\n1 putaran alu-aluan'],
  legacy: ['Guna 1 putaran terdahulu', 'Putar lagi\n1 putaran terdahulu'],
};
function renderMemberActions(user, recovering) {
  const account = ready && flow.state.complete && user;
  const play = document.querySelector('.play');
  play.classList.toggle('mini-member', Boolean(miniApp && account));
  $('wheelAccount').hidden = !account;
  $('wheelMember').textContent = account ? account.referralCode || '' : '';
  $('wheelPhone').textContent = account ? '•••• ' + account.phoneE164.slice(-4) : '';
  const count = !account ? 0 : selectedPool === 'welcome' ? Number(account.introAvailable && !account.pendingGuestReward)
    : selectedPool === 'purchase' ? account.purchaseTickets : account.legacyTickets;
  $('poolBalance').hidden = !account || Boolean(recoveredUserId);
  ui.set('poolBalance', account ? message('Baki roda ini: {0}', count) : '');

  // Share the signed-in identity, but keep H5 controls separate from Mini App actions.
  const member = !miniApp && account;
  play.classList.toggle('h5-member', Boolean(member));
  $('wheelSwitchBtn').hidden = miniApp;
  $('wheelSwitchBtn').disabled = !member || busy;
  const preview = !$('nextWheelBtn').hidden;
  const receipt = Boolean(member && (winningUserId || recoveredUserId));
  const again = Boolean(member && lastDrawMember === member.id && !recovering &&
    !member.pendingGuestReward && !preview && wheelReady && member.spinTickets > 0);
  const spin = $('spinBtn');
  if (member && !spin.disabled && !recovering && !preview) ui.set('spinBtn', spinLabels[selectedPool][0]);
  if (again || (receipt && !recovering)) {
    spin.hidden = true;
    spin.disabled = true;
  }
  play.classList.toggle('member-result', receipt && !preview && !recoveredUserId && !recovering);
  // One voucher link in a stable location on the H5 wheel, including after the final spin.
  $('winActions').hidden = !member;
  $('resultVouchers').hidden = !member;
  $('resultVouchers').disabled = busy;
  const repeat = $('spinAgainBtn');
  repeat.hidden = !again;
  repeat.disabled = !again || busy || repeatLocked || previewLocked || Boolean(flow.state.pending);
  ui.set('spinAgainBtn', again ? spinLabels[selectedPool][1] : 'Putar lagi');
}

function render() {
  const sessionCurrent = flow.sessionCurrent();
  if (!sessionCurrent) {
    // Shared H5 credentials changed elsewhere. Only a fresh page can load that session.
    ready = false;
    screen = 'wheel';
    otp = createOtpLifecycle();
    $('otpForm').reset();
    $('salesBanner').classList.add('hidden');
    for (const id of ['drawResult','claimOutcome','pendingClaimText','otpHint','authStatus']) ui.set(id, '');
    $('retryInitBtn').classList.remove('hidden');
    showStatus('Muat semula akaun dahulu.');
  }
  $('language').disabled = busy;
  clearTimeout(expiryTimer);
  flow.expireTrial();
  if (flow.state.pending?.expiresAt) {
    expiryTimer = setTimeout(checkExpiry, Math.max(1, flow.state.pending.expiresAt * 1000 - Date.now()));
  }
  if (flow.state.trialExpired && !drawing) {
    salesBanner();
    ui.set('drawResult', 'Percubaan anda telah tamat tempoh. Cuba lagi atau log masuk dengan nombor telefon.');
  } else if (flow.state.pending?.ownerOnly) {
    salesBanner();
    ui.set('drawResult', '');
  }
  const recovering = flow.hasUnresolvedSpin();
  const { user, token, pending, complete, guestAllowed } = flow.state;
  const needsLogin = !token && !pending && !guestAllowed;
  if (screen === 'vouchers' && !complete) screen = 'wheel';
  if (screen !== 'vouchers') vouchers.close();
  $('voucherOpen').classList.toggle('hidden', !complete || screen === 'vouchers' || (!miniApp && screen === 'wheel'));
  $('voucherOpen').disabled = busy;
  $('voucherPanel').classList.toggle('hidden', screen !== 'vouchers');
  $('memberPanel').classList.toggle('hidden', !complete || screen === 'vouchers');
  const shell=document.querySelector('.shell');
  if(shell.dataset.screen!==screen){
    // Keep the active screen first in the reading order. Leave the security widget mounted.
    const main=shell.querySelector('main');
    const active=$(screen==='vouchers'?'voucherPanel':screen+'Panel');
    if(screen!=='auth' && main.firstElementChild!==active) main.prepend(active);
    shell.dataset.screen=screen;
  }
  shell.classList.toggle('joined',!!complete);
  document.body.classList.toggle('wheel-screen', screen === 'wheel');
  document.querySelector('.play').classList.toggle('pending-claim', Boolean(ready && pending));
  syncWheel(user);
  const trialBlocked = !token && !pending && guestAllowed && wheelReady && !pools.guestRevision;
  const trialPaused = pausedTrialRecovery();
  const guestIndex = syncGuestDial(ready ? pending : null);
  const play = document.querySelector('.play');
  const highlighted = quietResult && ready && (winningUserId || (pending?.prize && !pending.ownerOnly));
  play.classList.toggle('drawing', drawing && ready);
  play.classList.toggle('quiet-result', Boolean(highlighted));
  ui.set('ticketSources',complete ? message('Alu-aluan {0} · Pembelian {1} · Terdahulu {2}',
    Number(Boolean(user.introAvailable) && !user.pendingGuestReward),user.purchaseTickets ?? 0,user.legacyTickets ?? 0) : '');
  if (ready) $('retryInitBtn').classList.toggle('hidden', screen === 'auth' || (wheelReady && !(needsLogin && allowAutoLogin) && !trialBlocked && !trialPaused));
  $('memberCode').textContent = complete ? user.referralCode || '' : '';
  $('memberTickets').textContent = complete ? String(user.spinTickets) : '0';
  $('recoverGuestBtn').classList.toggle('hidden', !user?.pendingGuestReward);
  $('recoverGuestBtn').disabled = busy || !ready;
  $('refreshAccountBtn').disabled = !ready || busy;
  // Do not flash a welcome wheel while checking a Telegram member or after a failed lookup.
  $('wheelPanel').classList.toggle('hidden', screen !== 'wheel' || needsLogin || (miniApp && !ready));
  $('authPanel').classList.toggle('hidden', screen !== 'auth');
  $('successPanel').classList.toggle('hidden', screen !== 'success');
  ui.set('authActionBtn', complete ? 'Status ahli' : 'Daftar / Log masuk');
  $('authActionBtn').disabled = !ready || busy;
  $('retryInitBtn').disabled = sessionCurrent && (busy || initializing);
  $('ticketCount').textContent = user ? String(user.spinTickets) : token || needsLogin || trialPaused || trialBlocked ? '—' : pending ? '0' : '1';
  $('spinBtn').disabled = needsLogin || trialBlocked || previewLocked || Boolean(user?.pendingGuestReward) || !ready || busy || Boolean(pending) || (!recovering && !trialPaused && (!wheelReady || Boolean(token && (!user || user.spinTickets <= 0))));
  ui.set('spinBtn', needsLogin ? (initializing ? 'Memuatkan aktiviti…' : 'Log masuk semula untuk meneruskan.') :
    user?.pendingGuestReward ? 'Tuntut hadiah percubaan dahulu' : busy ? 'Sedang diproses…' : recovering || trialPaused ? 'Sambung putaran terakhir' : !wheelReady || trialBlocked ? 'Roda tidak tersedia' : pending ? 'Sahkan nombor telefon dahulu' : user && user.spinTickets <= 0 ? 'Tiada baki putaran' : 'Putar sekarang');
  renderMemberActions(user, recovering);
  $('pendingClaimCard').classList.toggle('hidden', !ready || !pending);
  if (pending?.claimed) {
    ui.set('pendingClaimText', 'Putaran ini telah dituntut. Log masuk dengan nombor telefon asal untuk melihat keputusan.');
  } else if (pending?.reserved) {
    ui.set('pendingClaimText', 'Hadiah ini telah dikhaskan. Log masuk dengan nombor telefon asal untuk menuntutnya.');
  } else if (pending?.uncertain) {
    ui.set('pendingClaimText', 'Keputusan belum dapat disahkan. Muat semula halaman atau minta kod pengesahan baharu untuk nombor asal.');
  } else if (ready && pending) {
    ui.set('pendingClaimText', highlighted ? 'Sahkan nombor telefon dalam masa 30 minit selepas putaran.'
      : message('Keputusan direkodkan: {0}. Sahkan nombor telefon dalam masa 30 minit selepas putaran.', prizeText(pending.prize, guestIndex)));
  }
  if (complete) {
    const phone = user.phoneE164;
    $('verifiedPhone').textContent = phone.slice(0, 3) + ' •••• ' + phone.slice(-4);
  } else $('verifiedPhone').textContent = '';
  $('tgLogin').classList.toggle('hidden', !ready || !initData || Boolean(token || pending) || screen !== 'wheel');
  $('tgLogin').disabled = busy || !ready;
  $('connectTg').classList.toggle('hidden', !complete || Boolean(user?.telegramId) || !(initData || botUrl));
  $('connectTg').disabled = busy || !ready;
  ui.set('tgNote', user?.telegramId ? 'Akaun Telegram telah dipautkan.' :
    initData ? 'Selepas dipautkan, akaun Telegram ini boleh digunakan untuk log masuk ke akaun ahli di atas.' :
    botUrl ? 'Untuk memautkan Telegram, buka EVO Club melalui bot, sahkan nombor telefon yang sama dan sahkan pautan akaun.' : '');
  $('switchPhoneBtn').disabled = busy;
  $('closeAuthBtn').disabled = busy;
  $('verifyOtpBtn').disabled = busy || !ready;
  $('authFields').disabled = busy || !ready;
  $('otpPhoneInput').readOnly = busy;
  $('otpCodeInput').readOnly = busy;
  $('claimVerifyBtn').disabled = busy || !ready;
}
function go(next, action, response) {
  if (next === 'success') ui.set('successTitle', memberTitle(action, response));
  screen = next; render(); window.scrollTo(0,0);
  if (next === 'success') $('successPanel').focus();
  if (next === 'auth') $('otpPhoneInput').focus();
  if (next === 'vouchers') {
    $('voucherPanel').focus();
    void vouchers.load();
  }
}
function afterLogin(action, response, { claiming = false, outcome = '' } = {}) {
  const entry = resolveEntry(flow, { afterLogin:true, claiming });
  // Show a previously claimed trial on the requested screen without treating it as a new claim.
  const memberScreen = entry.screen === 'success';
  const notice = memberScreen ? '' : outcome || (response?.isNewMember ? memberTitle(action, response) : '');
  ui.set('claimOutcome', memberScreen ? outcome : '');
  showStatus(notice);
  go(entry.screen, action, response);
  return notice;
}
function openAuth() {
  if (!ready || busy) return;
  if (flow.state.complete) {
    ui.set('claimOutcome', '');
    go('success');
    return;
  }
  salesBanner(); go('auth'); void turnstile.init();
}

// Keep the prize order and the server-selected stop angle, including legacy pools.
// Paint the enamel rim once. Only the dial and its upright captions move.
let rim;
function circle(ctx,x,y,r,fill) {
  ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);ctx.fillStyle=fill;ctx.fill();
}
function steel(ctx, radius) {
  const metal=ctx.createLinearGradient(-radius*.4,-radius,radius*.4,radius);
  for(const [position,color] of [[0,'#ffffff'],[.15,'#aaa6a9'],[.34,'#fefcfa'],[.48,'#b4b1b4'],[.52,'#757176'],[.7,'#e6e3e1'],[.91,'#fff'],[1,'#8b8588']])metal.addColorStop(position,color);
  return metal;
}
function makeRim(){
  const ring=document.createElement('canvas');
  ring.width=ring.height=1000;
  const ctx=ring.getContext('2d');
  ctx.translate(500,493);
  const metal=steel(ctx,490);
  for(const [radius,y,finish] of [[487,18,'#33060a'],[487,10,metal],[487,0,'#e8e8e7'],[483,0,metal],
      [468,0,'#373134'],[465,0,'#8c0711'],[434,0,'#440409'],[431,0,metal],[420,0,'#571014']])
    circle(ctx,0,y,radius,finish);
  for(let i=0;i<36;i++){
    const t=i*Math.PI/18,x=449*Math.cos(t),y=449*Math.sin(t);
    circle(ctx,x,y+2,10,'#4b0709');
    circle(ctx,x,y,8,metal);
    circle(ctx,x,y-1,6,'#fffce9');
    circle(ctx,x-1,y-2,3,'#fff');
  }
  return ring;
}
function drawHub(ctx){
  circle(ctx,0,10,119,'#24030545');
  circle(ctx,0,0,115,'#3e1115');circle(ctx,0,0,111,steel(ctx,110));
  circle(ctx,0,0,98,'#fffdf6');circle(ctx,0,0,94,'#690109');
  const enamel=ctx.createRadialGradient(-22,-53,3,0,0,120);
  enamel.addColorStop(0,'#f43e37');enamel.addColorStop(.62,'#bf0814');enamel.addColorStop(1,'#6a0009');
  circle(ctx,0,-2,89,enamel);
  ctx.save();ctx.transform(1,0,-.125,1,0,0);
  const letters=new Path2D('M-78 -22H-30V-10H-63V-5H-34V5H-63V11H-30V22H-78Z M-25 -22H-10V2L0 11L10 2V-22H25V6L5 23H-5L-25 6Z M31 -22H78V22H31Z M45 -10V10H64V-10Z');
  ctx.fillStyle='#62050c';ctx.translate(0,3);ctx.fill(letters,'evenodd');
  ctx.translate(0,-3);ctx.fillStyle=steel(ctx,26);ctx.fill(letters,'evenodd');ctx.strokeStyle='white';ctx.lineWidth=1.6;ctx.stroke(letters);
  ctx.restore();
}
function drawWheel(){
  const canvas=$('wheelCanvas'),ctx=canvas.getContext('2d');
  ctx.clearRect(0,0,1000,1000);
  const empty=prizes.length===0;
  document.querySelector('.play').classList.toggle('empty-wheel', empty);
  if(canvas.hidden!==empty) canvas.hidden=empty;
  if(!prizes.length) return;
  rim??=makeRim();
  ctx.drawImage(rim,0,0);
  const n=prizes.length, arc=Math.PI*2/n;
  const colors=['#fffaf2','#e03131','#900918','#f5d3cb','#c41724','#fffaf2','#ea3d3a','#8c0c17'];
  ctx.save();ctx.translate(500,493);
  for(let i=0;i<n;i++){
    const start=angle-Math.PI/2+i*arc;
    ctx.beginPath();
    if(n>1)ctx.moveTo(0,0);
    ctx.arc(0,0,420,start,start+arc);
    ctx.closePath();
    const face=ctx.createRadialGradient(0,0,90,0,0,420);
    const tone=i%colors.length;
    face.addColorStop(0,['#dbcabe','#ba0e1e','#650414','#d4a399','#930416','#dbcabe','#b90515','#650414'][tone]);
    face.addColorStop(.48,colors[tone]);
    face.addColorStop(1,['#fffdf9','#f34c42','#a51121','#ffe0d6','#db1e29','#fffdf9','#fc564d','#ac1924'][tone]);
    ctx.fillStyle=face;ctx.fill();
    ctx.strokeStyle='#fffbee';ctx.lineWidth=4;ctx.stroke();
    if(n>1){
      circle(ctx,404*Math.cos(start),404*Math.sin(start),11,'#55131b');
      circle(ctx,404*Math.cos(start),404*Math.sin(start)-3,8,'#fff6e7');
    }
  }
  prizes.forEach((prize,index)=>{
    const a=angle-Math.PI/2+(index+.5)*arc;
    ctx.save();ctx.translate(270*Math.cos(a),270*Math.sin(a));
    const limit=n<=4?261:n===5?225:n===6?199:159;
    const ink=[0,3,5].includes(index%colors.length)?'#870d19':'#fff9ed';
    // Die-cut ticket stamp above each reward.
    ctx.save();ctx.translate(0,-41);ctx.rotate(-.15);
    const stampScale=n>5 ? .82 : 1;
    ctx.scale(stampScale,stampScale);
    ctx.beginPath();ctx.moveTo(-42,-24);ctx.lineTo(42,-24);ctx.lineTo(42,-9);
    ctx.arc(42,0,9,-Math.PI/2,Math.PI/2,true);
    ctx.lineTo(42,24);ctx.lineTo(-42,24);ctx.lineTo(-42,9);
    ctx.arc(-42,0,9,Math.PI/2,-Math.PI/2,true);ctx.closePath();
    ctx.fillStyle=ink;ctx.fill();
    ctx.fillStyle=colors[index%colors.length];
    for(let y=-21;y<=17;y+=11)ctx.fillRect(15,y,4,6);
    ctx.beginPath();
    for(let p=0;p<10;p++){
      const t=p*Math.PI/5-Math.PI/2,r=p%2?8:17;
      ctx.lineTo(-9+Math.cos(t)*r,Math.sin(t)*r);
    }
    ctx.fill();ctx.restore();
    ctx.fillStyle=ink;ctx.textAlign='center';ctx.textBaseline='middle';
    const label=ui.text(prizeText(prize,index,true));
    const amount=label.match(/^RM (\d+\.\d\d)$/);
    ctx.font='900 '+(n<5?63:51)+'px "Segoe UI", Arial, sans-serif';
    if(amount){
      const digits=amount[1],width=ctx.measureText(digits).width;
      ctx.scale(Math.min(1,limit/(width+63)),1);
      ctx.fillText(digits,31,31);
      ctx.font='800 35px Arial, sans-serif';ctx.fillText('RM',-width/2-5,38);
    }else ctx.fillText(label,0,31,limit);
    ctx.restore();
  });
  drawHub(ctx);
  ctx.restore();
  $('wheelPanel').classList.remove('dial-unavailable');
}
async function animate(index, quiet, clickedAt) {
  const start = angle, target = wheelTarget(start, index, prizes.length);
  const began = performance.now();
  // Quiet draws count network time, but leave a short pause after a slow response.
  const duration = quiet ? Math.max(120, 1000 - (began - clickedAt)) : 2200;
  await new Promise(resolve => {
    let done = false, timer, frameId;
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (frameId != null) cancelAnimationFrame(frameId);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', finish);
      // A graphics failure must never discard a confirmed prize or leave a stale pointer.
      if (ready) {
        angle = target % (Math.PI * 2);
        try { drawWheel(); }
        catch { $('wheelPanel').classList.add('dial-unavailable'); }
      }
      resolve();
    }
    function visibility() {
      if (document.hidden) finish();
    }
    function frame(now) {
      if (done) return;
      const t = Math.max(0, (now - began) / duration);
      if (!ready || t >= 1 || document.hidden) return finish();
      try {
        angle = start + (target - start) * (1 - (1 - t) ** 3);
        drawWheel();
        frameId = requestAnimationFrame(frame);
      } catch { finish(); }
    }
    if (document.hidden) return finish();
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', finish);
    timer = setTimeout(finish, quiet ? duration : duration + 250);
    if (!quiet) {
      try { frameId = requestAnimationFrame(frame); } catch { finish(); }
    }
  });
}
// Load the guest gate and slices together. An old preview can still serve members.
function previewPools(data) {
  const compatible = Number.isSafeInteger(data.guestRevision) && data.guestRevision > 0 && typeof data.guestPaused === 'boolean';
  return {
    welcome:data.prizes ?? [], purchase:data.purchasePrizes ?? [], legacy:data.legacyPrizes ?? [],
    guestRevision:compatible ? data.guestRevision : null,
    guestPaused:compatible && data.guestPaused,
  };
}
// The last reservation may have emptied the preview before its response reached
// this browser. During a pause, v2 can return that hold but cannot create one.
function pausedTrialRecovery() {
  const { token, pending, guestAllowed } = flow.state;
  return !token && !pending && guestAllowed && pools.guestPaused && Boolean(pools.guestRevision);
}
// Recovered results are historical. Only a fresh preview may populate the live wheel.
async function reloadAfterReward(notice) {
  selectedPool = null;
  pools = { welcome:[], purchase:[], legacy:[] };
  try {
    const data = await apiRequest('/api/wheel/prizes');
    pools = previewPools(data);
    // Returning from vouchers while awaiting the response can cache the empty pool.
    selectedPool = null;
  } catch (refreshError) {
    // Keep the result visible, but require a fresh preview before spending another ticket.
    const error = errorText(refreshError);
    showStatus(notice ? message('{0} · {1}', notice, message(error)) : error);
  }
}

async function init() {
  if (busy || initializing) return;
  initializing = true;
  ready = false; wheelReady = false; render(); showStatus('Memuatkan aktiviti…'); $('retryInitBtn').classList.add('hidden');
  try {
    const setup = await loadCustomerSetup(apiRequest);
    const { config, wheelError } = setup;
    botUrl = /^[a-zA-Z0-9_]{2,29}bot$/i.test(config.tgBotUsername || '') ? 'https://t.me/' + config.tgBotUsername : '';
    if (config.appEnv === 'staging' && config.smsProvider === 'staging_owner') {
      ui.set('otpInstructions', 'Ujian dalaman: gunakan nombor yang diluluskan dan dapatkan kod daripada pentadbir. Tiada SMS dihantar.');
      ui.set('sendOtpBtn', 'Minta kod ujian');
      ui.set('otpCodeLabel', 'Kod ujian 6 digit');
    }
    pools = previewPools(setup);
    selectedPool = null;
    if (!turnstile) turnstile = createTurnstileController(config, { window, document, language: ui.widgetLanguage, show: value => ui.set('turnstileStatus', value) });
    let loginError = '';
    try { await flow.restore(); }
    catch (error) {
      // The OTP endpoint still understands original claims during a rollback.
      if (!flow.state.pending || error.code !== 'GUEST_CLIENT_UPDATE_REQUIRED') throw error;
      loginError = errorText(error);
    }
    // An unfinished phone claim belongs to its original session. Never exchange it
    // for a Telegram login, even when a new menu link requests a different screen.
    if (allowAutoLogin && !flow.state.token && !flow.state.pending) {
      try {
        if (!initData) throw new Error('Sesi Telegram telah tamat. Buka semula EVO Club atau gunakan nombor telefon.');
        await flow.telegram(initData, false, { automatic:true });
      } catch (error) {
        // Keep OTP and retry available without offering a guest spin on connection/auth failures.
        loginError = errorText(error);
      }
    }
    ui.set('successTitle', memberTitle());
    ui.set('claimOutcome', '');
    ready = true;
    const entry = resolveEntry(flow, { autoLogin:allowAutoLogin && flow.state.complete });
    screen = entry.screen;
    drawWheel(); salesBanner();
    const unavailable = screen === 'wheel' && wheelError && !pools[memberPool(flow.state.user,pools,flow.state.preferPurchase)].length;
    const guestNotice = pausedTrialRecovery() ? 'GUEST_TRIAL_PAUSED' :
      !flow.state.token && !flow.state.pending && flow.state.guestAllowed && pools.welcome.length && !pools.guestRevision && 'GUEST_CLIENT_UPDATE_REQUIRED';
    showStatus(loginError || (guestNotice && errorText({code:guestNotice})) || entry.hint || (unavailable ? 'Roda tidak tersedia buat masa ini. Tekan “Daftar / Log masuk” untuk mengesahkan nombor telefon. Cuba putar semula kemudian.' : ''));
    $('retryInitBtn').classList.toggle('hidden', !wheelError);
    if (screen === 'vouchers') void vouchers.load();
  } catch (error) {
    showStatus(errorText(error)); $('retryInitBtn').classList.remove('hidden');
  } finally {
    initializing = false;
    render();
  }
}
$('retryInitBtn').addEventListener('click', () => flow.sessionCurrent() ? init() : location.reload());
if (!miniApp) {
  function checkSharedSession() {
    const previous = flow.state.pending;
    if (!flow.sessionCurrent() || previous !== flow.state.pending) render();
  }
  window.addEventListener('storage', checkSharedSession);
  window.addEventListener('pageshow', checkSharedSession);
}
async function refreshAccount(announce = true) {
  if (!flow.sessionCurrent() || flow.state.pending?.ownerOnly) return render();
  checkExpiry();
  if (!ready || busy || !flow.state.token) return;
  busy = true; render();
  try {
    await flow.restore();
    if (announce && flow.state.complete) {
      const data = await apiRequest('/api/wheel/prizes');
      pools = previewPools(data);
      selectedPool = null;
    }
    if (!flow.state.complete) {
      ui.set('claimOutcome', '');
      if (screen === 'success') screen = 'wheel';
    }
    if (announce || !flow.state.token) showStatus(flow.state.token ? 'Baki putaran dikemas kini.' : 'Sesi telah tamat. Sahkan nombor telefon semula.');
  } catch (error) { showStatus(errorText(error)); }
  finally { busy = false; render(); }
}
$('recoverGuestBtn').addEventListener('click', async () => {
  if (!ready || busy) return;
  busy = true; render();
  try {
    const reward = await flow.recoverGuest();
    if (reward) {
      rememberDraw(flow.state.user);
      ui.set('claimOutcome', message('Hasil percubaan berjaya dituntut: {0}', prizeText(reward.prize, prizes.findIndex(p => p.id === reward.prize.id))));
      showStatus(''); go('success', 'recover');
      await reloadAfterReward();
    }
  } catch { showStatus('Tuntutan belum berjaya. Cuba lagi kemudian tanpa mendaftar semula.'); }
  finally { busy = false; render(); }
});
$('refreshAccountBtn').addEventListener('click', () => void refreshAccount());
window.addEventListener('focus', () => void refreshAccount(false));
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshAccount(false); });
$('resultVouchers').onclick = $('voucherOpen').onclick = () => {
  if (busy || !flow.state.complete) return;
  go('vouchers');
};
$('voucherBack').onclick = () => go('wheel');
$('authActionBtn').addEventListener('click', openAuth);
$('claimVerifyBtn').addEventListener('click', openAuth);
$('returnWheelBtn').addEventListener('click', () => go('wheel'));
$('closeAuthBtn').addEventListener('click', () => { if (!busy) go('wheel'); });
$('wheelSwitchBtn').onclick = switchAccount;
$('switchPhoneBtn').addEventListener('click', switchAccount);
function switchAccount() {
  if (busy || !ready || !flow.state.complete || !flow.sessionCurrent()) return render();
  allowAutoLogin = false;
  showStatus(''); ui.set('claimOutcome', ''); flow.signOut(); otp = createOtpLifecycle(); $('otpForm').reset();
  ui.set('otpHint', ''); ui.set('authStatus', ''); ui.set('drawResult', '');
  go('wheel'); openAuth();
}
let drawing = false;
let quietResult = false;
$('spinBtn').addEventListener('click', () => spinFrom('spinBtn'));
$('spinAgainBtn').onclick = () => spinFrom('spinAgainBtn');
async function spinFrom(buttonId) {
  const button = $(buttonId);
  if (button.disabled || button.hidden || previewLocked || recoveredUserId || !ready || busy ||
      (!wheelReady && !flow.hasUnresolvedSpin() && !pausedTrialRecovery())) return;
  if (flow.state.complete && (screen !== 'wheel' || !flow.sessionCurrent())) return render();
  if (winningUserId) {
    winningUserId = null;
    ui.set('drawResult', '');
  }
  const recovering = flow.hasUnresolvedSpin();
  const quiet = !recovering && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const clickedAt = performance.now();
  quietResult = false;
  drawing = quiet;
  busy = true; render(); showStatus('');
  // Only the display changes on a slow request. Keep the lock and original recovery key.
  let slowTimer;
  if (quiet) {
    ui.set('drawResult', 'Cabutan sedang berlangsung…');
    slowTimer = setTimeout(() => {
      if (drawing && ready) ui.set('drawResult', 'Menunggu pengesahan keputusan…');
    }, 8000);
  }
  try {
    const prize = await flow.spin(fingerprint, salesVisit.getCode(), pools[selectedPool]?.[0]?.preview, pools.guestRevision);
    if (!prize) return;
    if (slowTimer != null) clearTimeout(slowTimer);
    salesBanner();
    const index = flow.state.pending ? guestPrizeIndex(prize) : prizes.findIndex(p => p.id === prize.id);
    if (!recovering && index >= 0) {
      await animate(index, quiet, clickedAt);
      if (!ready || flow.state.pending?.ownerOnly) return;
      quietResult = quiet;
      winningUserId = flow.state.user?.id ?? null;
    }
    if (flow.state.complete) rememberDraw(flow.state.user);
    const historical = recovering || index < 0;
    if (historical) recoveredUserId = flow.state.user?.id ?? null;
    drawing = false;
    const resultLabel = recoveredUserId ? 'Keputusan putaran terakhir: {0}.'
      : quietResult ? 'Hasil cabutan: {0}' : 'Keputusan direkodkan: {0}.';
    ui.set('drawResult', message(resultLabel, prizeText(prize, index)));
    if (historical) {
      // Hide the previous pointer even while the preview request is in flight.
      if (recoveredUserId) render();
      await reloadAfterReward();
    }
  } catch (error) {
    if (!ready) return;
    if (error.code === 'WHEEL_CHANGED') {
      try {
        if (flow.state.token) await flow.restore();
        const data = await apiRequest('/api/wheel/prizes');
        pools = previewPools(data);
        selectedPool = null;
      } catch (refreshError) { showStatus(errorText(refreshError)); return; }
    }
    if (error.code === 'GUEST_TRIAL_PAUSED') pools.guestPaused = true;
    if (error.code === 'GUEST_CLIENT_UPDATE_REQUIRED') pools.guestRevision = null;
    if (error.code === 'NO_PRIZES_AVAILABLE') {
      wheelReady = false;
      prizes = [];
      drawWheel();
    }
    showStatus(errorText(error));
  } finally {
    if (slowTimer != null) clearTimeout(slowTimer);
    if (drawing) ui.set('drawResult', '');
    drawing = false;
    busy = false;
    render();
  }
}
$('sendOtpBtn').addEventListener('click', async () => {
  if (!flow.sessionCurrent()) return render();
  if (busy || !ready) return;
  const phone = $('otpPhoneInput').value.trim();
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) { ui.set('authStatus', 'Masukkan nombor telefon bermula dengan + dan kod negara, contohnya +60 untuk Malaysia.'); return; }
  let submitted = false;
  busy = true; render(); ui.set('authStatus', '');
  try {
    const turnstileToken = turnstile.takeToken(); submitted = true;
    salesBanner();
    const response = await otp.send(phone, () => apiRequest('/api/auth/otp/send', {
      method: 'POST', body: { phone, turnstileToken, salesCode: flow.salesCode(salesVisit) || undefined },
    }));
    $('otpCodeInput').value = '';
    if (response.provider === 'staging_owner') {
      ui.set('otpHint', message('Rujukan: {0}. Jika nombor ini layak, minta kod daripada pentadbir dalam masa 5 minit. Tiada SMS dihantar.', response.challengeId.slice(-8)));
      ui.set('authStatus', response.salesInactive ? 'Jurujual tidak aktif. Anda masih boleh mendaftar.' : 'Permintaan kod diterima.');
      return;
    }
    ui.set('otpHint', response.debugCode ? message('Kod ujian tempatan: {0}', response.debugCode) : 'Kod dihantar. Semak SMS anda.');
    ui.set('authStatus', response.salesInactive
      ? 'Kod dihantar. Jurujual ini tidak aktif. Anda masih boleh mendaftar tetapi pendaftaran ini tidak dikreditkan kepada jurujual.'
      : 'Kod dihantar.');
  } catch (error) { ui.set('authStatus', errorText(error)); }
  finally { busy = false; if (submitted) turnstile.finishSubmission(); render(); $('otpCodeInput').focus(); }
});
$('otpForm').addEventListener('invalid', (event) => {
  event.preventDefault();
  const first = event.currentTarget.querySelector('input:invalid');
  if (event.target !== first) return;
  ui.set('authStatus', first.id === 'otpPhoneInput'
    ? 'Masukkan nombor telefon dengan kod negara.'
    : 'Masukkan kod pengesahan 6 digit.');
  first.focus();
}, true);
$('otpForm').addEventListener('submit', async (event) => {
  event.preventDefault(); if (busy || !ready) return;
  busy = true; render(); ui.set('authStatus', 'Sedang mengesahkan…');
  try {
    const challenge = otp.forPhone($('otpPhoneInput').value.trim());
    const claiming = Boolean(flow.state.pending);
    const response = await flow.verify(challenge, $('otpCodeInput').value.trim());
    if (response && flow.state.complete) {
      ui.set('drawResult', '');
      const reward = response.claimedReward || response.previousGuestReward;
      let outcome = '';
      if (response.user.pendingGuestReward) {
        outcome = 'Nombor telefon disahkan. Hadiah percubaan masih perlu dituntut.';
      } else if (reward) {
        const label = prizeText(reward.prize, prizes.findIndex(p => p.id === reward.prize.id));
        outcome = message('Hasil putaran percubaan yang telah dituntut: {0}', label);
      } else if (claiming) {
        outcome = 'Tiada hadiah tambahan. Percubaan sudah dituntut atau tamat tempoh.';
      }
      ui.set('authStatus', '');
      const notice = afterLogin('otp', response, { claiming: claiming || Boolean(response.claimedReward), outcome });
      if (reward) {
        rememberDraw(response.user);
        await reloadAfterReward(notice);
      }
    }
  } catch (error) { ui.set('authStatus', errorText(error)); }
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
      if (!account || !window.confirm(ui.text(message('Benarkan akaun Telegram {0} log masuk ke akaun ahli {1}?', account, flow.state.user.referralCode)))) return;
    }
    await flow.telegram(initData, bind);
    if (!bind) ui.set('drawResult', '');
    afterLogin(bind ? 'bind' : 'login');
  } catch (error) { showStatus(errorText(error)); }
  finally { busy = false; render(); }
}
$('tgLogin').addEventListener('click', () => {
  if (!ready || busy || flow.state.token || flow.state.pending) return;
  if (allowAutoLogin && !flow.state.guestAllowed) return init();
  return telegram(false);
});
$('connectTg').addEventListener('click', () => void telegram(true));
void init();
