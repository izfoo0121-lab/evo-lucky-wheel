// @ts-check
import { createDailyWheelFlow, stopAngle, WheelError } from './daily-wheel-flow.js';
import { celebrate, spinTo } from './daily-wheel-effects.js';
import { createMockApi, mockScenario } from './daily-wheel-mock.js';

/** @param {'localStorage'|'sessionStorage'} name */
function browserStorage(name) {
  try { return window[name]; } catch { return undefined; }
}

// CSS pulse runs twice at 580ms; leave enough time to see both flashes.
const HIGHLIGHT_MS = 1200;

const scenario = mockScenario(location.hostname, location.search);
const initData = new URLSearchParams(location.hash.slice(1)).get('tgWebAppData') || '';
const flow = createDailyWheelFlow({
  initData,
  mode: scenario ? 'mock-' + scenario : 'real',
  storage: browserStorage('localStorage'),
  api: scenario ? createMockApi(scenario, browserStorage('sessionStorage')) : window.fetch.bind(window),
});

/** @param {string} id */
function element(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(id);
  return node;
}
const spin = /** @type {HTMLButtonElement} */ (element('spin'));
const reload = /** @type {HTMLButtonElement} */ (element('reload'));
const status = element('status');
const result = element('result');
const wheel = element('wheel');
const remaining = element('remaining');
const pointer = element('pointer');
const dialog = /** @type {HTMLDialogElement} */ (element('win'));
const canvas = /** @type {HTMLCanvasElement} */ (element('confetti'));
const dismiss = element('dismiss');
const needsLogin = !scenario && !initData;
element('mock').hidden = !scenario;

/** @type {import('./daily-wheel-flow.js').Config | undefined} */
let config;
let blocked = false;
/** @type {'idle' | 'loading' | 'drawing'} */
let phase = 'idle';
let angle = 0;
/** @type {() => void} */
let stopConfetti = () => {};

function clearFeedback() {
  stopConfetti();
  wheel.className = '';
  wheel.style.removeProperty('--highlight');
  result.hidden = true;
  result.textContent = '';
  status.className = '';
}

dialog.addEventListener('close', () => {
  stopConfetti();
  (spin.disabled ? reload : spin).focus();
});
dismiss.addEventListener('click', () => dialog.close());

function controls() {
  const pending = flow.hasPending();
  const busy = phase !== 'idle';
  spin.textContent = phase === 'drawing' ? '抽奖中…' : pending ? '继续上次抽奖' : '开始抽奖';
  spin.disabled = busy || needsLogin || !config || (blocked && !pending);
  reload.disabled = busy;
}

/** @param {import('./daily-wheel-flow.js').Prize[]} prizes */
function draw(prizes) {
  angle = 0;
  wheel.style.transform = '';
  wheel.replaceChildren();
  const colors = ['#ffdaa0', '#a8e4d6', '#ffbda9', '#c8d5ff'];
  const size = prizes.length ? 360 / prizes.length : 0;
  const segments = prizes.map(({ prize_id }, index) => {
    const radians = (index + .5) * size * Math.PI / 180;
    const label = document.createElement('span');
    label.className = 'label';
    // Keep upright neighbours within their centre-to-centre chord.
    if (prizes.length > 5) label.style.width = (54 * Math.sin(Math.PI / prizes.length)) + '%';
    label.style.left = (50 + 30 * Math.sin(radians)) + '%';
    label.style.top = (50 - 30 * Math.cos(radians)) + '%';
    label.textContent = prize_id;
    label.title = prize_id;
    wheel.append(label);
    const color = colors[index % colors.length];
    const end = (index + 1) * size;
    return color + ' ' + (index * size) + 'deg ' + (end - .6) + 'deg, #fff9eb 0 ' + end + 'deg';
  });
  wheel.style.backgroundImage = segments.length ? 'conic-gradient(' + segments.join(',') + ')' : '';
}

/** @param {import('./daily-wheel-flow.js').Prize[]} prizes @param {string} id @param {boolean} reduce */
async function land(prizes, id, reduce) {
  const target = stopAngle(prizes, id);
  if (target === null) return false;
  const labels = wheel.querySelectorAll('.label');
  /** @param {number} degrees @param {number} tilt */
  function paint(degrees, tilt) {
    wheel.style.transform = 'rotate(' + degrees + 'deg)';
    labels.forEach(label => {
      if (label instanceof HTMLElement) label.style.transform = 'rotate(' + -degrees + 'deg)';
    });
    pointer.style.transform = 'rotate(' + tilt + 'deg)';
  }
  if (reduce) {
    angle = target;
    paint(angle, 0);
  } else {
    angle = await spinTo(angle, target, prizes.length, paint);
  }
  const size = 360 / prizes.length;
  const from = prizes.findIndex(prize => prize.prize_id === id) * size;
  wheel.style.setProperty('--highlight',
    'conic-gradient(from ' + from + 'deg, #ffec82 0 ' + size + 'deg, #17363755 0)');
  wheel.className = reduce ? 'won' : 'won pulse';
  return true;
}

