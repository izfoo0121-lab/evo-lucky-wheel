import { AppError } from '../db/helpers.ts';

// This service deliberately has no publish operation or wheel-prize mapping.
const invalid = () => new AppError(400, 'INVALID_PRIZE_DRAFT', 'Invalid prize draft');
const fields = ['kind', 'name', 'sku', 'valueCents', 'percentBps', 'quantity', 'weightBps', 'validDays', 'delivery'];

function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).length !== keys.length || !keys.every(k => Object.hasOwn(value, k))) throw invalid();
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value)) throw invalid();
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) throw invalid();
  return trimmed;
}

function integer(value: unknown, low: number, high: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < low || value > high) throw invalid();
  return value;
}

function validateDrafts(value: unknown) {
  if (!Array.isArray(value) || value.length > 50) throw invalid();
  return Array.from(value, item => {
    const row = record(item, fields);
    const { kind, sku, percentBps } = row;
    if (kind !== 'PRODUCT' && kind !== 'PERCENT' && kind !== 'OTHER') throw invalid();
    if ((kind !== 'PRODUCT' && sku !== null) || (kind !== 'PERCENT' && percentBps !== null)) throw invalid();
    return {
      kind, name: text(row.name, 80), sku: sku === null ? null : text(sku, 64),
      valueCents: row.valueCents === null ? null : integer(row.valueCents, 0, 100_000_000),
      percentBps: percentBps === null ? null : integer(percentBps, 1, 10000),
      quantity: row.quantity === null ? null : integer(row.quantity, 1, 1_000_000),
      weightBps: row.weightBps === null ? null : integer(row.weightBps, 0, 10000),
      validDays: row.validDays === null ? null : integer(row.validDays, 1, 365),
      delivery: row.delivery === null ? null : text(row.delivery, 120),
    };
  });
}

export async function readPrizeDrafts(db: D1Database) {
  const row = await db.prepare('SELECT revision,drafts FROM prize_draft_versions ORDER BY revision DESC LIMIT 1')
    .first<{ revision: number; drafts: string }>();
  return row ? { revision: row.revision, drafts: validateDrafts(JSON.parse(row.drafts)) } : { revision: 0, drafts: [] };
}

export async function savePrizeDrafts(db: D1Database, value: unknown) {
  const body = record(value, ['revision', 'drafts']);
  const revision = integer(body.revision, 0, Number.MAX_SAFE_INTEGER - 1);
  const drafts = validateDrafts(body.drafts);
  // A single statement checks the revision and appends the entire snapshot. Return
  // this writer's own version even if another owner saves before the response.
  const result = await db.prepare(
    'INSERT INTO prize_draft_versions (revision,drafts,created_at) ' +
    'SELECT ?,?,unixepoch() WHERE COALESCE((SELECT MAX(revision) FROM prize_draft_versions),0)=?'
  ).bind(revision + 1, JSON.stringify(drafts), revision).run();
  if (result.meta.changes !== 1) throw new AppError(409, 'PRIZE_DRAFT_CHANGED', 'Reload the prize drafts');
  return { revision: revision + 1, drafts };
}
