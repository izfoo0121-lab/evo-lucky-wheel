import type { Env } from '../types.ts';
import { act, configured, owners } from './weekly-issue.ts';
import { dispatchWeekly } from './weekly-dispatch.ts';

export interface WeeklyCallback {
  id?:string;
  from?:{id?:number;is_bot?:boolean};
  message?:{chat?:{type?:string;id?:number};from?:{is_bot?:boolean}};
  data?:string;
}

export async function handleWeeklyCallback(env:Env,q:WeeklyCallback,defer:(p:Promise<void>)=>void) {
  const chat=q.message?.chat;
  if (!configured(env) || typeof q.id!=='string' || !q.id || typeof q.data!=='string' || !q.data.startsWith('wi:') ||
    chat?.type!=='private' || !Number.isSafeInteger(chat.id) || !q.from || q.from.is_bot ||
    chat.id!==q.from.id || q.message?.from?.is_bot!==true || !owners(env).includes(String(chat.id))) return;
  const changed=await act(env,String(chat.id),q.data);
  try {
    await fetch('https://api.telegram.org/bot'+env.TG_BOT_TOKEN+'/answerCallbackQuery',{
      method:'POST',headers:{'content-type':'application/json'},redirect:'manual',signal:AbortSignal.timeout(2500),
      body:JSON.stringify({callback_query_id:q.id,text:changed?'Diterima.':'Tindakan tidak tersedia. Semak /weekly.'})
    });
  } catch { /* Ephemeral acknowledgement only. Never replay an approval. */ }
  if (changed) defer(dispatchWeekly(env).catch(()=>console.error('Weekly dispatch interrupted')));
}