/** @param {import('./daily-wheel-flow.js').Spin} outcome @param {boolean} reduce */
function showWin(outcome, reduce) {
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const current = outcome.spin_date === today;
  const title = current ? '恭喜中奖' : '已找回 ' + outcome.spin_date + ' 的结果';
  remaining.textContent = current ? String(outcome.remaining_today) : '待确认';
  if (current && outcome.remaining_today === 0) blocked = true;
  // Only the dialog announces the prize. Keep a non-live copy after dismissal.
  status.textContent = '';
  result.textContent = title + ' · ' + outcome.prize_id;
  result.hidden = false;
  element('win-title').textContent = title;
  element('win-prize').textContent = outcome.prize_id;
  element('win-count').textContent = '今日剩余次数：' + remaining.textContent;
  dialog.showModal();
  dismiss.focus();
  if (!reduce) stopConfetti = celebrate(canvas);
}

/** @type {Record<string, string>} */
const messages = {
  INVALID_BODY: '请求格式有误，请重新加载。',
  INVALID_IDEMPOTENCY_KEY: '请求编号无效，请重新加载。',
  INVALID_TG_PROOF: '身份验证失败，请从 Telegram 重新打开。',
  TG_PROOF_EXPIRED: '登录已过期，请从 Telegram 重新打开。',
  TG_CONFIG_MISSING: '身份验证服务暂不可用。',
  CAMPAIGN_DISABLED: '转盘暂未开启。',
  DAILY_LIMIT_REACHED: '今日次数已用完。',
  NO_PRIZES_AVAILABLE: '暂无可抽奖品。',
  STOCK_CONTENTION: '奖品库存正在更新。',
  INTERNAL_ERROR: '服务暂时不可用。',
  TIMEOUT: '请求超时。',
  INVALID_RESPONSE: '返回数据异常。',
};

/** @param {unknown} error @param {boolean} loading */
function showError(error, loading) {
  const failure = error instanceof WheelError ? error : null;
  const code = failure?.code || '';
  const message = Object.hasOwn(messages, code) ? messages[code]
    : failure ? '服务暂时不可用。' : '网络连接失败。';
  if (failure?.status === 401) {
    status.className = 'login';
    status.textContent = '需重新登录。' + (code === 'TG_PROOF_EXPIRED'
      ? messages.TG_PROOF_EXPIRED : messages.INVALID_TG_PROOF);
  } else if (loading) {
    status.className = 'retry';
    status.textContent = message + '转盘加载失败，请重新加载。';
  } else if (!flow.hasPending() || code === 'NO_PRIZES_AVAILABLE') {
    if (code === 'DAILY_LIMIT_REACHED') remaining.textContent = '0';
    if (failure?.status === 409 || failure?.status === 403) blocked = true;
    status.className = 'unavailable';
    status.textContent = message;
  } else {
    remaining.textContent = '待确认';
    status.className = 'retry';
    status.textContent = message + '结果待确认，可用原请求重试，不会重复扣次。';
  }
}

async function load() {
  if (phase !== 'idle') return;
  phase = 'loading';
  controls();
  clearFeedback();
  status.textContent = '正在加载转盘…';
  remaining.textContent = '待确认';
  element('limit').textContent = '—';
  try {
    config = await flow.loadConfig();
    draw(config.prizes);
    element('limit').textContent = String(config.daily_limit);
    if (!config.daily_limit) remaining.textContent = '0';
    const reason = !config.enabled ? messages.CAMPAIGN_DISABLED
      : !config.daily_limit ? messages.DAILY_LIMIT_REACHED
      : !config.prizes.length ? messages.NO_PRIZES_AVAILABLE : '';
    blocked = !!reason;
    status.className = flow.hasPending() ? 'retry' : reason ? 'unavailable' : '';
    status.textContent = flow.hasPending() ? '上次结果待确认，会用原请求重试，不会重复扣次。'
      : reason || '抽奖后显示剩余次数。';
  } catch (error) {
    config = undefined;
    draw([]);
    showError(error, true);
  } finally {
    if (needsLogin) {
      status.className = 'login';
      status.textContent = '请从 Telegram 打开此页面后抽奖。';
    }
    phase = 'idle';
    controls();
  }
}

async function submit() {
  if (!config || spin.disabled) return;
  phase = 'drawing';
  controls();
  clearFeedback();
  status.textContent = '正在确认抽奖结果…';
  try {
    const outcome = await flow.spin().catch(error => {
      showError(error, false);
      return null;
    });
    if (!outcome) return;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const highlighted = await land(config.prizes, outcome.prize_id, reduce);
    if (highlighted && !reduce) await new Promise(resolve => setTimeout(resolve, HIGHLIGHT_MS));
    showWin(outcome, reduce);
  } finally {
    phase = 'idle';
    controls();
  }
}

reload.addEventListener('click', load);
spin.addEventListener('click', submit);
void load();
