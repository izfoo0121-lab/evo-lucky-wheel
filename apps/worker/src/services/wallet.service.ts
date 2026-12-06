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
    const updComm = await db
      .prepare(
        `UPDATE commissions SET status = 'AVAILABLE', settled_at = ?
         WHERE id = ? AND status = 'PENDING'`
      )
      .bind(now, row.id)
      .run();
    if (!updComm.meta.changes) continue;

    await ensureWalletAccount(db, row.beneficiary_user_id);
    const updWallet = await db
      .prepare(
        `UPDATE wallet_accounts
         SET pending_cents = pending_cents - ?,
             available_cents = available_cents + ?,
             updated_at = ?
         WHERE user_id = ? AND pending_cents >= ?`
      )
      .bind(row.commission_cents, row.commission_cents, now, row.beneficiary_user_id, row.commission_cents)
      .run();

    if (!updWallet.meta.changes) {
      // Revert commission state on unexpected balance anomaly
      await db
        .prepare("UPDATE commissions SET status = 'PENDING', settled_at = NULL WHERE id = ?")
        .bind(row.id)
        .run();
      continue;
    }

    const walletAfter = await db
      .prepare('SELECT pending_cents, available_cents FROM wallet_accounts WHERE user_id = ?')
      .bind(row.beneficiary_user_id)
      .first<{ pending_cents: number; available_cents: number }>();

    await db
      .prepare(
        `INSERT OR IGNORE INTO ledger_entries
         (id, user_id, entry_type, bucket, delta_cents, balance_after_cents, reference_type, reference_id, idempotency_key, created_at)
         VALUES (?, ?, 'COMMISSION_SETTLED', 'PENDING', ?, ?, 'commission', ?, ?, ?)`
      )
      .bind(
        randomId('ldg'),
        row.beneficiary_user_id,
        -row.commission_cents,
        walletAfter?.pending_cents ?? 0,
        row.id,
        `comm_settle_p:${row.id}`,
        now
      )
      .run();

    await db
      .prepare(
        `INSERT OR IGNORE INTO ledger_entries
         (id, user_id, entry_type, bucket, delta_cents, balance_after_cents, reference_type, reference_id, idempotency_key, created_at)
         VALUES (?, ?, 'COMMISSION_SETTLED', 'AVAILABLE', ?, ?, 'commission', ?, ?, ?)`
      )
      .bind(
        randomId('ldg'),
        row.beneficiary_user_id,
        row.commission_cents,
        walletAfter?.available_cents ?? row.commission_cents,
        row.id,
        `comm_settle_a:${row.id}`,
        now
      )
      .run();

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

  const existing = await db
    .prepare('SELECT * FROM withdrawals WHERE idempotency_key = ?')
    .bind(input.idempotencyKey)
    .first();
  if (existing) {
    return { idempotentReplay: true, withdrawal: existing };
  }

  await ensureWalletAccount(db, userId);
  const now = nowSeconds();

  const deduct = await db
    .prepare(
      `UPDATE wallet_accounts
       SET available_cents = available_cents - ?,
           withdrawn_cents = withdrawn_cents + ?,
           updated_at = ?
       WHERE user_id = ? AND available_cents >= ?`
    )
      .bind(input.amountCents, input.amountCents, now, userId, input.amountCents)
      .run();

  if (!deduct.meta.changes) {
    throw new AppError(400, 'INSUFFICIENT_AVAILABLE_BALANCE', 'Insufficient available balance');
  }

  const withdrawalId = randomId('wdl');
  await db
    .prepare(
      `INSERT INTO withdrawals (id, user_id, amount_cents, payout_channel, payout_account, status, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`
    )
    .bind(withdrawalId, userId, input.amountCents, channel, account, input.idempotencyKey, now, now)
    .run();

  const walletAfter = await db
    .prepare('SELECT available_cents FROM wallet_accounts WHERE user_id = ?')
    .bind(userId)
    .first<{ available_cents: number }>();

  await db
    .prepare(
      `INSERT INTO ledger_entries
       (id, user_id, entry_type, bucket, delta_cents, balance_after_cents, reference_type, reference_id, idempotency_key, created_at)
       VALUES (?, ?, 'WITHDRAW_REQUESTED', 'AVAILABLE', ?, ?, 'withdrawal', ?, ?, ?)`
    )
    .bind(
      randomId('ldg'),
      userId,
      -input.amountCents,
      walletAfter?.available_cents ?? 0,
      withdrawalId,
      `wdl_req:${withdrawalId}`,
      now
    )
    .run();

  return {
    idempotentReplay: false,
    withdrawal: {
      id: withdrawalId,
      amount_cents: input.amountCents,
      payout_channel: channel,
      payout_account: account,
      status: 'PENDING',
      created_at: now,
    },
  };
}
