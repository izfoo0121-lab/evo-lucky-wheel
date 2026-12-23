import { Hono } from 'hono';
import { AppError } from '../db/helpers.ts';
import { timingSafeEqualStr } from '../lib/crypto.ts';
import { sendTelegramMessage } from '../lib/telegram.ts';
import type { AppContextEnv } from '../middleware/auth.ts';

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: {
      id: number;
      username?: string;
      first_name?: string;
    };
    chat: {
      id: number;
      type: string;
    };
    text?: string;
  };
}

export const telegramWebhookRoutes = new Hono<AppContextEnv>();

telegramWebhookRoutes.post('/', async (c) => {
  const expectedSecret = c.env.TG_WEBHOOK_SECRET;
  if (!expectedSecret) throw new AppError(503, 'TG_CONFIG_MISSING', 'Webhook not configured');
  const provided = c.req.header('x-telegram-bot-api-secret-token');
  if (!provided || !timingSafeEqualStr(provided, expectedSecret)) {
    throw new AppError(401, 'INVALID_TG_WEBHOOK_SECRET', 'Invalid Telegram webhook secret');
  }
  const { update_id, message } = await c.req.json<TelegramUpdate>();
  if (!Number.isSafeInteger(update_id) || message?.chat?.type !== 'private' ||
      typeof message.text !== 'string' || !/^\/start(?:\s|$)/.test(message.text.trim())) {
    return c.json({ ok: true });
  }

  const env = c.env;
  if (!env.WEBAPP_PUBLIC_URL || (env.APP_ENV !== 'local' &&
      (!env.WEBAPP_PUBLIC_URL.startsWith('https://') || !env.TG_BOT_TOKEN || env.TG_API_MODE === 'mock'))) {
    throw new AppError(503, 'TG_CONFIG_MISSING', 'Bot not configured');
  }
  const url = new URL(env.WEBAPP_PUBLIC_URL);
  const arg = message.text.trim().split(/\s+/)[1] || '';
  if (/^sales_[a-zA-Z0-9_-]{3,32}$/.test(arg)) url.searchParams.set('sales', arg.slice(6));
  if (/^ref_[a-zA-Z0-9_-]{1,32}$/.test(arg)) url.searchParams.set('ref', arg.slice(4));
  url.searchParams.set('utm_source', 'tg_bot');
  const buttons: unknown[][] = [[{ text: 'Buka EVO Club', web_app: { url: url.toString() } }]];
  if (env.TG_CHANNEL_URL?.startsWith('https://t.me/') && !env.TG_CHANNEL_URL.includes('your_official_channel')) {
    buttons.push([{ text: 'Ikuti saluran rasmi EVO', url: env.TG_CHANNEL_URL }]);
  }

  const now = Math.floor(Date.now() / 1000);
  const claim = await env.DB.prepare(`INSERT INTO telegram_updates(update_id, received_at) VALUES (?, ?)
    ON CONFLICT(update_id) DO UPDATE SET received_at = excluded.received_at
    WHERE sent = 0 AND received_at < ?`).bind(update_id, now, now - 60).run();
  if (!claim.meta.changes) {
    const prior = await env.DB.prepare('SELECT sent FROM telegram_updates WHERE update_id = ?')
      .bind(update_id).first<{sent: number}>();
    return prior?.sent ? c.json({ ok: true }) : c.json({ ok: false }, 503);
  }
  try {
    const welcome = [
      '<b>Selamat datang ke EVO Club!</b>',
      'Tekan “Buka EVO Club” untuk memutar roda bertuah tanpa perlu mendaftar terlebih dahulu.',
      'Jika anda menang, sahkan nombor telefon anda dalam masa 30 minit selepas putaran untuk menuntut hadiah.',
      'Anda tidak perlu memautkan akaun Telegram atau mengikuti saluran rasmi kami untuk menyertai cabutan.',
    ].join('\n\n');
    await sendTelegramMessage(message.chat.id, welcome, env, { inline_keyboard: buttons });
  } catch {
    await env.DB.prepare('DELETE FROM telegram_updates WHERE update_id = ? AND received_at = ? AND sent = 0')
      .bind(update_id, now).run();
    throw new AppError(502, 'TG_SEND_FAILED', 'Telegram delivery failed');
  }
  await env.DB.prepare('UPDATE telegram_updates SET sent = 1 WHERE update_id = ?').bind(update_id).run();
  return c.json({ ok: true });
});
