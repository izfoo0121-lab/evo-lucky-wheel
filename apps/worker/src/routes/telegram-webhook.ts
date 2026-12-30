import { handleWeeklyCallback, type WeeklyCallback } from '../services/weekly-callback.ts';
import { configured, owners, ownerView, weeklyPreference } from '../services/weekly-issue.ts';
import { calendar } from '../services/weekly-data.ts';
import { Hono } from 'hono';
import { AppError } from '../db/helpers.ts';
import { timingSafeEqualStr } from '../lib/crypto.ts';
import { sendTelegramMessage, TelegramRejected } from '../lib/telegram.ts';
import { clubUrl, parseCommand, telegramMenu } from '../lib/telegram-menu.ts';
import { activeTelegramSalesman, isTelegramOwner } from '../services/telegram-staff.ts';
import { parseInvoiceDocument, prepareInvoiceReply } from '../services/invoice-checker.service.ts';
import { deferTelegramChat, rejectTelegramAlerts, setTelegramAlerts, type TelegramConsent } from '../services/telegram-alerts.ts';
import type { AppContextEnv } from '../middleware/auth.ts';

interface TelegramUpdate {
  callback_query?: WeeklyCallback;
  update_id: number;
  my_chat_member?: {
    date: number;
    chat: { id: number; type: string };
    from: { id: number };
    new_chat_member: { status: string; user: { is_bot: boolean } };
  };
  message?: {
    message_id: number;
    date?: number;
    from?: {
      id: number;
      is_bot?: boolean;
    };
    chat: {
      id: number;
      type: string;
    };
    text?: string;
    document?: unknown;
    forward_origin?: unknown;
    forward_date?: number;
    is_automatic_forward?: boolean;
    via_bot?: unknown;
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
  const { update_id, message, callback_query, my_chat_member: change } = await c.req.json<TelegramUpdate>();
  if (!Number.isSafeInteger(update_id) || update_id < 0) return c.json({ ok: true });
  if (callback_query) {
    await handleWeeklyCallback(c.env,callback_query,p=>c.executionCtx.waitUntil(p));
    return c.json({ok:true});
  }
  if (change) {
    // A private block is an opt-out even when no delivery is in progress.
    // Unblocking is not consent. Command ordering makes duplicate updates inert.
    if (change.chat?.type === 'private' && Number.isSafeInteger(change.chat.id) && change.chat.id > 0 &&
        change.from?.id === change.chat.id && change.new_chat_member?.status === 'kicked' &&
        change.new_chat_member.user?.is_bot === true && Number.isSafeInteger(change.date) && change.date > 0) {
      await setTelegramAlerts(c.env.DB, String(change.chat.id), false, update_id, change.date);
    }
    return c.json({ ok: true });
  }
  if (message?.chat?.type !== 'private' ||
      !Number.isSafeInteger(message.chat.id) || message.chat.id <= 0 ||
      message.from?.id !== message.chat.id || message.from.is_bot ||
      (message.date !== undefined && (!Number.isSafeInteger(message.date) || message.date <= 0))) {
    return c.json({ ok: true });
  }

  const env = c.env;
  const parsed = message.document !== undefined
    ? env.INVOICE_CHECK_MODE === 'shadow' && parseInvoiceDocument(message.message_id, message.document)
    : typeof message.text === 'string' && parseCommand(message.text, env.TG_BOT_USERNAME);
  if (!parsed) return c.json({ ok: true });
  const { command, arg } = parsed;
  const weekly = configured(env);
  const info = command === 'weekly' || command === 'mingguan' || command === 'hentimingguan';
  if (info && (!weekly || (command === 'weekly' && !owners(env).includes(String(message.chat.id))))) {
    return c.json({ ok: true });
  }
  if ((info || command === 'notify' || command === 'stop') && (
    !message.date || message.forward_origin != null || message.forward_date != null ||
    message.is_automatic_forward || message.via_bot != null
  )) return c.json({ ok: true });
  const localMock = env.APP_ENV === 'local' && env.TG_API_MODE === 'mock';
  if (!localMock && (!env.TG_BOT_TOKEN || env.TG_API_MODE !== 'real')) {
    // Authenticated opt-outs take effect even during a Bot token rotation.
    if (command === 'stop') {
      await setTelegramAlerts(env.DB, String(message.chat.id), false, update_id, message.date);
      return c.json({ ok: true });
    }
    throw new AppError(503, 'TG_CONFIG_MISSING', 'Bot not configured');
  }
  // Unsubscribing must still work if the Mini App URL is missing or being changed.
  const url = info || command === 'id' || command === 'invoice' || command === 'stop' || command === 'channel'
    ? null : clubUrl(env, arg);

  const db = env.DB;
  const chatId = String(message.chat.id);
  // Allow a retry only when explicitly due, or recover an abandoned
  // preparation. Never reclaim an attempt with an unknown delivery result.
  const claim = await db.prepare(`INSERT INTO telegram_updates(update_id, received_at) VALUES (?, unixepoch())
    ON CONFLICT(update_id) DO UPDATE SET received_at=excluded.received_at,retry_at=0
    WHERE sent=0 AND (CASE WHEN retry_at>0 THEN retry_at<=unixepoch() ELSE received_at<unixepoch()-60 END)
    RETURNING received_at,rejections`).bind(update_id).first<{received_at:number;rejections:number}>();
  const wait = (seconds:number) => {
    c.header('Retry-After',String(Math.max(1,seconds)));
    return c.json({ok:false},503);
  };
  if (!claim) {
    const prior = await db.prepare('SELECT sent,retry_at-unixepoch() AS delay FROM telegram_updates WHERE update_id=?')
      .bind(update_id).first<{sent:number;delay:number}>();
    return prior?.sent ? c.json({ ok:true }) : wait(prior?.delay ?? 1);
  }

  // sent = 0 preparing/waiting, -1 attempted/unconfirmed, 1 confirmed, -2 final rejection.
  const mark = (state:number) => db.prepare(
    'UPDATE telegram_updates SET sent=? WHERE update_id=? AND received_at=? AND sent=-1'
  ).bind(state,update_id,claim.received_at);
  let seen: TelegramConsent | null = null;
  try {
    // Apply preferences even during a delivery cooldown. Retrying the
    // confirmation cannot change the order of the original commands.
    const alerts = command === 'notify' || command === 'stop'
      ? await setTelegramAlerts(db, chatId, command === 'notify', update_id, message.date)
      : undefined;
    if (weekly && command === 'stop') {
      await weeklyPreference(db, chatId, command, message.date!, update_id);
    }
    let reply;
    if (command === 'invoice') {
      reply = await prepareInvoiceReply(db, update_id, chatId, parsed);
    } else if (command === 'id') {
      reply = { text: `Telegram ID: ${chatId}`, markup: undefined };
    } else if (command === 'weekly') {
      reply = await ownerView(db, calendar(Date.now() / 1000).week);
    } else if (command === 'mingguan' || command === 'hentimingguan') {
      reply = (await weeklyPreference(db, chatId, command, message.date!, update_id))!;
    } else {
      reply = telegramMenu(env, url, command, alerts, weekly);
      if (command === 'menu' && url && reply.markup) {
        // Only extend this verified private reply. On lookup failure send the
        // unchanged customer menu, even if the sender may also be an owner.
        try {
          const seller = await activeTelegramSalesman(env, chatId);
          const owner = isTelegramOwner(env, chatId);
          if (owner) reply.markup.inline_keyboard.push([{text:'老板后台',web_app:{url:new URL('/admin',url).href}}]);
          if (seller) reply.markup.inline_keyboard.push([{text:'销售员工作台',web_app:{url:new URL('/salesman',url).href}}]);
        } catch { /* No staff buttons. */ }
      }
    }
    const { text, markup } = reply;
    const attempt = await db.prepare(`UPDATE telegram_updates SET sent=-1
      WHERE update_id=? AND received_at=? AND sent=0
      RETURNING (SELECT p.command_date FROM telegram_alert_settings p WHERE p.chat_id=?) AS consent_date,
        (SELECT p.update_id FROM telegram_alert_settings p WHERE p.chat_id=?) AS consent_id,
        (SELECT l.retry_at FROM telegram_chat_limits l WHERE l.chat_id=?) AS blocked_until,
        unixepoch() AS now`).bind(update_id,claim.received_at,chatId,chatId,chatId)
      .first<TelegramConsent & {blocked_until:number|null;now:number}>();
    if (!attempt) return wait(1);
    if (attempt.blocked_until && attempt.blocked_until>attempt.now) {
      await db.prepare(`UPDATE telegram_updates SET sent=0,retry_at=?
        WHERE update_id=? AND received_at=? AND sent=-1`)
        .bind(attempt.blocked_until,update_id,claim.received_at).run();
      return wait(attempt.blocked_until-attempt.now);
    }
    seen = attempt;
    await sendTelegramMessage(message.chat.id, text, env, markup);
  } catch (error) {
    if (!seen) {
      await db.prepare('DELETE FROM telegram_updates WHERE update_id=? AND received_at=? AND sent=0')
        .bind(update_id,claim.received_at).run();
      throw new AppError(502, 'TG_SEND_FAILED', 'Telegram preparation failed');
    }
    // A timeout or lost response is ambiguous. Acknowledge the update without
    // replaying a message that may have reached the customer.
    if (!(error instanceof TelegramRejected)) return c.json({ok:true});
    if (error.status===403) {
      await db.batch([mark(-2),rejectTelegramAlerts(db,chatId,message.date ?? claim.received_at,update_id,seen)]);
      return c.json({ok:true});
    }
    const limited = error.status===429;
    const delay = limited ? Math.max(1,error.retryAfter || 60) : 0;
    const permanent = error.status>=400 && error.status<500 && !limited && error.status!==408;
    const done = permanent || claim.rejections+1>=3;
    const record = db.prepare(`UPDATE telegram_updates SET sent=?,rejections=rejections+1,retry_at=unixepoch()+?
      WHERE update_id=? AND received_at=? AND sent=-1`)
      .bind(done ? -2 : 0,delay,update_id,claim.received_at);
    if (limited) await db.batch([deferTelegramChat(db,chatId,delay),record]);
    else await record.run();
    if (done) return c.json({ok:true});
    if (limited) return wait(delay);
    throw new AppError(502, 'TG_SEND_FAILED', 'Telegram delivery failed');
  }
  await mark(1).run();
  return c.json({ok:true});
});
