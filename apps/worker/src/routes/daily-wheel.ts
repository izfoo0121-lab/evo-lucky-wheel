import { Hono } from 'hono';
import { AppError } from '../db/helpers.ts';
import { nowSeconds } from '../lib/crypto.ts';
import { verifyTelegramMiniAppInitData } from '../lib/telegram.ts';
import type { AppContextEnv } from '../middleware/auth.ts';
import { dailyWheelConfig, spinDailyWheel } from '../services/daily-wheel.service.ts';

export const dailyWheelRoutes = new Hono<AppContextEnv>();

dailyWheelRoutes.get('/config', async (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json(await dailyWheelConfig(c.env.DB));
});

dailyWheelRoutes.post('/spin', async (c) => {
  c.header('Cache-Control', 'no-store');
  const now = nowSeconds();
  const key = c.req.header('Idempotency-Key');
  if (!key || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    throw new AppError(400, 'INVALID_IDEMPOTENCY_KEY', 'Invalid Idempotency-Key');
  }

  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'INVALID_BODY', 'Expected a JSON object');
  }
  const initData = 'initData' in body ? body.initData : '';
  if (typeof initData !== 'string') {
    throw new AppError(400, 'INVALID_BODY', 'Expected an initData string');
  }
  const token = c.env.TG_BOT_TOKEN;
  if (!token?.trim()) {
    throw new AppError(503, 'TG_CONFIG_MISSING', 'Authentication unavailable');
  }
  const user = await verifyTelegramMiniAppInitData(initData, token, undefined, now);
  if (!user || !/^[1-9][0-9]*$/.test(user.id)) {
    throw new AppError(401, 'INVALID_TG_PROOF', 'Invalid initData');
  }
  return c.json(await spinDailyWheel(c.env.DB, user.id, key, now));
});
