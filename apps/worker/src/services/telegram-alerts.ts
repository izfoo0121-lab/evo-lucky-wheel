import type { Env } from '../types.ts';
import { clubUrl } from '../lib/telegram-menu.ts';
import { sendTelegramMessage, TelegramRejected } from '../lib/telegram.ts';

type Preference = 'enabled' | 'disabled' | 'unlinked';

// Only the authenticated private-chat webhook may change a subscription.
// A stop is remembered even when unlinked, so a delayed older opt-in cannot win.
export async function setTelegramAlerts(db:D1Database, chatId:string, enabled:boolean,
  updateId:number, date=0):Promise<Preference> {
  if (!/^[1-9]\d{0,15}$/.test(chatId) || !Number.isSafeInteger(updateId) ||
      !Number.isSafeInteger(date) || date<0) return 'unlinked';
  // Telegram dates are whole seconds. When a bind and a command tie,
  // require a fresh opt-in rather than guessing which was first.
  const preference=db.prepare(`INSERT INTO telegram_alert_settings(chat_id,user_id,enabled,command_date,update_id)
    SELECT ?,u.id,CASE WHEN ? AND u.id IS NOT NULL THEN 1 ELSE 0 END,?,?
    FROM (SELECT 1) LEFT JOIN users u ON u.telegram_id=? AND u.status='ACTIVE' AND u.phone_e164 IS NOT NULL
      AND EXISTS (SELECT 1 FROM telegram_alert_bindings b WHERE b.user_id=u.id AND b.valid_after < ?)
    WHERE 1
    ON CONFLICT(chat_id) DO UPDATE SET user_id=excluded.user_id,enabled=excluded.enabled,
      command_date=excluded.command_date,update_id=excluded.update_id
    WHERE (excluded.command_date,excluded.update_id) >
      (telegram_alert_settings.command_date,telegram_alert_settings.update_id)
      AND (excluded.enabled=0 OR excluded.command_date>telegram_alert_settings.rejected_at)`)
    .bind(chatId,Number(enabled),date,updateId,chatId,date);
  if (enabled) {
    await preference.run();
  } else {
    // If a later /notify arrived first, keep it. The older /stop still
    // invalidates jobs from before that stop, including in-flight retries.
    await db.batch([preference,db.prepare(`UPDATE telegram_alerts SET state='cancelled'
      WHERE chat_id=? AND state IN ('pending','sending') AND (consent_date,consent_id)<(?,?)`)
      .bind(chatId,date,updateId)]);
  }
  const current=await db.prepare('SELECT user_id,enabled FROM telegram_alert_settings WHERE chat_id=?')
    .bind(chatId).first<{user_id:string|null;enabled:number}>();
  if (enabled && !current?.user_id) return 'unlinked';
  return current?.enabled ? 'enabled' : 'disabled';
}

// A delayed command may have been written before the current subscription.
// Compare with the actual preference observed immediately before sending, so
// only a newer opt-in received while the request was in flight is protected.
// Always advance the refusal cutoff, even when a concurrent /stop won.
export type TelegramConsent = { consent_date:number|null; consent_id:number|null };

export function rejectTelegramAlerts(db:D1Database, chatId:string, date:number, updateId:number, seen:TelegramConsent) {
  return db.prepare(`INSERT INTO telegram_alert_settings(chat_id,user_id,enabled,command_date,update_id,rejected_at)
    VALUES (?,NULL,0,?,?,unixepoch())
    ON CONFLICT(chat_id) DO UPDATE SET
      rejected_at=max(telegram_alert_settings.rejected_at,excluded.rejected_at),
      enabled=CASE WHEN (telegram_alert_settings.command_date,telegram_alert_settings.update_id)=(?,?)
        THEN 0 ELSE telegram_alert_settings.enabled END`)
    .bind(chatId,date,updateId,seen.consent_date,seen.consent_id);
}

