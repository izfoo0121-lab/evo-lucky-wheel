import { AppError } from '../db/helpers.ts';
import { randomId } from '../lib/crypto.ts';
import { downloadTelegramFile } from '../lib/telegram.ts';
import type { Env } from '../types.ts';
import { isTemporaryReference, normalizeSaleReference, saleReferencePattern } from './ticket-grants.service.ts';

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

type InvoiceDocument = { messageId: number; fileId: string; fileSize: number | null };

export function parseInvoiceDocument(messageId: number, document: unknown) {
  if (!Number.isSafeInteger(messageId) || messageId <= 0 || !isObject(document)) return;
  const { mime_type, file_name, file_id, file_size } = document;
  if (mime_type !== 'application/pdf' && !(typeof file_name === 'string' && /\.pdf$/i.test(file_name))) return;
  if (typeof file_id !== 'string' || !file_id.trim() || file_id.length > 512) return;
  if (file_size !== undefined && (typeof file_size !== 'number' || !Number.isSafeInteger(file_size) || file_size < 0)) return;
  return { command: 'invoice' as const, arg: '', messageId, fileId: file_id, fileSize: file_size ?? null };
}

export async function prepareInvoiceReply(db: D1Database, updateId: number, chatId: string, doc: InvoiceDocument) {
  const tooLarge = doc.fileSize !== null && doc.fileSize > 20 * 1024 * 1024;
  const active = 'FROM salesmen WHERE telegram_user_id=? AND is_active=1';
  if (!tooLarge) {
    const queued = await db.prepare(`INSERT INTO invoice_checks
      (id,update_id,salesman_id,chat_id,message_id,file_id,file_size,received_at)
      SELECT ?,?,id,?,?,?,?,unixepoch() ${active}
      ON CONFLICT(update_id) DO NOTHING`)
      .bind(randomId('check'),updateId,chatId,doc.messageId,doc.fileId,doc.fileSize,chatId).run();
    // An earlier attempt may have queued this update before a cooldown or a change of binding.
    const prior = !queued.meta.changes && await db.prepare(`SELECT salesman_id IN (SELECT id ${active}) AS still_bound
      FROM invoice_checks WHERE update_id=?`).bind(chatId,updateId).first<{still_bound:number}>();
    if (prior && !prior.still_bound) return {
      text:'Fail telah diterima. Jika tersalah hantar, abaikan mesej ini.\n已收到文件。如为误发，请忽略此消息。',
      markup:undefined,
    };
    if (queued.meta.changes || prior) {
      return { text:'已收到，仅作核对登记。请照常在销售页发放抽奖机会。', markup:undefined };
    }
  } else if (await db.prepare('SELECT 1 '+active).bind(chatId).first()) {
    return { text:'文件过大（超过 20 MB），无法核对。请照常在销售页发放抽奖机会。', markup:undefined };
  }
  return {
    text:'Fail ini tidak dapat diproses. Jika tersalah hantar, abaikan mesej ini.\n此文件无法处理。如为误发，请忽略此消息。',
    markup:undefined,
  };
}

export async function listInvoiceJobs(db: D1Database, rawLimit = '20') {
  const limit = Number(rawLimit);
  if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new AppError(400,'INVALID_PAGINATION','limit must be an integer from 1 to 50');
  }
  const rows = await db.prepare(`SELECT c.id,s.code AS salesman_code,c.received_at,c.file_size
    FROM invoice_checks c JOIN salesmen s ON s.id=c.salesman_id
    WHERE c.check_status IS NULL ORDER BY c.received_at,c.id LIMIT ?`).bind(limit).all();
  return { jobs:rows.results };
}

function checkNotFound(): never {
  throw new AppError(404,'CHECK_NOT_FOUND','Invoice check not found');
}

export async function getInvoiceFile(env: Env, id: string) {
  const row = await env.DB.prepare('SELECT id,file_id FROM invoice_checks WHERE id=?')
    .bind(id).first<{id:string;file_id:string}>();
  if (!row) checkNotFound();
  return { id:row.id, body:await downloadTelegramFile(env,row.file_id) };
}

