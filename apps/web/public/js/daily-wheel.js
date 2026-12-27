// @ts-check
import { createDailyWheelFlow, stopAngle, WheelError } from './daily-wheel-flow.js';
import { createMockApi, mockScenario } from './daily-wheel-mock.js';

/** @param {'localStorage'|'sessionStorage'} name */
function browserStorage(name) {
  try { return window[name]; } catch { return undefined; }
}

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
const needsLogin = !scenario && !initData;
element('mock').hidden = !scenario;

/** @type {import('./daily-wheel-flow.js').Config | undefined} */
let config;
let blocked = false;
let busy = false;
let angle = 0;

function controls() {
  const pending = flow.hasPending();
  spin.textContent = pending ? '继续上次抽奖' : '开始抽奖';
  spin.disabled = busy || needsLogin || !config || (blocked && !pending);
  reload.disabled = busy;
}

/** @param {import('./daily-wheel-flow.js').Prize[]} prizes */
function draw(prizes) {
  angle = 0;
  wheel.style.transform = '';
  wheel.replaceChildren();
  const colors = ['#ffdaa0', '#a8e4d6', '#ffbda9', '#c8d5ff'];
  const size = 360 / prizes.length;
  const segments = prizes.map(({ prize_id }, index) => {
    const radians = (index + .5) * size * Math.PI / 180;
    const label = document.createElement('span');
    label.className = 'label';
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

/** @param {number} target */
async function land(target) {
  const start = angle;
  angle = target;
  const labels = Array.from(wheel.querySelectorAll('.label'));
  const nodes = [wheel, ...labels];
  const end = start + 1080 + (target - start + 360) % 360;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const animations = nodes.map((node, index) => {
    // Counter-rotate each label so its text stays upright.
    const direction = index ? -1 : 1;
    /** @param {number} degrees */
    const rotate = degrees => 'rotate(' + direction * degrees + 'deg)';
    if (node instanceof HTMLElement) node.style.transform = rotate(target);
    if (reduce || !node.animate) return;
    return node.animate([{ transform: rotate(start) }, { transform: rotate(end) }],
      { duration: 2250, easing: 'cubic-bezier(.16,.68,.22,1)' }).finished;
  });
  await Promise.allSettled(animations);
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
  TIMEOUT: '请求超时，结果待确认。',
  INVALID_RESPONSE: '返回数据异常，结果待确认。',
};

async function load() {
  busy = true;
  controls();
  status.textContent = '正在加载转盘…';
  result.hidden = true;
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
    status.textContent = flow.hasPending() ? '上次结果待确认，会用原请求重试，不会重复扣次。'
      : reason || '抽奖后显示剩余次数。';
  } catch {
    config = undefined;
    draw([]);
    status.textContent = '转盘加载失败，请重新加载。';
  } finally {
    if (needsLogin) status.textContent = '请从 Telegram 打开此页面后抽奖。';
    busy = false;
    controls();
  }
}

async function submit() {
  if (!config || spin.disabled) return;
  busy = true;
  controls();
  status.textContent = '正在确认抽奖结果…';
  result.hidden = true;
  result.textContent = '';
  try {
    const outcome = await flow.spin();
    const target = stopAngle(config.prizes, outcome.prize_id);
    if (target !== null) await land(target);
    const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const current = outcome.spin_date === today;
    remaining.textContent = current ? String(outcome.remaining_today) : '待确认';
    blocked = !config.enabled || !config.prizes.length || !config.daily_limit
      || (current && outcome.remaining_today === 0);
    status.textContent = current ? '抽奖完成' : '已找回 ' + outcome.spin_date + ' 的结果';
    result.textContent = '抽奖结果：' + outcome.prize_id;
    result.hidden = false;
  } catch (error) {
    if (error instanceof WheelError && !flow.hasPending()) {
      if (error.status === 409) remaining.textContent = '0';
      if (error.status === 409 || error.status === 403) blocked = true;
    }
    const message = error instanceof WheelError && Object.hasOwn(messages, error.code)
      ? messages[error.code] : '暂时无法确认结果。';
    status.textContent = message + (flow.hasPending() ? '会用原请求重试，不会重复扣次。' : '');
  } finally {
    busy = false;
    controls();
  }
}

reload.addEventListener('click', load);
spin.addEventListener('click', submit);
void load();
