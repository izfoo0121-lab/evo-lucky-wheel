import type { Env } from '../types.ts';
import { calendar, fetchBulletin } from './weekly-data.ts';

export function owners(env:Env) {
  const ids=(env.TG_WEEKLY_OWNER_IDS??'').split(',').map(x=>x.trim());
  return ids.every(x=>/^[1-9]\d{0,15}$/.test(x) && Number.isSafeInteger(Number(x))) ? [...new Set(ids)] : [];
}

export function configured(env:Env) {
  return owners(env).length>0 && !!env.TG_WEBHOOK_SECRET && env.TG_API_MODE==='real' && !!env.TG_BOT_TOKEN;
}

export async function weeklyPreference(db:D1Database,chat:string,command:string,date:number,id:number) {
  const enabled=command==='mingguan';
  // A delayed /stop may predate a new /notify. It must still revoke older weekly consent.
  await db.prepare(`INSERT INTO weekly_consent(chat_id,command_date,update_id,enabled)
    SELECT chat_id,?,?,? FROM telegram_alert_settings
    WHERE chat_id=? AND (?=0 OR (enabled=1 AND (command_date,update_id)<(?,?) AND rejected_at<?))
    ON CONFLICT(chat_id) DO UPDATE SET command_date=excluded.command_date,update_id=excluded.update_id,
      enabled=excluded.enabled WHERE (excluded.command_date,excluded.update_id)>
      (weekly_consent.command_date,weekly_consent.update_id)`)
    .bind(date,id,Number(enabled),chat,Number(enabled),date,id,date).run();
  if (command==='stop') return;
  const on=await db.prepare('SELECT 1 FROM weekly_audience WHERE chat_id=?').bind(chat).first();
  return {text:on?'Info mingguan aktif. Taip /hentimingguan untuk berhenti atau /stop untuk semua makluman.':
    enabled?'Pautkan Telegram dan aktifkan /notify dahulu. Kemudian taip /mingguan untuk melanggan harga bahan api dan kadar tukaran mingguan.':
    'Info mingguan dimatikan. Tetapan peringatan putaran dan baucar tidak berubah.',markup:undefined};
}

type Stage='draft'|'error'|'fetch'|'confirm'|'cancelled'|'sending'|'done';
export type Issue={week:string;token:string;stage:Stage;until_at:number;body:string;approver:string|null};
const nonce=()=>crypto.randomUUID().replaceAll('-','');
export const now=()=>Math.floor(Date.now()/1000);

export async function ownerView(db:D1Database,week:string,token?:string) {
  const issue=await db.prepare('SELECT * FROM weekly_issue WHERE week=?').bind(week).first<Issue>();
  const plain=(text:string)=>({text,markup:undefined});
  if (!issue || (token && issue.token!==token)) return plain('Tiada draf semasa.');
  const button=(text:string,act:string)=>({text,callback_data:'wi:'+issue.token+':'+act});
  const controls=[button('Muat semula','refresh'),button('Batal','cancel')];
  const wrap=(text:string,primary?:ReturnType<typeof button>)=>({text,
    markup:{inline_keyboard:primary?[[primary],controls]:[controls]}});
  if (issue.stage==='fetch') return plain('Sedang mendapatkan data.');
  if (issue.stage==='cancelled') return plain('Draf dibatalkan.');
  if (issue.stage==='error') return wrap('<b>Draf tidak tersedia</b>\n'+issue.body);
  if (issue.stage==='done' || issue.stage==='sending') {
    const rows=await db.prepare(`SELECT state,count(*) AS n FROM weekly_queue
      WHERE week=? AND kind='customer' GROUP BY state`).bind(week).all<{state:string;n:number}>();
    const n=(state:string)=>rows.results.find(x=>x.state===state)?.n??0;
    return plain((issue.stage==='done'?'Penghantaran selesai':'Sedang dihantar')+' · '+week+
      '\nBerjaya: '+n('sent')+' · Gagal: '+n('failed')+' · Disekat: '+n('blocked')+
      '\nTidak pasti: '+n('unknown')+' · Dilangkau: '+n('skipped'));
  }
  if (issue.until_at<=now()) return wrap('Data telah luput. Muat semula sebelum menghantar.');
  if (issue.stage==='draft') return wrap('<b>Pratonton · Belum dihantar</b>\n\n'+issue.body,button('Hantar','review'));
  const count=await db.prepare(`SELECT count(*) AS n FROM weekly_queue WHERE week=? AND kind='customer' AND state='held'`)
    .bind(week).first<number>('n');
  return wrap('<b>Sahkan penghantaran</b>\nPenerima: '+count+
    (count?' ahli. Ahli yang berhenti akan dilangkau.':' ahli. Tiada mesej akan dihantar.')+'\n\n'+issue.body,
    count?button('Ya, hantar sekarang','send'):undefined);
}

