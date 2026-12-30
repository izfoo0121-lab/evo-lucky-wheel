import { nowSeconds } from './crypto.ts';

export interface RateLimitCheck {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * D1-backed fixed-window rate limiter so OTP & guest spin limits hold across Worker isolates.
 */
export async function consumeRateLimit(
  db: D1Database,
  bucketKey: string,
  maxCount: number,
  windowSeconds: number
): Promise<RateLimitCheck> {
  const now = nowSeconds();
  const expiresAt = now + windowSeconds;

  const existing = await db
    .prepare('SELECT count, window_start, expires_at FROM rate_limits WHERE bucket_key = ?')
    .bind(bucketKey)
    .first<{ count: number; window_start: number; expires_at: number }>();

  if (!existing || existing.expires_at <= now) {
    await db
      .prepare(
        `INSERT INTO rate_limits (bucket_key, count, window_start, expires_at)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET
           count = 1,
           window_start = excluded.window_start,
           expires_at = excluded.expires_at`
      )
      .bind(bucketKey, now, expiresAt)
      .run();

    return {
      allowed: true,
      remaining: Math.max(0, maxCount - 1),
      retryAfterSeconds: 0,
    };
  }

  if (existing.count >= maxCount) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, existing.expires_at - now),
    };
  }

  await db
    .prepare('UPDATE rate_limits SET count = count + 1 WHERE bucket_key = ?')
    .bind(bucketKey)
    .run();

  return {
    allowed: true,
    remaining: Math.max(0, maxCount - (existing.count + 1)),
    retryAfterSeconds: 0,
  };
}