// Commands and transaction alerts share the same Telegram chat. A second
// rejection must never shorten an outstanding rate limit.
export function deferTelegramChat(db:D1Database, chatId:string, seconds:number) {
  return db.prepare(`INSERT INTO telegram_chat_limits(chat_id,retry_at) VALUES(?,unixepoch()+?)
    ON CONFLICT(chat_id) DO UPDATE SET retry_at=max(retry_at,excluded.retry_at)`).bind(chatId,seconds);
}

type Job = {
  kind:'GRANT'|'VOUCHER'|'EXPIRY'; source_id:string; chat_id:string; user_id:string;
  attempts:number; deadline:number;
};

type Source = {
  grant_id:string|null; coupon_id:string|null; discount_cents:number; expires_at:number; starts_at:number;
  now:number; consent_date:number; consent_id:number; retry_at:number|null;
};

function alertContent(env:Env, job:Job, source:Source) {
  const url=clubUrl(env,'');
  const grant=job.kind==='GRANT';
  url.searchParams.set('view',grant?'wheel':'vouchers');
  const button={text:grant?'Putar & Menang':'Baucar Saya',web_app:{url:url.toString()}};
  let message='<b>Anda menerima 1 putaran baharu!</b>\n\nTerima kasih atas pembelian anda. Buka EVO Club untuk menyemak baki putaran.';
  if (!grant) {
    const amount='RM '+(source.discount_cents/100).toFixed(2);
    const time=(seconds:number)=>new Intl.DateTimeFormat('ms-MY',{
      timeZone:'Asia/Kuala_Lumpur',day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',hour12:false,
    }).format(seconds*1000);
    message=job.kind==='EXPIRY'
      ? '<b>Baucar '+amount+' anda hampir tamat tempoh!</b>'
      : '<b>Anda menerima baucar '+amount+'!</b>';
    if (source.starts_at>source.now) message+='\n\nBoleh digunakan mulai '+time(source.starts_at)+'.';
    message+='\n\nTamat tempoh pada '+time(source.expires_at)+' (waktu Malaysia). Semak syarat dalam “Baucar Saya”.';
  }
  return {text:message+'\n\nTaip /stop untuk menghentikan peringatan.',markup:{inline_keyboard:[[button]]}};
}

// Claim one job at a time. A lost response cannot prove that Telegram did not
// deliver the message, so timeouts are never blindly replayed.
// Among due jobs, serve the shortest remaining window first. Bulk expiry
// reminders can have a full day left while a new receipt gets just one hour.
async function claimNext(db:D1Database) {
  return db.prepare(`UPDATE telegram_alerts SET state='sending',attempts=attempts+1,due_at=unixepoch()
    WHERE rowid=(SELECT rowid FROM telegram_alerts
      WHERE state='pending' AND due_at<=unixepoch() AND deadline>unixepoch()
        AND NOT EXISTS (SELECT 1 FROM telegram_chat_limits l
          WHERE l.chat_id=telegram_alerts.chat_id AND l.retry_at>unixepoch())
      ORDER BY deadline,due_at,rowid LIMIT 1)
    RETURNING kind,source_id,chat_id,user_id,attempts,deadline`).first<Job>();
}