// Only the winner of the versioned transition can enqueue its owner notices.
async function change(env:Env,statement:D1PreparedStatement,token:string,recipients=owners(env)) {
  const [r]=await env.DB.batch([statement,env.DB.prepare(
    `INSERT INTO weekly_queue(week,token,chat_id,kind,state)
      SELECT week,token,j.value,'owner','pending' FROM weekly_issue, json_each(?) j WHERE token=?`)
    .bind(JSON.stringify(recipients),token)]);
  return !!r?.meta.changes;
}
async function fill(env:Env,lock:string) {
  const {body,until}=await fetchBulletin(now());
  const token=nonce();
  await change(env,env.DB.prepare(`UPDATE weekly_issue SET token=?,stage=?,body=?,until_at=?,touched=unixepoch()
    WHERE token=? AND stage='fetch' AND week=?`)
    .bind(token,until?'draft':'error',body,until,lock,calendar(now()).week),token);
}
export async function prepareWeek(env:Env) {
  if (!configured(env)) return;
  const {week,morning}=calendar(now());
  if (!morning) return;
  const lock=nonce();
  const claimed=await env.DB.prepare(`INSERT INTO weekly_issue(week,token,stage,touched) VALUES (?,?,'fetch',unixepoch())
    ON CONFLICT(week) DO NOTHING RETURNING week`).bind(week,lock).first();
  if (claimed) await fill(env,lock);
}

export async function act(env:Env,chat:string,data:string) {
  const match=/^wi:([0-9a-f]{32}):(review|send|cancel|refresh)$/.exec(data);
  if (!configured(env) || !owners(env).includes(chat) || !match) return false;
  const [,old,action]=match;
  const week=calendar(now()).week;
  const token=nonce();
  const db=env.DB;
  const where=" WHERE week=? AND token=? AND stage IN ('error','draft','confirm')";
  if (action==='refresh') {
    const row=await db.prepare("UPDATE weekly_issue SET stage='fetch',body='',until_at=0,token=?,touched=unixepoch()"+
      where+" RETURNING week").bind(token,week,old).first();
    if (row) await fill(env,token);
    return !!row;
  }
  if (action==='cancel') return change(env,db.prepare("UPDATE weekly_issue SET stage='cancelled',token=?"+where)
    .bind(token,week,old),token);
  if (action==='review') return change(env,db.prepare(`UPDATE weekly_issue SET stage='confirm',token=?
    WHERE week=? AND token=? AND stage='draft' AND until_at>unixepoch()`).bind(token,week,old),token);
  return change(env,db.prepare(`UPDATE weekly_issue SET stage='sending',approver=?,token=?
    WHERE week=? AND token=? AND stage='confirm' AND until_at>unixepoch()
      AND EXISTS(SELECT 1 FROM weekly_queue WHERE week=? AND state='held' AND kind='customer')`)
    .bind(chat,token,week,old,week),token,[]);
}

export async function finish(env:Env) {
  const db=env.DB;
  // Never replay a claim left in flight. A crash during fetch has no message side effect.
  await db.batch([
    db.prepare("UPDATE weekly_queue SET state='unknown' WHERE state='sending' AND due<=unixepoch()-300"),
    db.prepare(`UPDATE weekly_queue SET state='skipped' WHERE state='pending' AND
      ((kind='customer' AND week IN (SELECT week FROM weekly_issue WHERE until_at<=unixepoch())) OR
       (kind='owner' AND token NOT IN (SELECT token FROM weekly_issue)))`),
  ]);
  const interrupted=nonce();
  await change(env,db.prepare(`UPDATE weekly_issue SET stage='error',body='Muat turun terganggu. Sila cuba lagi.',token=?
    WHERE week=? AND stage='fetch' AND touched<unixepoch()-120`).bind(interrupted,calendar(now()).week),interrupted);
  const token=nonce();
  await change(env,db.prepare(`UPDATE weekly_issue SET stage='done',token=? WHERE week=(
    SELECT i.week FROM weekly_issue i WHERE stage='sending' AND NOT EXISTS
    (SELECT 1 FROM weekly_queue q WHERE q.week=i.week AND kind='customer' AND state IN ('pending','sending','held'))
    ORDER BY week LIMIT 1)`).bind(token),token);
}
