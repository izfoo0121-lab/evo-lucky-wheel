import { apiRequest } from './api.js';
import { createTurnstileController } from './turnstile.js';
import { createSalesVisit, createOtpLifecycle } from './sales-attribution.js';
import { createCustomerFlow, loadCustomerSetup, prizeLabel, wheelTarget } from './customer-flow.js';

const $ = (id) => document.getElementById(id);
let local, session;
try { local = window.localStorage; } catch { /* In-memory flow remains available. */ }
try { session = window.sessionStorage; } catch { /* Explicit sales link remains available. */ }
const salesVisit = createSalesVisit(window.location.search, session);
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
    OTP_INVALID: '验证码不正确，请检查后重试。', OTP_EXPIRED: '验证码已过期，请重新发送。',
    NO_SPIN_TICKETS: '当前没有可用抽奖机会。', GUEST_ALREADY_CLAIMED: '本次体验已完成，请验证手机号登录。',
    INVALID_PHONE: '请输入含国家区号的有效手机号。', RATE_LIMITED: '操作过于频繁，请稍后重试。',
    OTP_COOLDOWN: '验证码已发送，请等待一分钟后再试。',
    OTP_PHONE_LIMIT: '此手机号的验证码请求已达上限，请稍后重试。',
    OTP_IP_LIMIT: '当前网络的请求过于频繁，请稍后重试。',
    OTP_LOCKED: '验证次数已达上限或验证码已失效，请重新发送。',
    OTP_ALREADY_USED: '验证码已使用，请重新发送。', OTP_NOT_FOUND: '请重新发送验证码。',
    OTP_CONCURRENT_USE: '验证码已使用或已过期，请重新发送。',
    INVALID_OTP_FORMAT: '请输入有效的短信验证码。',
    SALESMAN_LINK_INVALID: '邀请链接无效或已停用，请向销售员索取有效链接。',
    TURNSTILE_FAILED: '安全验证失败，请重试。', USER_SUSPENDED: '此账号暂不可用，请联系活动方。',
  };
  return messages[error.code] || (error instanceof TypeError ? '网络连接失败，请检查网络后重试。' : error.message) || '操作失败，请重试。';
}
function showStatus(text) {
  $('pageStatus').textContent = text;
  $('pageStatus').classList.toggle('hidden', !text);
}
function salesBanner() {
  const code = salesVisit.getCode();
  const hasLink = new URLSearchParams(location.search).has('sales');
  $('salesBanner').classList.toggle('hidden', !code && !hasLink);
  $('salesBanner').textContent = code
    ? `邀请代码：${code}。请使用手机号完成注册；已有账号不会重复计入新增注册。`
    : '邀请链接无效或已过期，请重新打开销售员提供的链接。';
}
function render() {
  const { user, token, pending, complete } = flow.state;
  $('memberPanel').classList.toggle('hidden', !complete);
  $('memberCode').textContent = complete ? user.referralCode || '' : '';
  $('memberTickets').textContent = complete ? String(user.spinTickets) : '0';
  $('refreshAccountBtn').disabled = !ready || busy;
  $('wheelPanel').classList.toggle('hidden', screen !== 'wheel');
  $('authPanel').classList.toggle('hidden', screen !== 'auth');
  $('successPanel').classList.toggle('hidden', screen !== 'success');
  $('authActionBtn').textContent = complete ? '查看注册状态' : '手机注册 / 登录';
  $('authActionBtn').disabled = !ready || busy;
  $('retryInitBtn').disabled = busy;
  $('ticketCount').textContent = user ? String(user.spinTickets) : token ? '—' : pending ? '0' : '1';
  $('spinBtn').disabled = !ready || !wheelReady || busy || Boolean(pending) || Boolean(token && (!user || user.spinTickets <= 0));
  $('spinBtn').textContent = busy ? '处理中…' : !wheelReady ? '转盘暂不可用' : pending ? '请先完成手机号验证' : user && user.spinTickets <= 0 ? '暂无抽奖机会' : '开始抽奖';
  $('pendingClaimCard').classList.toggle('hidden', !pending);
  if (pending) {
    const index = prizes.findIndex(p => p.id === pending.prize?.id);
    $('pendingClaimText').textContent = `${prizeLabel(pending.prize, index)}，抽奖结果已记录。请及时完成手机号验证；结果关联以服务器有效期为准。`;
  }
  if (complete) {
    const phone = user.phoneE164;
    $('verifiedPhone').textContent = phone.slice(0, 3) + ' •••• ' + phone.slice(-4);
  }
  $('switchPhoneBtn').disabled = busy;
  $('closeAuthBtn').disabled = busy;
  $('verifyOtpBtn').disabled = busy || !ready;
  $('authFields').disabled = busy || !ready;
  $('otpPhoneInput').readOnly = busy;
  $('otpCodeInput').readOnly = busy;
  $('claimVerifyBtn').disabled = busy || !ready;
}
function go(next) {
  screen = next; render();
  if (next === 'success') $('successPanel').focus();
  if (next === 'auth') $('otpPhoneInput').focus();
}
function openAuth() {
  if (!ready || busy) return;
  if (flow.state.complete) { go('success'); return; }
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
    ctx.fillText(prizeLabel(prize, index), radius - 26, 7); ctx.restore();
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
  ready = false; wheelReady = false; render(); showStatus('正在加载活动…'); $('retryInitBtn').classList.add('hidden');
  try {
    const { config, prizes: availablePrizes, wheelError } = await loadCustomerSetup(apiRequest);
    prizes = availablePrizes;
    wheelReady = !wheelError;
    if (!turnstile) turnstile = createTurnstileController(config);
    await flow.restore();
    ready = true; screen = flow.state.complete ? 'success' : 'wheel';
    drawWheel(); salesBanner();
    showStatus(wheelError ? '转盘暂不可用，你仍可点击“手机注册 / 登录”完成手机号验证。请稍后重试转盘。' : '');
    $('retryInitBtn').classList.toggle('hidden', !wheelError);
    render();
  } catch (error) {
    showStatus(errorText(error)); $('retryInitBtn').classList.remove('hidden'); render();
  }
}
$('retryInitBtn').addEventListener('click', init);
async function refreshAccount(announce = true) {
  if (!ready || busy || !flow.state.token) return;
  busy = true; render();
  try {
    await flow.restore();
    if (!flow.state.complete && screen === 'success') screen = 'wheel';
    if (announce) showStatus(flow.state.token ? '抽奖机会已更新。' : '登录已过期，请重新验证手机号。');
  } catch (error) { showStatus(errorText(error)); }
  finally { busy = false; render(); }
}
$('refreshAccountBtn').addEventListener('click', () => void refreshAccount());
window.addEventListener('focus', () => void refreshAccount(false));
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshAccount(false); });
$('authActionBtn').addEventListener('click', openAuth);
$('claimVerifyBtn').addEventListener('click', openAuth);
$('returnWheelBtn').addEventListener('click', () => go('wheel'));
$('closeAuthBtn').addEventListener('click', () => { if (!busy) go('wheel'); });
$('switchPhoneBtn').addEventListener('click', () => {
  if (busy) return;
  flow.signOut(); otp = createOtpLifecycle(); $('otpForm').reset();
  $('otpHint').textContent = ''; $('authStatus').textContent = ''; $('drawResult').textContent = '';
  go('wheel'); openAuth();
});
$('spinBtn').addEventListener('click', async () => {
  if (!ready || !wheelReady || busy) return;
  busy = true; render(); showStatus('');
  try {
    const prize = await flow.spin(fingerprint);
    if (!prize) return;
    await animate(prize);
    $('drawResult').textContent = `${prizeLabel(prize, prizes.findIndex(p => p.id === prize.id))}，抽奖结果已记录。`;
  } catch (error) { showStatus(errorText(error)); }
  finally { busy = false; render(); }
});
$('sendOtpBtn').addEventListener('click', async () => {
  if (busy || !ready) return;
  const phone = $('otpPhoneInput').value.trim();
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) { $('authStatus').textContent = '请输入含国家区号的手机号，例如以 + 开头。'; return; }
  let submitted = false;
  busy = true; render(); $('authStatus').textContent = '';
  try {
    const turnstileToken = turnstile.takeToken(); submitted = true;
    salesBanner();
    const response = await otp.send(phone, () => apiRequest('/api/auth/otp/send', {
      method: 'POST', body: { phone, turnstileToken, salesCode: salesVisit.getCode() || undefined },
    }));
    $('otpCodeInput').value = '';
    $('otpHint').textContent = response.debugCode ? `本地测试验证码：${response.debugCode}` : '验证码已发送，请查看短信。';
    $('authStatus').textContent = '验证码已发送。';
  } catch (error) { $('authStatus').textContent = errorText(error); }
  finally { busy = false; if (submitted) turnstile.finishSubmission(); render(); $('otpCodeInput').focus(); }
});
$('otpForm').addEventListener('submit', async (event) => {
  event.preventDefault(); if (busy || !ready) return;
  busy = true; render(); $('authStatus').textContent = '正在验证…';
  try {
    const challenge = otp.forPhone($('otpPhoneInput').value.trim());
    const response = await flow.verify(challenge, $('otpCodeInput').value.trim());
    if (response && flow.state.complete) { $('authStatus').textContent = ''; showStatus(''); go('success'); }
  } catch (error) { $('authStatus').textContent = errorText(error); }
  finally { busy = false; render(); }
});
void init();