export function invalidCheckResult(): never {
  throw new AppError(400,'INVALID_CHECK_RESULT','Invalid invoice check result');
}

function hasFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return isObject(value) && Object.keys(value).length === fields.length && fields.every(k=>Object.hasOwn(value,k));
}

function validDate(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(value+'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10) === value;
}

const controls = /[\x00-\x1f\x7f-\x9f]/;
const statuses = ['PASS','DUPLICATE','MANUAL_REVIEW','REJECTED'];

function normalizeResult(value: unknown) {
  if (!hasFields(value,['check_status','invoice_number','invoice_date','quantities','issue_codes','file_sha256','checker_version'])) {
    invalidCheckResult();
  }
  const { check_status, invoice_number, invoice_date, quantities, issue_codes, file_sha256, checker_version } = value;
  if (typeof check_status !== 'string' || !statuses.includes(check_status) ||
      (invoice_number !== null && (typeof invoice_number !== 'string' || controls.test(invoice_number))) ||
      (invoice_date !== null && !validDate(invoice_date)) ||
      !Array.isArray(quantities) || quantities.length > 50 ||
      !Array.isArray(issue_codes) || issue_codes.length > 30 ||
      (file_sha256 !== null && (typeof file_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file_sha256))) ||
      typeof checker_version !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(checker_version)) invalidCheckResult();

  const number = invoice_number?.trim() ?? null;
  if (number !== null && (!number || [...number].length > 80)) invalidCheckResult();
  const pass = check_status === 'PASS';
  if (pass) {
    if (!number || !saleReferencePattern.test(number) || isTemporaryReference(number) ||
        !invoice_date || !file_sha256 || !quantities.length || issue_codes.length) invalidCheckResult();
  } else if (!issue_codes.length) invalidCheckResult();

  if (new Set(issue_codes).size !== issue_codes.length ||
      issue_codes.some(code=>typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(code))) invalidCheckResult();
  const units = new Set<string>();
  const items = quantities.map(item => {
    if (!hasFields(item,['uom','quantity'])) invalidCheckResult();
    const { uom, quantity } = item;
    if (typeof uom !== 'string' || !uom.trim() || [...uom].length > 20 || controls.test(uom) || units.has(uom) ||
        typeof quantity !== 'string' || quantity.length > 64 || !/^-?\d+(?:\.\d+)?$/.test(quantity) ||
        (pass && Number(quantity) <= 0)) invalidCheckResult();
    units.add(uom);
    return { uom, quantity };
  });
  // Rebuild both object levels in a stable key order. Arrays retain the checker's ordering.
  return { check_status, invoice_number:number, invoice_date, quantities:items, issue_codes, file_sha256, checker_version };
}

type Receipt = { id:string; check_status:string; checked_at:number };

export async function recordInvoiceResult(db: D1Database, id: string, input: unknown) {
  const result = normalizeResult(input);
  const json = JSON.stringify(result);
  const reference = normalizeSaleReference(result.invoice_number ?? '') || null;
  const saved = await db.prepare(`UPDATE invoice_checks
    SET check_status=?,reference_key=?,result_json=?,checked_at=unixepoch()
    WHERE id=? AND check_status IS NULL RETURNING id,check_status,checked_at`)
    .bind(result.check_status,reference,json,id).first<Receipt>();
  if (saved) return { ...saved, replayed:false };

  const prior = await db.prepare('SELECT id,check_status,checked_at,result_json FROM invoice_checks WHERE id=?')
    .bind(id).first<Receipt & {result_json:string}>();
  if (!prior) checkNotFound();
  if (prior.result_json !== json) throw new AppError(409,'CHECK_ALREADY_RECORDED','A different result was already recorded');
  return { id:prior.id, check_status:prior.check_status, checked_at:prior.checked_at, replayed:true };
}
