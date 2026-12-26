import { AppError } from '../db/helpers.ts';
import { bytesToHex, hmacSha256Hex, randomId, secureRandomInt } from '../lib/crypto.ts';
import type { Env } from '../types.ts';
import { admitRate } from './ticket-grants.service.ts';

export async function voucherSettings(db:D1Database, body?:Record<string,unknown>) {
  if (body) {
    const {ttl,enabled,revision}=body;
    if (typeof ttl!=='number' || !Number.isInteger(ttl) || ttl<30 || ttl>300 ||
        typeof enabled!=='boolean' || typeof revision!=='number' || !Number.isSafeInteger(revision))
      throw new AppError(400,'INVALID_SETTINGS','Invalid voucher settings');
    const result=await db.prepare(`UPDATE voucher_settings SET revision=revision+1,ttl=?,enabled=?
      WHERE id=1 AND revision=?`).bind(ttl,Number(enabled),revision).run();
    if (!result.meta.changes) throw new AppError(409,'SETTINGS_CHANGED','Reload voucher settings');
  }
  return db.prepare('SELECT revision,enabled,ttl FROM voucher_settings WHERE id=1').first();
}

export async function issueVoucherCode(env:Env,userId:string,couponId:string) {
  await admitRate(env,'voucher-code:'+userId,10,60);
  const db=env.DB;
  for(let i=0;i<5;i++) {
    const id=randomId('vc');
    const pin=String(secureRandomInt(1_000_000)).padStart(6,'0');
    const qr='EVO1:'+bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    const [pinHash,qrHash]=await Promise.all([
      hmacSha256Hex(env.JWT_SECRET,'voucher-pin:'+pin),
      hmacSha256Hex(env.JWT_SECRET,'voucher-qr:'+qr),
    ]);
    // Only a successful insert rotates the old pair. A PIN collision retries without revocation.
    const [,insert]=await db.batch([
      db.prepare('DELETE FROM voucher_codes WHERE expires_at<=unixepoch()'),
      db.prepare(`INSERT INTO voucher_codes(id,coupon_id,pin_digest,qr_digest,revision,created_at,expires_at)
       SELECT ?,coupon_id,?,?,revision,unixepoch(),min(expires_at,unixepoch()+ttl)
       FROM presentable_coupons WHERE coupon_id=? AND user_id=? ON CONFLICT(pin_digest) DO NOTHING`)
       .bind(id,pinHash,qrHash,couponId,userId),
    ]);
    if (insert!.meta.changes) {
      const active=await readCode(db,userId,id);
      if (!active) throw unavailable();
      return {id,pin,qr,...active};
    }
    if (!await db.prepare('SELECT 1 FROM presentable_coupons WHERE coupon_id=? AND user_id=?')
      .bind(couponId,userId).first()) throw unavailable();
  }
  throw new AppError(503,'CODE_BUSY','Try again later');
}

export const unavailable=()=>new AppError(409,'VOUCHER_UNAVAILABLE','Voucher code unavailable');

export function readCode(db:D1Database,userId:string,id:string) {
  return db.prepare(`SELECT expires_at AS expiresAt, unixepoch() AS now FROM active_voucher_codes
    WHERE id=? AND user_id=?`).bind(id,userId).first<{expiresAt:number;now:number}>();
}

export async function checkRedeemed(db:D1Database,userId:string,id:string) {
  const used=await db.prepare(`SELECT 1 FROM voucher_codes v JOIN coupons c ON c.id=v.coupon_id
    WHERE v.id=? AND c.user_id=? AND c.status='REDEEMED'`).bind(id,userId).first();
  if (used) throw new AppError(409,'VOUCHER_REDEEMED','Voucher already used');
}

export async function cancelCode(db:D1Database,userId:string,id:string) {
  await db.prepare(`UPDATE voucher_codes SET revoked=1 WHERE id=? AND coupon_id IN
    (SELECT id FROM coupons WHERE user_id=?)`).bind(id,userId).run();
  await checkRedeemed(db,userId,id);
}
