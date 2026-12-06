import { AppError, ensureWalletAccount } from '../db/helpers.ts';
import { nowSeconds, randomId } from '../lib/crypto.ts';
import type { WalletRow } from '../types.ts';

export async function getWalletSummary(db: D1Database, userId: string) {
  await ensureWalletAccount(db, userId);

  const wallet = await db
    .prepare('SELECT * FROM wallet_accounts WHERE user_id = ?')
    .bind(userId)
    .first<WalletRow>();

  const invitedCount = await db
    .prepare('SELECT COUNT(*) as cnt FROM users WHERE referred_by_user_id = ?')
    .bind(userId)
    .first<{ cnt: number }>();

  const redeemedInvitees = await db
    .prepare(
      `SELECT COUNT(DISTINCT customer_user_id) as cnt
       FROM redemptions r
       JOIN users u ON u.id = r.customer_user_id
       WHERE u.referred_by_user_id = ?`
    )
    .bind(userId)
    .first<{ cnt: number }>();

  const commissions = await db
    .prepare(
      `SELECT c.id, c.level, c.deal_amount_cents, c.commission_cents, c.status, c.mature_at, c.settled_at, c.created_at,
              u.display_name as source_display_name
       FROM commissions c
       JOIN users u ON u.id = c.source_user_id
       WHERE c.beneficiary_user_id = ?
       ORDER BY c.created_at DESC
       LIMIT 20`
    )
    .bind(userId)
    .all();

  const ledger = await db
    .prepare(
      `SELECT id, entry_type, bucket, delta_cents, balance_after_cents, reference_type, reference_id, created_at
       FROM ledger_entries
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 30`
    )
    .bind(userId)
    .all();

  const withdrawals = await db
    .prepare(
      `SELECT id, amount_cents, payout_channel, payout_account, status, created_at
       FROM withdrawals
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 20`
    )
    .bind(userId)
    .all();

  return {
    wallet: wallet ?? {
      user_id: userId,
      currency: 'USD',
      pending_cents: 0,
      available_cents: 0,
      withdrawn_cents: 0,
      updated_at: nowSeconds(),
    },
    referralStats: {
      invitedCount: invitedCount?.cnt ?? 0,
      redeemedInviteesCount: redeemedInvitees?.cnt ?? 0,
    },
    commissions: commissions.results,
    ledger: ledger.results,
    withdrawals: withdrawals.results,
  };
}

/**
 * Settles mature PENDING commissions into AVAILABLE balance with balanced immutable ledger entries.
 */
export async function settleMatureCommissions(db: D1Database, nowOverride?: number) {
  const now = nowOverride ?? nowSeconds();
  const matureRows = await db
    .prepare(
      `SELECT id, beneficiary_user_id, commission_cents
       FROM commissions
       WHERE status = 'PENDING' AND mature_at <= ?
       LIMIT 100`
    )
    .bind(now)
    .all<{ id: string; beneficiary_user_id: string; commission_cents: number }>();

  let settledCount = 0;
  let settledCents = 0;

  for (const row of matureRows.results) {
    const claimId = randomId('ldg');
    const results = await db.batch([
      // The pending ledger row is a fresh invocation-specific claim. Its balance
      // is calculated inside the transaction before the paired wallet update.
      db.prepare(`INSERT INTO ledger_entries
        (id, user_id, entry_type, bucket, delta_cents, balance_after_cents, reference_type, reference_id, idempotency_key, created_at)
        SELECT ?, w.user_id, 'COMMISSION_SETTLED', 'PENDING', -c.commission_cents,
          w.pending_cents - c.commission_cents, 'commission', c.id, ?, ?
        FROM commissions c JOIN wallet_accounts w ON w.user_id = c.beneficiary_user_id
        WHERE c.id = ? AND c.status = 'PENDING' AND c.mature_at <= ? AND w.pending_cents >= c.commission_cents`)
        .bind(claimId, `comm_settle_p:${row.id}`, now, row.id, now),
      db.prepare(`UPDATE commissions SET status = 'AVAILABLE', settled_at = ?
        WHERE id = ? AND EXISTS (SELECT 1 FROM ledger_entries WHERE id = ?)`)
        .bind(now, row.id, claimId),
      db.prepare(`UPDATE wallet_accounts SET pending_cents = pending_cents - ?,
        available_cents = available_cents + ?, updated_at = ?
        WHERE user_id = ? AND EXISTS (SELECT 1 FROM ledger_entries WHERE id = ?)`)
        .bind(row.commission_cents, row.commission_cents, now, row.beneficiary_user_id, claimId),
      db.prepare(`INSERT INTO ledger_entries
        (id, user_id, entry_type, bucket, delta_cents, balance_after_cents, reference_type, reference_id, idempotency_key, created_at)
        SELECT ?, user_id, 'COMMISSION_SETTLED', 'AVAILABLE', ?, available_cents, 'commission', ?, ?, ?
        FROM wallet_accounts WHERE user_id = ? AND EXISTS (SELECT 1 FROM ledger_entries WHERE id = ?)`)
        .bind(randomId('ldg'), row.commission_cents, row.id, `comm_settle_a:${row.id}`, now, row.beneficiary_user_id, claimId),
    ]);
    if (!results[0]?.meta.changes) continue;

    settledCount++;
    settledCents += row.commission_cents;
  }

  return { settledCount, settledCents };
}

