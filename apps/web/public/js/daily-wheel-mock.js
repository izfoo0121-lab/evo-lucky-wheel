// @ts-check
import { storagePartition } from './daily-wheel-flow.js';

/** @typedef {'success'|'limit'|'disabled'|'empty'|'expired'|'offline'} Scenario */
/** @typedef {import('./daily-wheel-flow.js').Spin} Spin */

/** @param {string} hostname @param {string} search @returns {Scenario | null} */
export function mockScenario(hostname, search) {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) return null;
  const mode = new URLSearchParams(search).get('mock');
  switch (mode) {
    case 'success': case 'limit': case 'disabled': case 'empty': case 'expired': case 'offline':
      return mode;
    default: return null;
  }
}

/** @param {number} status @param {string} code */
function failure(status, code) {
  return Response.json({ error: { code, message: code } }, { status });
}

/**
 * Session-local ledger survives a refresh after a lost response.
 * @param {Scenario} scenario
 * @param {import('./daily-wheel-flow.js').KeyStore} [session]
 * @returns {import('./daily-wheel-flow.js').Api}
 */
export function createMockApi(scenario, session) {
  const prizes = scenario === 'empty' ? [] : ['Prize_1', 'Prize_2', 'Prize_3'].map(prize_id => ({ prize_id }));
  const config = { enabled: scenario !== 'disabled', daily_limit: 3, prizes };
  /** @type {Map<string, Map<string, Spin>>} */
  const users = new Map();

  return async (path, options) => {
    if (path === '/api/daily-wheel/config' && options.method === 'GET') return Response.json(config);
    if (path !== '/api/daily-wheel/spin' || options.method !== 'POST') return failure(404, 'NOT_FOUND');
    const key = new Headers(options.headers).get('Idempotency-Key');
    if (!key || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) return failure(400, 'INVALID_IDEMPOTENCY_KEY');
    let initData;
    try {
      initData = JSON.parse(String(options.body))?.initData;
    } catch { return failure(400, 'INVALID_BODY'); }
    if (typeof initData !== 'string') return failure(400, 'INVALID_BODY');
    if (scenario === 'expired') return failure(401, 'TG_PROOF_EXPIRED');
    if (!config.enabled) return failure(403, 'CAMPAIGN_DISABLED');
    if (!prizes.length) return failure(503, 'NO_PRIZES_AVAILABLE');

    const slot = 'daily-wheel:mock:' + scenario + ':' + storagePartition(initData);
    let ledger = users.get(slot);
    if (!ledger) {
      try {
        ledger = new Map(JSON.parse(session?.getItem(slot) || '[]'));
      } catch { ledger = new Map(); }
      users.set(slot, ledger);
    }
    const prior = ledger.get(key);
    if (prior) return Response.json(prior);
    const date = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const used = [...ledger.values()].filter(spin => spin.spin_date === date).length;
    if (scenario === 'limit' || used >= config.daily_limit) return failure(409, 'DAILY_LIMIT_REACHED');
    const result = {
      prize_id: prizes[used].prize_id, spin_id: crypto.randomUUID(),
      spin_date: date, remaining_today: config.daily_limit - used - 1,
    };
    ledger.set(key, result);
    try { session?.setItem(slot, JSON.stringify([...ledger])); } catch { /* In-memory ledger still works. */ }
    if (scenario === 'offline' && ledger.size === 1) throw new TypeError('offline');
    return Response.json(result);
  };
}
