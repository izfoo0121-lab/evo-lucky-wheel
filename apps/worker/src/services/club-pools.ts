import { AppError } from '../db/helpers.ts';
import { randomId } from '../lib/crypto.ts';

export type Pool = 'WELCOME' | 'PURCHASE';

function poolName(value: string): Pool {
  if (value !== 'WELCOME' && value !== 'PURCHASE') throw invalid();
  return value;
}

const invalid = () => new AppError(400, 'INVALID_POOL', 'Invalid prize configuration');
function integer(value: unknown, low: number, high: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < low || value > high) throw invalid();
  return value;
}

const conflict = () => new AppError(409,'POOL_CHANGED','Refresh the prize pool');
type Body = Record<string,unknown>;
function date(value: unknown) {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10)!==value) throw invalid();
  return value;
}
function stockLimit(value: unknown) {
  return value === null ? null : integer(value,0,1_000_000);
}

// Fixed coupons already snapshot title on issue and reference a specific prize revision
// while held. Keep the original title format unless the owner adds a display name.
const amountTitle = (cents:number) => 'RM ' + (cents/100).toFixed(2);
export function fixedLabel(title:string, cents:number) {
  const prefix = amountTitle(cents) + ' · ';
  return title.startsWith(prefix) ? title.slice(prefix.length) : '';
}
function prizeTitle(cents:number, label:unknown) {
  if (typeof label !== 'string' || /[\u0000-\u001f\u007f-\u009f\ud800-\udfff\u202a-\u202e\u2066-\u2069<>]/u.test(label)) throw invalid();
  const name = label.trim();
  if (name.length > 48 || /(?:RM\s*\d|MYR\s*\d|\d\s*%|^\d+(?:[.,]\d+)?$)/i.test(name.normalize('NFKC'))) throw invalid();
  return amountTitle(cents) + (name ? ' · ' + name : '');
}

// Keep round trips from the owner UI (including pre-label clients) intact. Never
// silently turn a product, percentage or draft payload into a live fixed coupon.
const poolFields = new Set(['pool','revision','enabled','daily','monthly','start','end','maxCents','history','today','month','prizes']);
const prizeFields = new Set(['cents','label','weight','days','delay','minUnits','stackable','active','stock','stockKey','used','held']);

export async function readPool(db: D1Database, name: string, version?: number) {
  const pool = poolName(name);
  const {results} = await db.prepare(`SELECT b.*, budget.today,budget.month,
    p.title,p.discount_cents AS cents,p.weight,p.valid_days AS days,p.delay_days AS delay,p.min_units AS minUnits,p.stackable,
    p.club_active AS active,p.stock_key AS stockKey,s.used,s.held,
    (SELECT stock_total FROM wheel_prizes WHERE stock_key=p.stock_key ORDER BY revision DESC LIMIT 1) AS stock
    FROM club_budget budget JOIN club_pools b ON b.pool=budget.pool AND b.revision=coalesce(?,budget.revision)
    JOIN wheel_prizes p ON p.pool=b.pool AND p.revision=b.revision
    JOIN club_stock s ON s.stock_key=p.stock_key WHERE b.pool=? ORDER BY p.sort_order`)
    .bind(version ?? null,pool).all<{
      revision:number; enabled:number; daily_cents:number; monthly_cents:number; today:number; month:number;
      start_day:string|null; end_day:string|null; max_cents:number;
      cents:number; weight:number; days:number; delay:number; minUnits:number; stackable:number; active:number; stock:number|null;
      title:string; stockKey:string; used:number; held:number;
    }>();
  const b = results[0];
  if (!b) throw invalid();
  const history = await db.prepare(`SELECT revision, created_at, restored_from, stock_edit,
    daily_cents,monthly_cents,enabled,start_day,end_day FROM club_pools
    WHERE pool=? AND revision<? ORDER BY revision DESC`).bind(pool,b.revision).all();
  return { pool, revision:b.revision, enabled:Boolean(b.enabled), daily:b.daily_cents, monthly:b.monthly_cents,
    start:b.start_day,end:b.end_day,maxCents:b.max_cents,history:history.results,
    today:b.today, month:b.month, prizes:results.map(({title,cents,weight,days,delay,minUnits,stackable,active,stock,stockKey,used,held}) =>
      ({cents,label:fixedLabel(title,cents),weight:weight/100,days,delay,minUnits,stackable:Boolean(stackable),active:Boolean(active),stock,stockKey,used,held})) };
}

