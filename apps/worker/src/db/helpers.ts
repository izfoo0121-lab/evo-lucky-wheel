import { nowSeconds } from '../lib/crypto.ts';

export class AppError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function ensureWalletAccount(db: D1Database, userId: string): Promise<void> {
  const now = nowSeconds();
  await db
    .prepare(
      `INSERT OR IGNORE INTO wallet_accounts (user_id, currency, pending_cents, available_cents, withdrawn_cents, updated_at)
       VALUES (?, 'USD', 0, 0, 0, ?)`
    )
    .bind(userId, now)
    .run();
}
