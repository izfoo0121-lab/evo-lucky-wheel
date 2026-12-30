import type { Handler } from 'hono';
import type { AppContextEnv } from '../middleware/auth.ts';
import type { Env } from '../types.ts';
import { AppError } from '../db/helpers.ts';
import { sha256Hex, signJwt } from '../lib/crypto.ts';
import { verifyTelegramMiniAppInitData } from '../lib/telegram.ts';
import { admitRate, getAccess, presentAccess } from './ticket-grants.service.ts';

const validId = (id: string) => /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id));

export function isTelegramOwner(env: Env, id: string) {
  if (typeof env.TG_OWNER_IDS !== 'string') return false;
  const ids = env.TG_OWNER_IDS.split(',');
  return ids.every(validId) && ids.includes(id);
}

export function activeTelegramSalesman(env: Env, id: string) {
  return env.DB.prepare('SELECT id FROM salesmen WHERE telegram_user_id=? AND is_active=1')
    .bind(id).first<{id:string}>();
}

// Both endpoints accept only a signed launch, even in local mock mode.
export function telegramStaffLogin(role: 'telegram-owner' | 'telegram-salesman'): Handler<AppContextEnv> {
  const ttl = role === 'telegram-owner' ? 30 * 60 : 8 * 3600;
  return async c => {
    c.header('Cache-Control', 'private, no-store');
    const env = c.env;
    const denied = new AppError(401, 'UNAVAILABLE', 'Page unavailable');
    const ip = c.req.header('CF-Connecting-IP') || 'unknown';
    await admitRate(env, role + ':ip:' + await sha256Hex(ip), 120, 900);
    const body = await c.req.json<{initData?:unknown}>().catch(() => null);
    const proof = body?.initData;
    if (!env.TG_BOT_TOKEN || !env.JWT_SECRET || typeof proof !== 'string' || !proof || proof.length > 16384) throw denied;
    const user = await verifyTelegramMiniAppInitData(proof, env.TG_BOT_TOKEN, 600);
    if (!user || !validId(user.id)) throw denied;
    await admitRate(env, role + ':id:' + await sha256Hex(user.id), 30, 900);
    if (role === 'telegram-owner') {
      if (!isTelegramOwner(env, user.id)) throw denied;
      return c.json({token: await signJwt({role, sub:user.id}, env.JWT_SECRET, ttl), expiresIn:ttl});
    }

    const seller = await activeTelegramSalesman(env, user.id);
    if (!seller) throw denied;
    // Older accounts may never have had a password or limits. Give them a
    // version for revocation and voucher locks, preserving all existing limits.
    await env.DB.prepare(`INSERT OR IGNORE INTO salesman_access(salesman_id)
      SELECT id FROM salesmen WHERE id=? AND telegram_user_id=? AND is_active=1`)
      .bind(seller.id, user.id).run();
    const row = await getAccess(env, seller.id, 'admin');
    if (row.is_active !== 1 || row.telegram_user_id !== user.id || row.token_version == null) throw denied;
    const token = await signJwt({role, sub:row.id, staffTelegramId:user.id, salesmanVersion:row.token_version}, env.JWT_SECRET, ttl);
    return c.json({token, expiresIn:ttl, salesman:presentAccess(row)});
  };
}
