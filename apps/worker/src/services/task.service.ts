import { AppError } from '../db/helpers.ts';
import { nowSeconds, randomId, sha256Hex, todayDateStr } from '../lib/crypto.ts';
import { checkTelegramChannelMembership } from '../lib/telegram.ts';
import type { Env, UserRow } from '../types.ts';

const SHARE_DAILY_TARGET = 2;

export async function getTasksOverview(env: Env, userId: string) {
  const today = todayDateStr();
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(userId)
    .first<UserRow>();
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found');

  const todayCheckin = await env.DB.prepare(
    'SELECT streak, reward_tickets, created_at FROM checkins WHERE user_id = ? AND checkin_date = ?'
  )
    .bind(userId, today)
    .first<{ streak: number; reward_tickets: number; created_at: number }>();

  const latestCheckin = await env.DB.prepare(
    'SELECT checkin_date, streak FROM checkins WHERE user_id = ? ORDER BY checkin_date DESC LIMIT 1'
  )
    .bind(userId)
    .first<{ checkin_date: string; streak: number }>();

  const shareCountRow = await env.DB.prepare(
    'SELECT COUNT(*) as cnt FROM share_clicks WHERE sharer_user_id = ? AND click_date = ?'
  )
    .bind(userId, today)
    .first<{ cnt: number }>();

  const shareRewarded = await env.DB.prepare(
    "SELECT id FROM task_completions WHERE user_id = ? AND task_code = 'SHARE_CLICK_DAILY' AND period_key = ?"
  )
    .bind(userId, today)
    .first();

  const tgChannelRewarded = await env.DB.prepare(
    "SELECT id FROM task_completions WHERE user_id = ? AND task_code = 'TG_CHANNEL_JOIN' AND period_key = 'LIFETIME'"
  )
    .bind(userId)
    .first();

  return {
    spinTickets: user.spin_tickets,
    checkin: {
      doneToday: Boolean(todayCheckin),
      currentStreak: latestCheckin?.streak ?? 0,
      rewardTickets: 1,
    },
    shareTask: {
      todayUniqueClicks: shareCountRow?.cnt ?? 0,
      targetClicks: SHARE_DAILY_TARGET,
      rewardedToday: Boolean(shareRewarded),
      rewardTickets: 1,
      referralCode: user.referral_code,
    },
    tgChannelTask: {
      telegramBound: Boolean(user.telegram_id),
      telegramUsername: user.telegram_username,
      verified: user.tg_channel_verified === 1 || Boolean(tgChannelRewarded),
      rewardTickets: 2,
      channelId: env.TG_CHANNEL_ID || '@your_official_channel',
      channelUrl: env.TG_CHANNEL_URL || 'https://t.me/your_official_channel',
      botUsername: env.TG_BOT_USERNAME || 'YourGrowthBot',
    },
  };
}

