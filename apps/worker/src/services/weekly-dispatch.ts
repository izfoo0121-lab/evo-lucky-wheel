import type { Env } from '../types.ts';
import { sendTelegramMessage, TelegramRejected } from '../lib/telegram.ts';
import { deferTelegramChat, rejectTelegramAlerts, type TelegramConsent } from './telegram-alerts.ts';
import { configured, finish, owners, ownerView, prepareWeek } from './weekly-issue.ts';

type Job={week:string;token:string;kind:'customer'|'owner';chat_id:string;user_id:string|null;attempts:number};
const BATCH=5;

async function claim(db:D1Database,holder:string,onlyOwner=false) {
  return db.prepare(`UPDATE weekly_queue SET state='sending',due=unixepoch(),attempts=attempts+1
    WHERE rowid=(SELECT q.rowid FROM weekly_queue q JOIN weekly_issue i USING(week)
      JOIN weekly_dispatch d ON d.id=1 AND d.holder=? AND d.lease_until>unixepoch() AND d.retry_at<=unixepoch()
      WHERE q.state='pending' AND (?=0 OR q.kind='owner') AND q.due<=unixepoch() AND
        ((q.kind='owner' AND q.token=i.token) OR (q.kind='customer' AND i.stage='sending' AND i.until_at>unixepoch()))
        AND NOT EXISTS(SELECT 1 FROM telegram_chat_limits l WHERE l.chat_id=q.chat_id AND l.retry_at>unixepoch())
      ORDER BY q.kind='owner' DESC,q.rowid LIMIT 1)
    RETURNING week,token,kind,chat_id,user_id,attempts`).bind(holder,Number(onlyOwner)).first<Job>();
}

async function deliver(env:Env,job:Job) {
  const db=env.DB, chat=job.chat_id;
  const transition=(state:string,delay=0)=>db.prepare(`UPDATE weekly_queue SET
    state=CASE WHEN revoked=1 AND ?='pending' THEN 'skipped' ELSE ? END,due=unixepoch()+?
    WHERE week=? AND token=? AND chat_id=? AND kind=? AND attempts=? AND state='sending'`)
    .bind(state,state,delay,job.week,job.token,chat,job.kind,job.attempts);
  let message:{text:string;markup?:unknown};
  let consent:TelegramConsent|undefined;
  if (job.kind==='customer') {
    // Last DB operation before send: the frozen identity must still be eligible.
    const fresh=await db.prepare(`SELECT i.body,a.consent_date,a.consent_id FROM weekly_audience a
      JOIN weekly_queue q ON q.chat_id=a.chat_id AND q.user_id=a.user_id JOIN weekly_issue i USING(week)
      WHERE q.week=? AND q.chat_id=? AND q.kind='customer' AND q.state='sending' AND q.revoked=0
        AND i.stage='sending' AND i.until_at>unixepoch()`).bind(job.week,chat)
      .first<TelegramConsent & {body:string}>();
    if (!fresh) return transition('skipped').run();
    message={text:fresh.body};
    consent=fresh;
  } else {
    if (!owners(env).includes(chat)) return transition('skipped').run();
    message=await ownerView(db,job.week,job.token);
  }
  try {
    await sendTelegramMessage(chat,message.text,env,message.markup);
  } catch (error) {
    if (!(error instanceof TelegramRejected)) return transition('unknown').run();
    if (error.status===403) {
      await db.batch([transition('blocked'),...(consent?
        [rejectTelegramAlerts(db,chat,consent.consent_date!,consent.consent_id!,consent)]:[])]);
      return;
    }
    if (error.status===429) {
      const delay=Math.max(1,error.retryAfter||60);
      await db.batch([deferTelegramChat(db,chat,delay),
        db.prepare('UPDATE weekly_dispatch SET retry_at=max(retry_at,unixepoch()+?) WHERE id=1').bind(delay),
        transition(job.attempts>=3?'failed':'pending',delay)]);
      return;
    }
    return transition(error.status===408 || error.status>=500?'unknown':'failed').run();
  }
  await transition('sent').run();
}

// Single leased, paced lane per Bot. Ending a lease cannot release an attempted job.
export async function dispatchWeekly(env:Env) {
  if (!configured(env)) return;
  const db=env.DB,holder=crypto.randomUUID();
  const got=await db.prepare(`UPDATE weekly_dispatch SET holder=?,lease_until=unixepoch()+90
    WHERE id=1 AND lease_until<=unixepoch() AND retry_at<=unixepoch() RETURNING id`).bind(holder).first();
  if (!got) return;
  try {
    await finish(env);
    for (let i=0;i<BATCH;i++) {
      const job=await claim(db,holder);
      if (!job) break;
      await deliver(env,job);
      // Below Telegram's broadcast rate, including consecutive private messages.
      await new Promise(resolve=>setTimeout(resolve,1050));
    }
    await finish(env);
    const report=await claim(db,holder,true);
    if (report) await deliver(env,report);
  } finally {
    await db.prepare('UPDATE weekly_dispatch SET lease_until=0,holder=NULL WHERE holder=?').bind(holder).run();
  }
}

export async function weeklyTick(env:Env,hourly:boolean) {
  if (!configured(env)) return;
  if (hourly) await prepareWeek(env);
  await dispatchWeekly(env);
}