export async function publishPool(db:D1Database,name:string,body:Body,action:'save'|'restore'|'stock'='save') {
  const pool = poolName(name);
  if (action==='save' && Object.keys(body).some(key=>!poolFields.has(key))) throw invalid();
  const revision = integer(body.revision,1,1_000_000);
  const current = await readPool(db,pool);
  if (current.revision !== revision) throw conflict();
  const from = action==='restore' ? integer(body.from,1,revision-1) : null;
  const base = from ? await readPool(db,pool,from) : current;
  let stockEdit = null;
  if (action==='stock') {
    const row = base.prizes.find(p=>p.stockKey===body.stockKey);
    if (!row) throw invalid();
    row.stock = stockLimit(body.stock);
    if (row.stock !== null && row.stock < row.used+row.held) throw conflict();
    stockEdit = row.stockKey;
  }
  const config = action==='save' ? {...base,...body} : base;
  const start=date(config.start), end=date(config.end);
  const max=integer(config.maxCents,1,100_000_000);
  const daily=integer(config.daily,1,100_000_000);
  const monthly=integer(config.monthly,daily,100_000_000);
  if ((start && end && start>end) || typeof config.enabled !== 'boolean' || !Array.isArray(config.prizes) ||
      !config.prizes.length || config.prizes.length>8) throw invalid();
  // Resolve existing rows by identity before matching older clients by amount.
  // A new row may reuse the previous amount of a prize moved in this same edit.
  const explicitKeys = new Set(config.prizes.map(p=>p?.stockKey));
  const amounts = new Set<number>(), keys = new Set<string>();
  let total=0;
  const inserts=config.prizes.map((item,index)=>{
    if (!item || typeof item.active !== 'boolean' || Object.keys(item).some(key=>!prizeFields.has(key))) throw invalid();
    const cents=integer(item.cents,1,max);
    const days=integer(item.days,1,365);
    const delay=integer(item.delay === undefined ? Number(pool==='PURCHASE') : item.delay,0,365);
    const weight=integer(Math.round(item.weight*100),1,10000);
    if (typeof item.weight!=='number' || Math.abs(item.weight*100-weight)>1e-8) throw invalid();
    const old=item.stockKey===undefined ? base.prizes.find(p=>p.cents===cents && !explicitKeys.has(p.stockKey))
      : base.prizes.find(p=>p.stockKey===item.stockKey);
    if (!old && item.stockKey!==undefined) throw invalid();
    const title = prizeTitle(cents, item.label === undefined ? old?.label ?? '' : item.label);
    const minUnits=integer(item.minUnits===undefined ? old?.minUnits ?? 1 : item.minUnits,1,999);
    const stackable=item.stackable===undefined ? old?.stackable ?? false : item.stackable;
    if (typeof stackable!=='boolean') throw invalid();
    const stock=stockLimit(item.stock);
    if (old && stock!==old.stock) throw invalid();
    const id=randomId('prize');
    const key=old?.stockKey ?? id;
    if (keys.has(key) || amounts.has(cents) || (item.active && cents>daily)) throw invalid();
    keys.add(key); amounts.add(cents);
    if (item.active) total+=weight;
    return db.prepare(`INSERT INTO wheel_prizes
      (id,code,title,prize_type,discount_cents,weight,valid_days,sort_order,pool,revision,stock_total,
       is_active,club_active,stock_key,delay_days,min_units,stackable)
      VALUES(?,?,?,'COUPON_FIXED',?,?,?,?,?,?,?,0,?,?,?,?,?)`)
      .bind(id,id,title,cents,weight,days,index,pool,revision+1,stock,Number(item.active),key,delay,minUnits,Number(stackable));
  });
  if (total!==10000) throw invalid();
  try {
    await db.batch([db.prepare(`INSERT INTO club_pools
      (pool,revision,daily_cents,monthly_cents,enabled,created_at,max_cents,start_day,end_day,restored_from,stock_edit)
      VALUES(?,?,?,?,?,unixepoch(),?,?,?,?,?)`)
      .bind(pool,revision+1,daily,monthly,Number(config.enabled),max,start,end,from,stockEdit), ...inserts]);
  } catch (error) {
    if (String(error).includes('STOCK_CONFLICT') || (await readPool(db,pool)).revision !== revision) throw conflict();
    throw error;
  }
  return readPool(db,pool);
}

export async function controls(db:D1Database,body?:Body) {
  if (body) {
    const revision=integer(body.revision,1,1_000_000);
    const from=body.from===undefined ? null : integer(body.from,1,revision-1);
    const old=from ? await db.prepare('SELECT * FROM club_controls WHERE revision=?')
      .bind(from).first<{paused:number;legacy_enabled:number;purchase_first:number}>() : null;
    if (from && !old) throw invalid();
    const flags=old ? [old.paused,old.legacy_enabled,old.purchase_first] :
      [body.paused,body.legacy_enabled,body.purchase_first].map(v=>{
        if (typeof v!=='boolean') throw invalid();
        return Number(v);
      });
    const result=await db.prepare(`INSERT INTO club_controls
      SELECT revision+1,?,?,?,unixepoch(),? FROM club_policy WHERE revision=?`)
      .bind(...flags,from,revision).run();
    if (!result.meta.changes) throw conflict();
  }
  const {results}=await db.prepare('SELECT * FROM club_controls ORDER BY revision DESC').all();
  return {current:results[0],history:results.slice(1)};
}