export async function performDailyCheckin(env: Env, userId: string) {
  const today = todayDateStr();
  const now = nowSeconds();
  const yesterday = new Date(Date.now() - 86400 * 1000).toISOString().slice(0, 10);

  const prev = await env.DB.prepare(
    'SELECT streak FROM checkins WHERE user_id = ? AND checkin_date = ?'
  )
    .bind(userId, yesterday)
    .first<{ streak: number }>();

  const streak = prev ? prev.streak + 1 : 1;
  const rewardTickets = streak % 7 === 0 ? 2 : 1;

  try {
    await env.DB.prepare(
      `INSERT INTO checkins (id, user_id, checkin_date, streak, reward_tickets, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(randomId('chk'), userId, today, streak, rewardTickets, now)
      .run();
  } catch {
    throw new AppError(409, 'ALREADY_CHECKED_IN', 'Already checked in today');
  }

  await env.DB.prepare(
    'UPDATE users SET spin_tickets = spin_tickets + ?, updated_at = ? WHERE id = ?'
  )
    .bind(rewardTickets, now, userId)
    .run();

  const user = await env.DB.prepare('SELECT spin_tickets FROM users WHERE id = ?')
    .bind(userId)
    .first<{ spin_tickets: number }>();

  return {
    checkinDate: today,
    streak,
    rewardTickets,
    spinTickets: user?.spin_tickets ?? rewardTickets,
  };
}

export async function recordShareClick(
  env: Env,
  input: {
    refCode: string;
    visitorFingerprint?: string;
    ip: string | null;
    source?: string;
  }
) {
  const cleanCode = input.refCode.trim().toUpperCase();
  if (!cleanCode) {
    throw new AppError(400, 'MISSING_REF_CODE', 'Referral code is required');
  }

  const sharer = await env.DB.prepare('SELECT id FROM users WHERE referral_code = ?')
    .bind(cleanCode)
    .first<{ id: string }>();
  if (!sharer) {
    return { counted: false, reason: 'REFERRER_NOT_FOUND' };
  }

  const today = todayDateStr();
  const now = nowSeconds();
  const visitorRaw = `${input.visitorFingerprint || ''}:${input.ip || 'unknown'}`;
  const visitorHash = await sha256Hex(visitorRaw);

  const ins = await env.DB.prepare(
    `INSERT OR IGNORE INTO share_clicks (id, sharer_user_id, visitor_hash, click_date, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(randomId('sclk'), sharer.id, visitorHash, today, input.source || 'link', now)
    .run();

  const countRow = await env.DB.prepare(
    'SELECT COUNT(*) as cnt FROM share_clicks WHERE sharer_user_id = ? AND click_date = ?'
  )
    .bind(sharer.id, today)
    .first<{ cnt: number }>();

  const uniqueClicks = countRow?.cnt ?? 0;
  let rewardGranted = false;

  if (uniqueClicks >= SHARE_DAILY_TARGET) {
    const rewardRes = await env.DB.prepare(
      `INSERT OR IGNORE INTO task_completions (id, user_id, task_code, period_key, reward_tickets, meta_json, created_at)
       VALUES (?, ?, 'SHARE_CLICK_DAILY', ?, 1, ?, ?)`
    )
      .bind(randomId('tsk'), sharer.id, today, JSON.stringify({ uniqueClicks }), now)
      .run();

    if (rewardRes.meta.changes) {
      await env.DB.prepare(
        'UPDATE users SET spin_tickets = spin_tickets + 1, updated_at = ? WHERE id = ?'
      )
        .bind(now, sharer.id)
        .run();
      rewardGranted = true;
    }
  }

  return {
    counted: Boolean(ins.meta.changes),
    todayUniqueClicks: uniqueClicks,
    targetClicks: SHARE_DAILY_TARGET,
    rewardGranted,
  };
}

export async function verifyTelegramChannelTask(env: Env, userId: string) {
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(userId)
    .first<UserRow>();
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found');

  if (!user.telegram_id) {
    throw new AppError(
      400,
      'TELEGRAM_NOT_BOUND',
      'Please bind your Telegram account before verifying channel membership'
    );
  }

  const membership = await checkTelegramChannelMembership(user.telegram_id, env);
  if (!membership.isMember) {
    throw new AppError(
      400,
      'CHANNEL_NOT_JOINED',
      `Please join ${env.TG_CHANNEL_ID || 'the official channel'} first (status: ${membership.status})`
    );
  }

  const now = nowSeconds();
  const rewardTickets = 2;
  const ins = await env.DB.prepare(
    `INSERT OR IGNORE INTO task_completions (id, user_id, task_code, period_key, reward_tickets, meta_json, created_at)
     VALUES (?, ?, 'TG_CHANNEL_JOIN', 'LIFETIME', ?, ?, ?)`
  )
    .bind(
      randomId('tsk'),
      userId,
      rewardTickets,
      JSON.stringify({ status: membership.status, telegramId: user.telegram_id }),
      now
    )
    .run();

  if (ins.meta.changes) {
    await env.DB.prepare(
      'UPDATE users SET tg_channel_verified = 1, spin_tickets = spin_tickets + ?, updated_at = ? WHERE id = ?'
    )
      .bind(rewardTickets, now, userId)
      .run();
  } else if (user.tg_channel_verified === 0) {
    await env.DB.prepare('UPDATE users SET tg_channel_verified = 1, updated_at = ? WHERE id = ?')
      .bind(now, userId)
      .run();
  }

  const updated = await env.DB.prepare('SELECT spin_tickets FROM users WHERE id = ?')
    .bind(userId)
    .first<{ spin_tickets: number }>();

  return {
    verified: true,
    alreadyRewarded: !ins.meta.changes,
    rewardTicketsGranted: ins.meta.changes ? rewardTickets : 0,
    spinTickets: updated?.spin_tickets ?? user.spin_tickets,
  };
}
