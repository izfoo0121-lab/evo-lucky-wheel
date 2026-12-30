import { AppError } from '../db/helpers.ts';
import { hmacSha256Hex, randomId } from '../lib/crypto.ts';
import { admitRate, isTemporaryReference, normalizeSaleReference, saleReferencePattern } from './ticket-grants.service.ts';
import type { Env } from '../types.ts';

type Input = Record<string,unknown>;
const invalid = () => new AppError(400,'INVALID_REDEMPTION','Check invoice and purchase details');
const unavailable = () => new AppError(409,'LOCK_UNAVAILABLE','Code or lock unavailable');
const mismatch = () => new AppError(409,'INVOICE_CONFLICT','Check the original invoice');
const receiptFields = `r.id,r.sale_reference,r.member_code,r.purchase_quantity,r.amount_cents,
 r.discount_cents,r.stacked,r.created_at,r.review,r.review_version,r.reviewed_at,s.code salesman_code`;
type Receipt = {id:string;sale_reference:string;member_code:string;purchase_quantity:number;
 amount_cents:number;discount_cents:number;stacked:number;created_at:number;review:string};

export async function lockVoucher(env:Env,seller:string,version:number,body:Input) {
  await admitRate(env,'club-verify:'+seller,12,60);
  const value=body.code;
  if(typeof value!=='string') throw invalid();
  const pin=/^[0-9]{6}$/.test(value);
  if(!pin && !/^EVO1:[a-f0-9]{32}$/.test(value)) throw invalid();
  const member=typeof body.memberCode==='string'?body.memberCode.trim().toUpperCase():'';
  if(pin && !/^[A-Z0-9_-]{3,64}$/.test(member)) throw invalid();
  const digest=await hmacSha256Hex(env.JWT_SECRET,(pin?'voucher-pin:':'voucher-qr:')+value);
  const field=pin?'pin_digest':'qr_digest';
  // Re-scanning an existing lock returns it only to its owner, without extending it.
  await env.DB.prepare(`INSERT INTO club_locks(id,coupon_id,code_id,salesman_id,token_version,expires_at)
    SELECT ?,v.coupon_id,v.id,?,?,min(v.expires_at,unixepoch()+120)
    FROM active_voucher_codes v JOIN users u ON u.id=v.user_id
    WHERE v.${field}=? AND (?=0 OR u.referral_code=?)
    AND EXISTS(SELECT 1 FROM salesman_access a JOIN salesmen s ON s.id=a.salesman_id
      WHERE s.id=? AND s.is_active=1 AND a.token_version=?)
    ON CONFLICT(coupon_id) DO UPDATE SET id=excluded.id,code_id=excluded.code_id,
      salesman_id=excluded.salesman_id,token_version=excluded.token_version,expires_at=excluded.expires_at
    WHERE NOT EXISTS(SELECT 1 FROM live_club_locks WHERE id=club_locks.id)`)
    .bind(randomId('use'),seller,version,digest,Number(pin),member,seller,version).run();
  const lock=await env.DB.prepare(`SELECT l.id,l.expires_at,unixepoch() AS now,c.discount_cents,c.min_spend_cents,
    t.min_units,t.stackable,u.referral_code member_code,substr(u.phone_e164,-4) phone_tail
    FROM live_club_locks l JOIN voucher_codes v ON v.id=l.code_id JOIN coupons c ON c.id=l.coupon_id
    JOIN users u ON u.id=l.user_id LEFT JOIN coupon_terms t ON t.coupon_id=c.id
    WHERE l.salesman_id=? AND l.token_version=? AND v.${field}=? AND (?=0 OR u.referral_code=?)`)
    .bind(seller,version,digest,Number(pin),member).first();
  if(!lock) throw unavailable();
  return {lock};
}

