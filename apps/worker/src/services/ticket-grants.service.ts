import { AppError } from '../db/helpers.ts';
import { bytesToHex, nowSeconds, randomId, sha256Hex, signJwt, timingSafeEqualStr } from '../lib/crypto.ts';
import { normalizeSalesCode } from './salesman.service.ts';
import type { Env } from '../types.ts';

type Access = {id:string;code:string;name:string;is_active:number;telegram_user_id?:string|null;password_hash:string|null;password_salt:string|null;token_version:number|null;daily_limit:number;total_limit:number;daily_used:number;total_used:number};
export function singaporeDay(now=nowSeconds()) { return new Date((now+8*3600)*1000).toISOString().slice(0,10); }
export async function getAccess(env:Env,id:string,viewer:'salesman'|'admin'='salesman') {
 // As in listSalesmen, admin reads also work on historical schemas without the binding column.
 const fields=viewer==='admin'?'s.*':'s.id,s.code,s.name,s.is_active';
 const row=await env.DB.prepare(`SELECT ${fields},a.password_hash,a.password_salt,a.token_version,COALESCE(a.daily_limit,0) daily_limit,COALESCE(a.total_limit,0) total_limit,
 (SELECT count(*) FROM ticket_grants WHERE salesman_id=s.id) total_used,
 (SELECT count(*) FROM ticket_grants WHERE salesman_id=s.id AND singapore_day=?) daily_used
 FROM salesmen s LEFT JOIN salesman_access a ON a.salesman_id=s.id WHERE s.id=?`).bind(singaporeDay(),id).first<Access>();
 if(!row) throw new AppError(404,'SALESMAN_NOT_FOUND','Salesman not found');return row;
}
export function presentAccess(a:Access) {return {id:a.id,code:a.code,name:a.name,dailyLimit:a.daily_limit,totalLimit:a.total_limit,dailyUsed:a.daily_used,totalUsed:a.total_used,remainingToday:Math.max(0,a.daily_limit-a.daily_used),remainingTotal:Math.max(0,a.total_limit-a.total_used),passwordConfigured:!!a.password_hash,loginEnabled:!!a.password_hash && a.is_active===1};}
export async function getAdminAccess(env:Env,id:string) {
 const row=await getAccess(env,id,'admin');
 return {salesman:{...presentAccess(row),telegramUserId:row.telegram_user_id ?? null}};
}
async function passwordHash(password:string,salt:string) {
 const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveBits']);
 return bytesToHex(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:new TextEncoder().encode(salt),iterations:100000},key,256));
}
export async function updateAccess(env:Env,id:string,input:Record<string,unknown>) {
 await getAccess(env,id);
 for(const k of ['dailyLimit','totalLimit']) if(!Number.isSafeInteger(input[k]) || Number(input[k])<0 || Number(input[k])>1000000) throw new AppError(400,'INVALID_QUOTA','Limits must be integers from 0 to 1000000');
 if(input.password!==undefined && (typeof input.password!=='string' || input.password.length<12 || input.password.length>128)) throw new AppError(400,'INVALID_PASSWORD','Password must be 12-128 characters');
 const salt=input.password===undefined?null:randomId();const hash=salt?await passwordHash(input.password as string,salt):null;
 await env.DB.prepare(`INSERT INTO salesman_access(salesman_id,password_hash,password_salt,daily_limit,total_limit) VALUES(?,?,?,?,?) ON CONFLICT(salesman_id) DO UPDATE SET daily_limit=excluded.daily_limit,total_limit=excluded.total_limit,password_hash=COALESCE(excluded.password_hash,salesman_access.password_hash),password_salt=COALESCE(excluded.password_salt,salesman_access.password_salt),token_version=salesman_access.token_version+CASE WHEN excluded.password_hash IS NULL THEN 0 ELSE 1 END`).bind(id,hash,salt,input.dailyLimit,input.totalLimit).run();
 return getAdminAccess(env,id);
}
export async function admitRate(env:Env,bucket:string,limit:number,seconds:number) {
 const now=nowSeconds();
 const row=await env.DB.prepare(`INSERT INTO rate_limits(bucket_key,count,window_start,expires_at) VALUES(?,1,?,?) ON CONFLICT(bucket_key) DO UPDATE SET count=CASE WHEN rate_limits.expires_at<=? THEN 1 ELSE rate_limits.count+1 END,window_start=CASE WHEN rate_limits.expires_at<=? THEN excluded.window_start ELSE rate_limits.window_start END,expires_at=CASE WHEN rate_limits.expires_at<=? THEN excluded.expires_at ELSE rate_limits.expires_at END WHERE rate_limits.expires_at<=? OR rate_limits.count<? RETURNING count`).bind(bucket,now,now+seconds,now,now,now,now,limit).first();
 if(!row) throw new AppError(429,'RATE_LIMITED','Too many requests. Please try again later');
}
export async function loginSalesman(env:Env,input:Record<string,unknown>,ip:string) {
 await admitRate(env,'sales-login-ip:'+await sha256Hex(ip),30,900);
 const code=normalizeSalesCode(input.code);
 await admitRate(env,'sales-login-code:'+code,5,900);
 if(typeof input.password!=='string' || input.password.length>128) throw new AppError(401,'INVALID_CREDENTIALS','Invalid code or password');
 const sales=await env.DB.prepare('SELECT id FROM salesmen WHERE code=?').bind(code).first<{id:string}>();
 const row=sales?await getAccess(env,sales.id):null;
 // A dummy derivation keeps unknown and unconfigured accounts comparable to incorrect passwords.
 const hash=await passwordHash(input.password,row?.password_salt || 'unconfigured-salesman-dummy-salt');
 if(!row || row.is_active!==1 || !row.password_hash || !timingSafeEqualStr(hash,row.password_hash)) throw new AppError(401,'INVALID_CREDENTIALS','Invalid code or password');
 const token=await signJwt({sub:row.id,role:'salesman',salesmanVersion:row.token_version!},env.JWT_SECRET,8*3600);
 return {token,salesman:presentAccess(row)};
}
function memberCode(value:unknown) {if(typeof value!=='string'||!/^[A-Za-z0-9_-]{3,64}$/.test(value.trim())) throw new AppError(400,'INVALID_MEMBER_CODE','Invalid member code');return value.trim().toUpperCase();}
export async function findCustomer(env:Env,raw:unknown) {
 const code=memberCode(raw);const user=await env.DB.prepare("SELECT id,referral_code,phone_e164 FROM users WHERE referral_code=? AND status='ACTIVE' AND phone_e164 IS NOT NULL").bind(code).first<{id:string;referral_code:string;phone_e164:string}>();
 if(!user) throw new AppError(404,'CUSTOMER_NOT_FOUND','Active phone-verified customer not found');
 return {id:user.id,memberCode:user.referral_code,maskedPhone:'*******'+user.phone_e164.slice(-4)};
}
export const saleReferencePattern = /^[A-Za-z0-9][A-Za-z0-9 _./-]{2,79}$/;
export function isTemporaryReference(reference:string) {
 return /^TMP(?:[-_./ ]|[0-9A-F]{32}$)/.test(reference.toUpperCase());
}
export function normalizeSaleReference(reference:string) {
 return reference.trim().toUpperCase().replace(/[-_./ ]/g,'');
}

