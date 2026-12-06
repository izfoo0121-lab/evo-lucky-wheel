import { Hono } from 'hono';
import { AppError } from '../db/helpers.ts';
import type { TelegramLoginWidgetPayload } from '../lib/telegram.ts';
import { requireUserAuth, type AppContextEnv } from '../middleware/auth.ts';
import {
  bindTelegramToUser,
  loginWithTelegramMiniApp,
  loginWithTelegramWidget,
  sanitizeUser,
  sendOtpChallenge,
  verifyOtpAndLogin,
} from '../services/auth.service.ts';
import type { UserRow } from '../types.ts';

export const authRoutes = new Hono<AppContextEnv>();

authRoutes.get('/config', (c) => {
  return c.json({
    appEnv: c.env.APP_ENV || 'local',
    smsProvider: c.env.SMS_PROVIDER || 'mock',
    turnstileMode: c.env.TURNSTILE_MODE || 'mock',
    turnstileSiteKey: c.env.TURNSTILE_SITE_KEY || '',
    tgApiMode: c.env.TG_API_MODE || 'mock',
    tgBotUsername: c.env.TG_BOT_USERNAME || 'YourGrowthBot',
    tgChannelUrl: c.env.TG_CHANNEL_URL || 'https://t.me/your_official_channel',
  });
});

authRoutes.get('/me', requireUserAuth, async (c) => {
  const userId = c.get('userId');
  const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(userId)
    .first<UserRow>();
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
  return c.json({ user: await sanitizeUser(user) });
});

authRoutes.post('/otp/send', async (c) => {
  const body = await c.req.json<{ phone: string; turnstileToken?: string; salesCode?: string }>();
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || null;
  const result = await sendOtpChallenge(c.env, {
    phone: body.phone || '',
    turnstileToken: body.turnstileToken,
    salesCode: body.salesCode,
    ip,
  });
  return c.json(result);
});

authRoutes.post('/otp/verify', async (c) => {
  const body = await c.req.json<{
    challengeId: string;
    phone: string;
    code: string;
    refCode?: string;
    source?: string;
    guestClaimToken?: string;
  }>();
  const result = await verifyOtpAndLogin(c.env, {
    challengeId: body.challengeId || '',
    phone: body.phone || '',
    code: body.code || '',
    refCode: body.refCode,
    source: body.source,
    guestClaimToken: body.guestClaimToken,
  });
  return c.json(result);
});

authRoutes.post('/telegram/miniapp', async (c) => {
  const body = await c.req.json<{
    initData?: string;
    mockUserId?: string;
    mockUsername?: string;
    refCode?: string;
    guestClaimToken?: string;
  }>();
  const result = await loginWithTelegramMiniApp(c.env, body);
  return c.json(result);
});

authRoutes.post('/telegram/widget', async (c) => {
  const body = await c.req.json<{
    widgetPayload: TelegramLoginWidgetPayload;
    refCode?: string;
    guestClaimToken?: string;
  }>();
  const result = await loginWithTelegramWidget(c.env, body);
  return c.json(result);
});

authRoutes.post('/telegram/bind', requireUserAuth, async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{
    initData?: string;
    widgetPayload?: TelegramLoginWidgetPayload;
    mockUserId?: string;
    mockUsername?: string;
  }>();
  const user = await bindTelegramToUser(c.env, userId, body);
  return c.json({ user });
});
