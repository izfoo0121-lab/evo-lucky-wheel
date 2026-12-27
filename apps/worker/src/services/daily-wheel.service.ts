import { AppError } from '../db/helpers.ts';
import { randomId, secureRandomInt } from '../lib/crypto.ts';

const available = `is_active = 1 AND weight > 0 AND (stock_total IS NULL OR stock_used < stock_total)`;
const maxAttempts = 4;

export async function dailyWheelConfig(db: D1Database) {
  const config = await db.prepare('SELECT enabled, daily_limit FROM daily_wheel_config WHERE id = 1')
    .first<{ enabled: number; daily_limit: number }>();
  const prizes = await db.prepare(`SELECT prize_id FROM daily_wheel_prizes
    WHERE is_active = 1 ORDER BY sort_order, prize_id`).all<{ prize_id: string }>();
  return {
    enabled: config?.enabled === 1,
    daily_limit: config?.daily_limit ?? 0,
    prizes: prizes.results,
  };
}

// secureRandomInt draws one 32-bit word. Compose words if the configured
// weights exceed that range, rejecting the unused tail to preserve the odds.
function rollBelow(total: bigint): bigint {
  const range = 0x100000000n;
  if (total <= range) return BigInt(secureRandomInt(Number(total)));
  const upper = (total + range - 1n) / range;
  for (;;) {
    const roll = rollBelow(upper) * range + BigInt(secureRandomInt(Number(range)));
    if (roll < total) return roll;
  }
}

type Prize = { prize_id: string; weight: string };

function pickPrize(prizes: Prize[]): string {
  let roll = rollBelow(prizes.reduce((sum, p) => sum + BigInt(p.weight), 0n));
  for (const prize of prizes) {
    roll -= BigInt(prize.weight);
    if (roll < 0n) return prize.prize_id;
  }
  throw new Error('Invalid daily wheel weights');
}

type Spin = { spin_id: string; spin_date: string; prize_id: string; remaining_today: number };
type OutcomeRow = { enabled: number; remaining_today: number } &
  (Spin | { spin_id: null; spin_date: null; prize_id: null });

// Look up the key across all dates before deciding whether a new spin is
// allowed. A replay uses the original day's log even after midnight.
async function readOutcome(db: D1Database, userId: string, key: string, date: string): Promise<Spin | null> {
  const row = await db.prepare(`SELECT c.enabled, r.spin_id, r.spin_date, r.prize_id,
      MAX(0, c.daily_limit - COALESCE(l.spin_count, 0)) AS remaining_today
    FROM daily_wheel_config c
    LEFT JOIN spin_results r ON r.telegram_user_id = ? AND r.request_id = ?
    LEFT JOIN spin_logs l ON l.telegram_user_id = ? AND l.spin_date = COALESCE(r.spin_date, ?)
    WHERE c.id = 1`).bind(userId, key, userId, date)
    .first<OutcomeRow>();
  if (row?.spin_id != null) {
    const { spin_id, spin_date, prize_id, remaining_today } = row;
    return { spin_id, spin_date, prize_id, remaining_today };
  }
  if (!row?.enabled) throw new AppError(403, 'CAMPAIGN_DISABLED', 'Daily wheel disabled');
  if (!row.remaining_today) throw new AppError(409, 'DAILY_LIMIT_REACHED', 'Daily limit reached');
  return null;
}

export async function spinDailyWheel(db: D1Database, userId: string, key: string, now: number): Promise<Spin> {
  const date = new Date((now + 8 * 3600) * 1000).toISOString().slice(0, 10);
  const existing = await readOutcome(db, userId, key, date);
  if (existing) return existing;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const prizes = await db.prepare(`SELECT prize_id, CAST(weight AS TEXT) AS weight
      FROM daily_wheel_prizes WHERE ${available} ORDER BY sort_order, prize_id`).all<Prize>();
    if (!prizes.results.length) {
      // Another request with this key may have taken the last item.
      const replay = await readOutcome(db, userId, key, date);
      if (replay) return replay;
      throw new AppError(503, 'NO_PRIZES_AVAILABLE', 'No prizes available');
    }
    const prizeId = pickPrize(prizes.results);
    const spinId = randomId('daily');

    // Only the upsert can admit a spin. Its fresh last_spin_id guards both
    // dependent writes inside the same transaction, including on retries.
    await db.batch([
      db.prepare(`INSERT INTO spin_logs
          (telegram_user_id, spin_date, spin_count, last_spin_id, created_at, updated_at)
        SELECT ?, ?, 1, ?, ?, ? FROM daily_wheel_config
        WHERE id = 1 AND enabled = 1 AND daily_limit > 0
          AND EXISTS (SELECT 1 FROM daily_wheel_prizes WHERE prize_id = ? AND ${available})
          AND NOT EXISTS (SELECT 1 FROM spin_results WHERE telegram_user_id = ? AND request_id = ?)
        ON CONFLICT(telegram_user_id, spin_date) DO UPDATE SET
          spin_count = spin_logs.spin_count + 1,
          last_spin_id = excluded.last_spin_id,
          updated_at = excluded.updated_at
        WHERE spin_logs.spin_count < (SELECT daily_limit FROM daily_wheel_config WHERE id = 1)`)
        .bind(userId, date, spinId, now, now, prizeId, userId, key),
      db.prepare(`INSERT INTO spin_results
          (spin_id, telegram_user_id, spin_date, spin_no, prize_id, request_id, created_at)
        SELECT last_spin_id, telegram_user_id, spin_date, spin_count, ?, ?, updated_at
        FROM spin_logs WHERE telegram_user_id = ? AND spin_date = ? AND last_spin_id = ?`)
        .bind(prizeId, key, userId, date, spinId),
      db.prepare(`UPDATE daily_wheel_prizes SET stock_used = stock_used + 1
        WHERE prize_id = ? AND EXISTS (SELECT 1 FROM spin_logs
          WHERE telegram_user_id = ? AND spin_date = ? AND last_spin_id = ?)`)
        .bind(prizeId, userId, date, spinId),
    ]);

    const result = await readOutcome(db, userId, key, date);
    if (result) return result;
  }
  throw new AppError(503, 'STOCK_CONTENTION', 'Retry with the same Idempotency-Key');
}