export async function confirmVoucher(env:Env,seller:string,version:number,id:string,body:Input) {
  const {quantity,amountCents,stacked,memberCode,saleReference}=body;
  if(typeof saleReference!=='string'||!saleReferencePattern.test(saleReference.trim())||
    typeof memberCode!=='string'||typeof stacked!=='boolean'||body.confirmed!==true||
    typeof quantity!=='number'||!Number.isSafeInteger(quantity)||quantity<1||quantity>1000000||
    typeof amountCents!=='number'||!Number.isSafeInteger(amountCents)||amountCents<1||amountCents>100000000)
    throw invalid();
  const invoice=saleReference.trim().toUpperCase();
  const temporary=isTemporaryReference(invoice);
  const referenceKey=normalizeSaleReference(invoice);
  // Temporary invoices can only replay an existing receipt under the same lock ID.
  const result=temporary ? null : await env.DB.prepare(`INSERT INTO club_redemptions
    (id,coupon_id,salesman_id,user_id,member_code,sale_reference,purchase_quantity,amount_cents,discount_cents,stacked)
    SELECT l.id,c.id,l.salesman_id,l.user_id,u.referral_code,?,?,?,c.discount_cents,?
    FROM live_club_locks l JOIN coupons c ON c.id=l.coupon_id JOIN users u ON u.id=l.user_id
    LEFT JOIN coupon_terms t ON t.coupon_id=c.id
    WHERE l.id=? AND l.salesman_id=? AND l.token_version=? AND u.referral_code=?
    AND ?>=coalesce(t.min_units,1) AND (?=0 OR t.stackable=1 OR t.coupon_id IS NULL)
    AND ?>=max(c.min_spend_cents,c.discount_cents) AND c.discount_cents>0 AND c.discount_bps=0
    AND NOT EXISTS(SELECT 1 FROM club_redemption_invoices WHERE reference_key=?)
    AND NOT EXISTS(SELECT 1 FROM active_ticket_grant_invoices g WHERE g.reference_key=?
      AND (g.user_id<>l.user_id OR g.salesman_id<>l.salesman_id OR g.purchase_quantity<>?))
    ON CONFLICT DO NOTHING`)
    .bind(invoice,quantity,amountCents,Number(stacked),id,seller,version,memberCode,quantity,Number(stacked),
      amountCents,referenceKey,referenceKey,quantity).run();
  const receipt=await env.DB.prepare(`SELECT ${receiptFields} FROM club_redemptions r
    JOIN salesmen s ON s.id=r.salesman_id WHERE r.id=? AND r.salesman_id=?`).bind(id,seller).first<Receipt>();
  if(receipt){
    if(receipt.sale_reference!==invoice||receipt.member_code!==memberCode||receipt.purchase_quantity!==quantity||
      receipt.amount_cents!==amountCents||receipt.stacked!==Number(stacked)) throw mismatch();
    return {receipt,replayed:!result?.meta.changes};
  }
  if(temporary) throw invalid();
  if(!await env.DB.prepare('SELECT 1 FROM live_club_locks WHERE id=? AND salesman_id=? AND token_version=?')
    .bind(id,seller,version).first()) throw unavailable();
  if(await env.DB.prepare(`SELECT 1 FROM club_redemption_invoices WHERE reference_key=? UNION ALL
    SELECT 1 FROM active_ticket_grant_invoices WHERE reference_key=? AND (member_code<>? OR salesman_id<>? OR purchase_quantity<>?)`)
    .bind(referenceKey,referenceKey,memberCode,seller,quantity).first()) throw mismatch();
  throw invalid();
}

const decisions=['PENDING','MATCHED','FLAGGED'];
export async function history(db:D1Database,seller:string|undefined,query:Record<string,string>) {
  const {invoice='',review='',offset='0'}=query;
  if(!/^\d{1,8}$/.test(offset)||invoice.length>80||(review&&!decisions.includes(review))) throw invalid();
  const filter=`FROM club_redemptions r JOIN salesmen s ON s.id=r.salesman_id
    WHERE (?='' OR r.salesman_id=?) AND (?='' OR r.sale_reference=?) AND (?='' OR r.review=?)`;
  const ref=invoice.trim().toUpperCase();
  const args=[seller||'',seller||'',ref,ref,review,review];
  // One statement keeps reviews, page rows and totals in the same read snapshot.
  // Anchor on the aggregate so an out-of-range page still carries the real totals.
  const {results}=await db.prepare(`SELECT totals.*,page.* FROM
    (SELECT count(*) total,coalesce(sum(r.discount_cents),0) discount ${filter}) totals
    LEFT JOIN (SELECT ${receiptFields} ${filter}
      ORDER BY r.created_at DESC,r.id LIMIT 25 OFFSET ?) page ON 1
    ORDER BY page.created_at DESC,page.id`)
    .bind(...args,...args,Number(offset)).all<Receipt & {total:number;discount:number}>();
  const {total,discount}=results[0]!;
  const rows=results.filter(r=>r.id!==null).map(({total,discount,...receipt})=>receipt);
  return {rows,total,discount};
}

export async function reviewReceipt(db:D1Database,id:string,body:Input) {
  const {decision,previous,revision}=body;
  if(typeof revision!=='number'||!Number.isSafeInteger(revision)||revision<0||decision===previous) throw invalid();
  if(typeof decision!=='string'||typeof previous!=='string'||!decisions.includes(decision)||!decisions.includes(previous)) throw invalid();
  const result=await db.prepare('UPDATE club_redemptions SET review=?,reviewed_at=unixepoch(),review_version=review_version+1 WHERE id=? AND review=? AND review_version=?')
    .bind(decision,id,previous,revision).run();
  if(!result.meta.changes) throw new AppError(409,'REVIEW_CHANGED','Reload records');
  return {ok:true};
}