async function deliver(env:Env,job:Job) {
  const db=env.DB;
  const transition=(state:'sent'|'cancelled'|'unknown'|'failed'|'pending',delay=0)=>
    db.prepare(`UPDATE telegram_alerts SET state=?,due_at=unixepoch()+?
      WHERE kind=? AND source_id=? AND state='sending' AND attempts=?`)
      .bind(state,delay,job.kind,job.source_id,job.attempts);
  // Recheck consent, the current account, and source eligibility immediately before sending.
  const source=await db.prepare(`SELECT g.id AS grant_id,c.id AS coupon_id,c.discount_cents,
      c.expires_at,coalesce(c.starts_at,c.created_at) AS starts_at,unixepoch() AS now,
      p.command_date AS consent_date,p.update_id AS consent_id,l.retry_at
    FROM telegram_alerts a JOIN telegram_alert_settings p ON p.chat_id=a.chat_id AND p.user_id=a.user_id
    JOIN users u ON u.id=p.user_id AND u.telegram_id=p.chat_id
    LEFT JOIN telegram_chat_limits l ON l.chat_id=a.chat_id
    LEFT JOIN ticket_grants g ON g.id=? AND g.user_id=u.id
    LEFT JOIN coupons c ON c.id=? AND c.user_id=u.id AND c.status='ISSUED' AND c.expires_at>unixepoch()
    WHERE a.kind=? AND a.source_id=? AND a.state='sending' AND a.attempts=?
      AND p.chat_id=? AND p.user_id=? AND p.enabled=1 AND u.status='ACTIVE' AND u.phone_e164 IS NOT NULL`)
    .bind(job.source_id,job.source_id,job.kind,job.source_id,job.attempts,job.chat_id,job.user_id).first<Source>();
  if (!source || source.now>=job.deadline ||
      !(job.kind==='GRANT'?source.grant_id:source.coupon_id) ||
      (job.kind==='EXPIRY' && (source.starts_at>source.now || source.expires_at>source.now+86400))) {
    await transition('cancelled').run();
    return;
  }

  // A command may have hit 429 after we claimed this job. No request
  // was made, so give the attempt back unless the job was already cancelled.
  if (source.retry_at && source.retry_at>source.now) {
    await db.prepare(`UPDATE telegram_alerts SET state=?,attempts=attempts-1,due_at=?
      WHERE kind=? AND source_id=? AND state='sending' AND attempts=?`)
      .bind(source.retry_at<job.deadline?'pending':'cancelled',source.retry_at,
        job.kind,job.source_id,job.attempts).run();
    return;
  }
  const {text,markup}=alertContent(env,job,source);
  try {
    await sendTelegramMessage(job.chat_id,text,env,markup);
  } catch (error) {
    if (!(error instanceof TelegramRejected)) {
      await transition('unknown').run();
      return;
    }
    if (error.status===403) {
      // A 403 can precede (or replace) the private block update. Record the
      // rejection time as well as command order, without revoking a newer opt-in.
      await db.batch([
        transition('failed'),
        rejectTelegramAlerts(db,job.chat_id,source.consent_date,source.consent_id,source),
      ]);
      return;
    }
    const delay=Math.max(error.retryAfter,60*job.attempts);
    // Cancellation changes the job state atomically. A repeated opt-in
    // without a stop advances command order but keeps this attempt valid.
    const retry=(error.status===429 || error.status>=500) && job.attempts<3 && source.now+delay<job.deadline;
    const next=retry ? transition('pending',delay) : transition('failed');
    if (error.status===429) {
      await db.batch([deferTelegramChat(db,job.chat_id,Math.max(1,error.retryAfter || 60)),next]);
    } else await next.run();
    return;
  }
  await transition('sent').run();
}

export async function dispatchTelegramAlerts(env:Env,scheduled=false) {
  if (env.TG_API_MODE!=='real' || !env.TG_BOT_TOKEN) return;
  clubUrl(env,''); // fail before claiming when the Mini App address is missing
  if (scheduled) {
    await env.DB.batch([
      env.DB.prepare("UPDATE telegram_alerts SET state='unknown' WHERE state='sending' AND due_at<unixepoch()-300"),
      env.DB.prepare("UPDATE telegram_alerts SET state='cancelled' WHERE state='pending' AND deadline<=unixepoch()"),
      env.DB.prepare("DELETE FROM telegram_chat_limits WHERE retry_at<=unixepoch()"),
      env.DB.prepare("DELETE FROM telegram_alerts WHERE deadline<unixepoch()-604800"),
    ]);
  }
  for (let n=0;n<(scheduled?8:2);n++) {
    const job=await claimNext(env.DB);
    if (!job) break;
    await deliver(env,job);
  }
}