type Grant = {id:string;request_key:string;salesman_id:string;salesman_code:string;salesman_name:string;member_code:string;masked_phone:string;sale_reference:string;purchase_quantity:number;tickets:number;created_at:number;reconciliation_status:string;reversed_at:number|null};
type AdminGrant = Grant & {reason:string|null;operator:string|null};
const grantFields='g.*,s.code salesman_code,s.name salesman_name,v.created_at reversed_at';
const grantFrom=` FROM ticket_grants g JOIN salesmen s ON s.id=g.salesman_id
 LEFT JOIN ticket_grant_reversals v ON v.grant_id=g.id`;
const grantSelect='SELECT '+grantFields+grantFrom;
const adminGrantSelect='SELECT '+grantFields+',v.reason,v.operator'+grantFrom;
function presentGrant(g:Grant) {return {id:g.id,salesmanId:g.salesman_id,salesmanCode:g.salesman_code,salesmanName:g.salesman_name,memberCode:g.member_code,maskedPhone:g.masked_phone,saleReference:g.sale_reference,purchaseQuantity:g.purchase_quantity,tickets:g.tickets,createdAt:g.created_at,reconciliationStatus:g.reconciliation_status};}
function presentAdminGrant(g:AdminGrant) {
 return {...presentGrant(g),reversal:g.reversed_at===null?null:{reason:g.reason,operator:g.operator,createdAt:g.reversed_at}};
}
const duplicateReference=()=>new AppError(409,'SALE_REFERENCE_EXISTS','This purchase already received a ticket');
export async function createGrant(env:Env,id:string,version:number,input:Record<string,unknown>,key:string|undefined) {
 if(!key||!/^[A-Za-z0-9_-]{8,128}$/.test(key)) throw new AppError(400,'INVALID_IDEMPOTENCY_KEY','Idempotency-Key must be 8-128 letters, digits, hyphens or underscores');
 const code=memberCode(input.memberCode);
 if(typeof input.saleReference!=='string'||!saleReferencePattern.test(input.saleReference.trim())) throw new AppError(400,'INVALID_SALE_REFERENCE','Sale reference must be 3-80 ASCII characters');
 const reference=input.saleReference.trim().toUpperCase();
 if(!Number.isSafeInteger(input.purchaseQuantity)||Number(input.purchaseQuantity)<1||Number(input.purchaseQuantity)>1000000) throw new AppError(400,'INVALID_PURCHASE_QUANTITY','Purchase quantity must be 1-1000000');
 const replay=async()=>{
  const g=await env.DB.prepare(grantSelect+' WHERE g.request_key=?').bind(key).first<Grant>();
  if(!g)return null;
  if(g.salesman_id!==id||g.member_code!==code||g.sale_reference!==reference||g.purchase_quantity!==input.purchaseQuantity)
   throw new AppError(409,'IDEMPOTENCY_CONFLICT','Request key belongs to a different grant');
  if(g.reversed_at!==null)throw new AppError(409,'GRANT_REVERSED','这笔发放已冲正，请联系管理员');
  return {grant:presentGrant(g),replayed:true};
 };
 const existing=await replay();if(existing)return existing;
 if(isTemporaryReference(reference))
  throw new AppError(400,'TEMPORARY_REFERENCE_NOT_ALLOWED','暂不支持临时单号发放，请使用正式单号');
 const user=await findCustomer(env,code);const grantId=randomId('grant'),now=nowSeconds();
 try {
  // Resolve occupied references before quota and invoice triggers, even after a reversal.
  await env.DB.prepare(`INSERT INTO ticket_grants(id,request_key,salesman_id,token_version,user_id,member_code,masked_phone,sale_reference,purchase_quantity,created_at,singapore_day)
   SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM ticket_grants WHERE request_key=?)
   AND NOT EXISTS(SELECT 1 FROM ticket_grant_references WHERE reference_key=?)`)
   .bind(grantId,key,id,version,user.id,code,user.maskedPhone,reference,input.purchaseQuantity,now,singaporeDay(now),key,normalizeSaleReference(reference)).run();
 }
 catch(error) {
  const raced=await replay();if(raced)return raced;
  const message=String(error);
  if(message.includes('CLUB_INVOICE_MISMATCH'))throw new AppError(409,'INVOICE_CONFLICT','Check voucher invoice');
  if(message.includes('GRANT_SESSION_INVALID'))throw new AppError(401,'INVALID_SALESMAN_TOKEN','Session expired or invalid');
  if(message.includes('GRANT_CUSTOMER_INVALID'))throw new AppError(404,'CUSTOMER_NOT_FOUND','Active phone-verified customer not found');
  if(message.includes('GRANT_QUOTA_EXCEEDED'))throw new AppError(409,'QUOTA_EXCEEDED','Daily or lifetime ticket limit reached');
  if(message.includes('SALE_REFERENCE_EXISTS')||message.includes('ticket_grants.sale_reference')||
     message.includes('ticket_grant_references.reference_key'))throw duplicateReference();
  throw error;
 }
 const result=await replay();
 if(!result)throw duplicateReference();
 return {...result,replayed:result.grant.id!==grantId};
}
export async function listGrants(env:Env,id:string|undefined,rawLimit?:string,rawOffset?:string,viewer:'salesman'|'admin'='salesman') {
 const limit=rawLimit===undefined?25:Number(rawLimit),offset=rawOffset===undefined?0:Number(rawOffset);
 if((rawLimit!==undefined&&!/^\d+$/.test(rawLimit))||(rawOffset!==undefined&&!/^\d+$/.test(rawOffset))||!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0) throw new AppError(400,'INVALID_PAGINATION','Invalid limit or offset');
 const where=id?' WHERE g.salesman_id=?':'';const args=id?[id]:[];
 const select=viewer==='admin'?adminGrantSelect:grantSelect;
 const rows=await env.DB.prepare(select+where+' ORDER BY g.created_at DESC,g.id LIMIT ? OFFSET ?').bind(...args,limit,offset).all<AdminGrant>();
 const count=await env.DB.prepare('SELECT count(*) total FROM ticket_grants g'+where).bind(...args).first<{total:number}>();
 const grants=rows.results.map(g=>viewer==='admin'?presentAdminGrant(g):{...presentGrant(g),reversedAt:g.reversed_at});
 return {grants,total:count!.total,limit,offset};
}

