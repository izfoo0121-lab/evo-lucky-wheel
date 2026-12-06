import { AppError } from '../db/helpers.ts';
import { nowSeconds, randomCode, randomId } from '../lib/crypto.ts';
import type { Env } from '../types.ts';

type SalesmanRow = { id: string; code: string; name: string; is_active: number; created_at: number; verified_count: number };
const selectSalesmen = `SELECT s.*, (SELECT count(*) FROM salesman_acquisitions a WHERE a.salesman_id = s.id) AS verified_count FROM salesmen s`;

export function normalizeSalesCode(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{3,32}$/.test(value.trim())) {
    throw new AppError(400, 'INVALID_SALES_CODE', 'Sales code must be 3-32 letters, digits, underscores or hyphens');
  }
  return value.trim().toUpperCase();
}

function inviteUrl(env: Env, code: string) {
  let url: URL;
  try { url = new URL(env.WEBAPP_PUBLIC_URL || 'http://127.0.0.1:8788'); }
  catch { throw new AppError(500, 'INVALID_WEBAPP_URL', 'Public app URL is not configured correctly'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new AppError(500, 'INVALID_WEBAPP_URL', 'Public app URL must use HTTP or HTTPS');
  }
  url.pathname = url.pathname.replace(/\/$/, '') + '/';
  url.search = ''; url.hash = ''; url.searchParams.set('sales', code);
  return url.toString();
}

function present(env: Env, row: SalesmanRow) {
  return {id:row.id,code:row.code,name:row.name,isActive:row.is_active === 1,createdAt:row.created_at,inviteUrl:inviteUrl(env,row.code),verifiedCount:row.verified_count};
}

async function getSalesman(env: Env, id: string) {
  const row = await env.DB.prepare(selectSalesmen + ' WHERE s.id = ?').bind(id).first<SalesmanRow>();
  if (!row) throw new AppError(404, 'SALESMAN_NOT_FOUND', 'Salesman not found');
  return row;
}

export async function listSalesmen(env: Env) {
  const rows = await env.DB.prepare(selectSalesmen + ' ORDER BY s.created_at DESC, s.id').all<SalesmanRow>();
  return {salesmen:rows.results.map(row=>present(env,row)),totalVerified:rows.results.reduce((sum,row)=>sum+row.verified_count,0)};
}

export async function createSalesman(env: Env, input: { name?: unknown; code?: unknown }) {
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 80 || /[\x00-\x1f\x7f]/.test(input.name)) {
    throw new AppError(400, 'INVALID_SALESMAN_NAME', 'Name must contain 1-80 characters');
  }
  const code = input.code === undefined ? randomCode(10) : normalizeSalesCode(input.code);
  inviteUrl(env,code); // Validate configuration before creating a record.
  const id = randomId('sales');
  const result = await env.DB.prepare('INSERT INTO salesmen (id, code, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(code) DO NOTHING').bind(id,code,input.name.trim(),nowSeconds()).run();
  if (!result.meta.changes) throw new AppError(409,'SALES_CODE_EXISTS','Sales code already exists');
  return {salesman:present(env,await getSalesman(env,id))};
}

export async function updateSalesman(env: Env, id: string, input: { isActive?: unknown }) {
  if (typeof input.isActive !== 'boolean') throw new AppError(400,'INVALID_ACTIVE_STATUS','isActive must be a boolean');
  await getSalesman(env,id);
  await env.DB.prepare('UPDATE salesmen SET is_active = ? WHERE id = ?').bind(input.isActive ? 1 : 0,id).run();
  return {salesman:present(env,await getSalesman(env,id))};
}

export async function listAcquisitions(env: Env, id: string, rawLimit?: string, rawOffset?: string) {
  const limit = rawLimit === undefined ? 25 : Number(rawLimit);
  const offset = rawOffset === undefined ? 0 : Number(rawOffset);
  if ((rawLimit !== undefined && !/^\d+$/.test(rawLimit)) || (rawOffset !== undefined && !/^\d+$/.test(rawOffset)) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new AppError(400,'INVALID_PAGINATION','limit must be 1-100 and offset a nonnegative integer');
  }
  const row = await getSalesman(env,id);
  const result = await env.DB.prepare('SELECT user_id, phone_e164, verified_at FROM salesman_acquisitions WHERE salesman_id = ? ORDER BY verified_at DESC, user_id LIMIT ? OFFSET ?').bind(id,limit,offset).all<{user_id:string;phone_e164:string;verified_at:number}>();
  return {salesman:{id:row.id,code:row.code,name:row.name},acquisitions:result.results.map(a=>({userId:a.user_id,maskedPhone:'*******'+a.phone_e164.slice(-4),verifiedAt:a.verified_at})),total:row.verified_count,limit,offset};
}
