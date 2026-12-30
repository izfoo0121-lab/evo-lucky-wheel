// @ts-check

/**
 * @typedef {{prize_id: string}} Prize
 * @typedef {{enabled: boolean, daily_limit: number, prizes: Prize[]}} Config
 * @typedef {Prize & {spin_id: string, spin_date: string, remaining_today: number}} Spin
 * @typedef {(path: string, options: RequestInit) => Promise<Response>} Api
 * @typedef {Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>} KeyStore
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is number} */
function count(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100;
}

/** @param {unknown} value @returns {value is Prize} */
function prize(value) {
  return record(value) && typeof value.prize_id === 'string' && !!value.prize_id.trim();
}

/** @param {unknown} value @returns {value is Config} */
function validConfig(value) {
  return record(value) && typeof value.enabled === 'boolean' && count(value.daily_limit)
    && Array.isArray(value.prizes) && value.prizes.every(prize)
    && new Set(value.prizes.map(p => p.prize_id)).size === value.prizes.length;
}

/** @param {unknown} value @returns {value is Spin} */
function validSpin(value) {
  if (!record(value) || !count(value.remaining_today)
      || typeof value.spin_id !== 'string' || !value.spin_id.trim()
      || typeof value.spin_date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value.spin_date)) return false;
  const date = new Date(value.spin_date);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value.spin_date) && prize(value);
}

export class WheelError extends Error {
  /** @param {string} code @param {number} [status] */
  constructor(code, status = 0) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

/** Unverified hint for local storage only. @param {string} initData */
export function storagePartition(initData) {
  try {
    const user = JSON.parse(new URLSearchParams(initData).get('user') || 'null');
    const id = user?.id;
    if ((typeof id === 'string' || Number.isSafeInteger(id)) && /^[1-9]\d*$/.test(id)) return String(id);
  } catch { /* Leave authentication to the route. */ }
  return 'unknown';
}

/** Sectors start at twelve o'clock, clockwise. @param {Prize[]} prizes @param {string} id */
export function stopAngle(prizes, id) {
  const index = prizes.findIndex(p => p.prize_id === id);
  return index < 0 ? null : 360 - (index + 0.5) * 360 / prizes.length;
}

/**
 * @param {{api: Api, initData: string, storage?: KeyStore, mode?: string,
 *          timeoutMs?: number, makeKey?: () => string}} options
 */
export function createDailyWheelFlow({
  api, initData, storage, mode = 'real', timeoutMs = 15000, makeKey = () => crypto.randomUUID(),
}) {
  const slot = 'daily-wheel:pending:' + mode + ':' + storagePartition(initData);
  /** @type {string | null} */
  let pending = null;
  try {
    pending = storage?.getItem(slot) || null;
  } catch { storage = undefined; }

  /** @param {string | null} key */
  function save(key) {
    pending = key;
    try {
      if (key === null) storage?.removeItem(slot);
      else storage?.setItem(slot, key);
    } catch { storage = undefined; }
  }

  /** @param {string} path @param {RequestInit} options @returns {Promise<unknown>} */
  async function request(path, options) {
    const controller = new AbortController();
    async function send() {
      const response = await api('/api/daily-wheel/' + path, { ...options, signal: controller.signal });
      /** @type {unknown} */
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        const error = record(data) ? data.error : null;
        const code = record(error) && typeof error.code === 'string' ? error.code : 'HTTP_ERROR';
        throw new WheelError(code, response.status);
      }
      return data;
    }
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new WheelError('TIMEOUT'));
        controller.abort();
      }, timeoutMs);
    });
    try {
      return await Promise.race([send(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadConfig() {
    const config = await request('config', { method: 'GET' });
    if (!validConfig(config)) throw new WheelError('INVALID_RESPONSE');
    return config;
  }

  async function submit() {
    const key = pending || makeKey();
    save(key);
    try {
      const result = await request('spin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ initData }),
      });
      if (!validSpin(result)) throw new WheelError('INVALID_RESPONSE');
      save(null);
      return result;
    } catch (error) {
      if (error instanceof WheelError && (error.status === 400
          || (error.status === 403 && error.code === 'CAMPAIGN_DISABLED')
          || (error.status === 409 && error.code === 'DAILY_LIMIT_REACHED'))) save(null);
      throw error;
    }
  }

  /** @type {Promise<Spin> | undefined} */
  let inFlight;
  function spin() {
    inFlight ??= submit().finally(() => { inFlight = undefined; });
    return inFlight;
  }

  return { loadConfig, spin, hasPending: () => pending !== null };
}