function reversalField(value:unknown,max:number) {
 const raw=typeof value==='string'?value:'';
 const trimmed=raw.trim();
 // Bound the allocation before counting Unicode code points, including surrogate pairs.
 if(!trimmed||trimmed.length>max*2||[...trimmed].length>max||/\p{Cc}/u.test(raw))
  throw new AppError(400,'INVALID_GRANT_REVERSAL','请填写冲正原因（1–200 个字符）和操作人（1–80 个字符），不得包含控制字符');
 return trimmed;
}

export async function reverseGrant(db:D1Database,id:string,input:Record<string,unknown>) {
 const reason=reversalField(input.reason,200),operator=reversalField(input.operator,80);
 try {
  // The balance snapshot and trigger debit share a single serialized D1 statement.
  await db.prepare(`INSERT INTO ticket_grant_reversals(grant_id,reason,operator,remaining_tickets,purchase_tickets)
   SELECT g.id,?,?,u.spin_tickets-1-(u.pending_guest_id IS NOT NULL),u.purchase_tickets-1
   FROM ticket_grants g JOIN users u ON u.id=g.user_id
   WHERE g.id=? AND NOT EXISTS(SELECT 1 FROM ticket_grant_reversals v WHERE v.grant_id=g.id)`)
   .bind(reason,operator,id).run();
 } catch(error) {
  if(String(error).includes('GRANT_TICKET_SPENT'))
   throw new AppError(409,'GRANT_TICKET_SPENT','购买抽奖机会已使用，需人工处理，未做任何扣减');
  throw error;
 }
 const row=await db.prepare(`SELECT ${grantFields},v.reason,v.operator,v.remaining_tickets,v.purchase_tickets
  ${grantFrom} WHERE g.id=?`).bind(id).first<AdminGrant & {remaining_tickets:number;purchase_tickets:number}>();
 if(!row)throw new AppError(404,'GRANT_NOT_FOUND','找不到这笔发放记录');
 if(row.reason!==reason||row.operator!==operator)
  throw new AppError(409,'GRANT_ALREADY_REVERSED','这笔发放已由其他冲正请求处理');
 return {grant:presentAdminGrant(row),remainingTickets:row.remaining_tickets,purchaseTickets:row.purchase_tickets};
}
