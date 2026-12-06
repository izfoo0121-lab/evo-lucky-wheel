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
  if (expectedSecret) {
    const provided = c.req.header('x-telegram-bot-api-secret-token');
    if (!provided || !timingSafeEqualStr(provided, expectedSecret)) {
      throw new AppError(401, 'INVALID_TG_WEBHOOK_SECRET', 'Invalid Telegram webhook secret');
    }
  }

  const update = await c.req.json<TelegramUpdate>();
  const msg = update.message;
  if (!msg || !msg.text) {
    return c.json({ ok: true });
  }

  const text = msg.text.trim();
  const webUrl = c.env.WEBAPP_PUBLIC_URL || 'http://127.0.0.1:8788';

  if (text.startsWith('/start')) {
    const arg = text.split(/\s+/)[1] || '';
    let launchUrl = webUrl;
    if (arg.startsWith('ref_')) {
      const refCode = arg.slice(4);
      launchUrl = `${webUrl}/?ref=${encodeURIComponent(refCode)}&utm_source=tg_bot`;
    }

    const replyMarkup = {
      inline_keyboard: [
        [
          {
            text: 'Spin & Win Coupon',
            web_app: { url: launchUrl },
          },
        ],
        [
          {
            text: 'Join Official Channel (+2 Spins)',
            url: c.env.TG_CHANNEL_URL || 'https://t.me/your_official_channel',
          },
        ],
      ],
    };

    await sendTelegramMessage(
      msg.chat.id,
      `Welcome! Tap below to open the lucky wheel, claim your offline store voucher, and earn referral commissions when friends redeem in-store.`,
      c.env,
      replyMarkup
    );
  }

  return c.json({ ok: true });
});