export async function requestWithdrawal(
  db: D1Database,
  userId: string,
  input: {
    amountCents: number;
    payoutChannel: string;
    payoutAccount: string;
    idempotencyKey: string;
  }
) {
  if (!Number.isInteger(input.amountCents) || input.amountCents < 500) {
    throw new AppError(400, 'MIN_WITHDRAWAL', 'Minimum withdrawal amount is $5.00 (500 cents)');
  }
  const channel = input.payoutChannel.trim().toUpperCase();
  const account = input.payoutAccount.trim();
  if (!channel || !account) {
    throw new AppError(400, 'INVALID_PAYOUT_INFO', 'Payout channel and account are required');
  }

  const lookup = () => db.prepare('SELECT * FROM withdrawals WHERE idempotency_key = ?')
    .bind(input.idempotencyKey).first<{
      id: string; user_id: string; amount_cents: number; payout_channel: string;
      payout_account: string; status: string; created_at: number;
    }>();
  const response = (row: NonNullable<Awaited<ReturnType<typeof lookup>>>, replay: boolean) => {
    if (row.user_id !== userId || row.amount_cents !== input.amountCents ||
        row.payout_channel !== channel || row.payout_account !== account) {
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to a different request');
    }
    return { idempotentReplay: replay, withdrawal: {
      id: row.id, amount_cents: row.amount_cents, payout_channel: row.payout_channel,
      payout_account: row.payout_account, status: row.status, created_at: row.created_at,
    } };
  };
  const existing = await lookup();
  if (existing) return response(existing, true);

  const now = nowSeconds();
  const withdrawalId = randomId('wdl');
  // The conditional claim and all balance/ledger writes share one D1 transaction.
  // Every dependent write is gated by this invocation's fresh operation ID.
  let results: D1Result[];
  try {
    results = await db.batch([
      db.prepare(`INSERT INTO withdrawals
        (id, user_id, amount_cents, payout_channel, payout_account, status, idempotency_key, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, 'PENDING', ?, ?, ? FROM wallet_accounts
        WHERE user_id = ? AND available_cents >= ?`)
        .bind(withdrawalId, userId, input.amountCents, channel, account, input.idempotencyKey, now, now, userId, input.amountCents),
      db.prepare(`UPDATE wallet_accounts SET available_cents = available_cents - ?,
        withdrawn_cents = withdrawn_cents + ?, updated_at = ?
        WHERE user_id = ? AND EXISTS (SELECT 1 FROM withdrawals WHERE id = ?)`)
        .bind(input.amountCents, input.amountCents, now, userId, withdrawalId),
      db.prepare(`INSERT INTO ledger_entries
        (id, user_id, entry_type, bucket, delta_cents, balance_after_cents, reference_type, reference_id, idempotency_key, created_at)
        SELECT ?, user_id, 'WITHDRAW_REQUESTED', 'AVAILABLE', ?, available_cents, 'withdrawal', ?, ?, ?
        FROM wallet_accounts WHERE user_id = ? AND EXISTS (SELECT 1 FROM withdrawals WHERE id = ?)`)
        .bind(randomId('ldg'), -input.amountCents, withdrawalId, `wdl_req:${withdrawalId}`, now, userId, withdrawalId),
    ]);
  } catch (error) {
    // Only a duplicate request claim can become a successful replay. Other SQL
    // failures (including later ledger failures) must remain visible to callers.
    if (error instanceof Error && /UNIQUE constraint failed: withdrawals\.idempotency_key/i.test(error.message)) {
      const concurrent = await lookup();
      if (concurrent) return response(concurrent, true);
    }
    throw error;
  }
  if (!results[0]?.meta.changes) {
    const concurrent = await lookup();
    if (concurrent) return response(concurrent, true);
    throw new AppError(400, 'INSUFFICIENT_AVAILABLE_BALANCE', 'Insufficient available balance');
  }
  return response({ id: withdrawalId, user_id: userId, amount_cents: input.amountCents,
    payout_channel: channel, payout_account: account, status: 'PENDING', created_at: now }, false);
}
