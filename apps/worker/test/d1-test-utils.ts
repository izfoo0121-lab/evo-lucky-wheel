import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Env } from '../src/types.ts';

export function createD1Shim(beforeMigration?: string) {
  const sqlite = new DatabaseSync(':memory:');
  const migrationSql = fs.readdirSync(path.resolve(import.meta.dirname, '../migrations')).filter(f => f.endsWith('.sql') && (!beforeMigration || f < beforeMigration)).sort().map(f => fs.readFileSync(path.resolve(import.meta.dirname, '../migrations', f), 'utf8')).join('\n');
  const seedSql = fs.readFileSync(
    path.resolve(import.meta.dirname, '../seed.sql'),
    'utf8'
  );
  sqlite.exec(migrationSql);
  sqlite.exec(seedSql);
  // Ordinary fixtures model a site that has already opened. Migration tests
  // apply 0013 separately and assert that a real upgrade starts paused.
  if (sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guest_trial_gate'").get()) {
    sqlite.exec('UPDATE guest_trial_gate SET paused=0 WHERE id=1');
  }

  const normalizeBindings = (args: unknown[]) =>
    args.map((v) => (v === undefined ? null : v));

  const dbShim = {
    prepare(sql: string) {
      let boundArgs: unknown[] = [];
      const stmt = sqlite.prepare(sql);
      const api = {
        bind(...args: unknown[]) {
          boundArgs = normalizeBindings(args);
          return api;
        },
        async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
          const row = stmt.get(...(boundArgs as [])) as Record<string, unknown> | undefined;
          if (!row) return null;
          if (colName) return (row[colName] as T) ?? null;
          return row as T;
        },
        async all<T = Record<string, unknown>>() {
          const results = stmt.all(...(boundArgs as [])) as T[];
          return { results, success: true, meta: { changes: 0 } };
        },
        _run() {
          const info = stmt.run(...(boundArgs as []));
          return {
            success: true,
            meta: { changes: Number(info.changes ?? 0) },
          };
        },
        async run() { return api._run(); },
      };
      return api;
    },
    async batch(stmts: Array<{ _run: () => unknown }>) {
      // D1 batches are serialized transactions: no await between statements.
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = stmts.map(s => s._run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
  };

  return { sqlite, db: dbShim as unknown as D1Database };
}

export function createTestEnv(db: D1Database): Env {
  return {
    DB: db,
    APP_ENV: 'local',
    JWT_SECRET: 'test-jwt-secret-key-32-chars-minimum',
    ADMIN_API_KEY: 'test-admin-key',
    SMS_PROVIDER: 'mock',
    ALLOW_MOCK_OTP: 'true',
    MOCK_OTP_CODE: '123456',
    TURNSTILE_MODE: 'mock',
    TG_API_MODE: 'mock',
    TG_BOT_TOKEN: '123456:test-bot-token',
    TG_BOT_USERNAME: 'TestGrowthBot',
    TG_WEBHOOK_SECRET: 'test-webhook-secret',
    TG_CHANNEL_ID: '@test_channel',
    TG_CHANNEL_URL: 'https://t.me/test_channel',
    WEBAPP_PUBLIC_URL: 'http://127.0.0.1:8788',
    COMMISSION_SETTLE_DELAY_HOURS: '0',
  };
}

export async function wheelPreview(env:Env,pool='WELCOME') {
  return (await env.DB.prepare('SELECT preview FROM club_preview WHERE pool=?')
    .bind(pool).first<{preview:string}>())!.preview;
}
