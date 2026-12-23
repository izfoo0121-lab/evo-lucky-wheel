import { createMiddleware } from 'hono/factory';
import { AppError } from '../db/helpers.ts';
import { timingSafeEqualStr, verifyJwt } from '../lib/crypto.ts';
import type { Env } from '../types.ts';

export type AppContextEnv = {
  Bindings: Env;
  Variables: {
    salesmanId: string;
    salesmanVersion: number;
    userId: string;
    agentId: string;
    agentCode: string;
  };
};

function extractBearer(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1]!.trim() : null;
}

export const requireUserAuth = createMiddleware<AppContextEnv>(async (c, next) => {
  const token = extractBearer(c.req.header('authorization'));
  if (!token) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing Bearer token');
  }
  const claims = await verifyJwt(token, c.env.JWT_SECRET);
  if (!claims || claims.role !== 'user') {
    throw new AppError(401, 'INVALID_TOKEN', 'Session expired or invalid');
  }
  const member = await c.env.DB.prepare("SELECT id FROM users WHERE id = ? AND phone_e164 IS NOT NULL AND status = 'ACTIVE'")
    .bind(claims.sub).first();
  if (!member) throw new AppError(401, 'INVALID_TOKEN', 'Active phone membership required');
  c.set('userId', claims.sub);
  await next();
});

export const requireAgentAuth = createMiddleware<AppContextEnv>(async (c, next) => {
  const token = extractBearer(c.req.header('authorization'));
  if (!token) {
    throw new AppError(401, 'AGENT_UNAUTHORIZED', 'Missing Agent Bearer token');
  }
  const claims = await verifyJwt(token, c.env.JWT_SECRET);
  if (!claims || claims.role !== 'agent') {
    throw new AppError(401, 'INVALID_AGENT_TOKEN', 'Agent session expired or invalid');
  }
  c.set('agentId', claims.sub);
  c.set('agentCode', claims.agentCode || '');
  await next();
});

export const requireAdminKey = createMiddleware<AppContextEnv>(async (c, next) => {
  const expected = c.env.ADMIN_API_KEY;
  const provided = c.req.header('x-admin-key');
  if (!expected || !provided || !timingSafeEqualStr(provided, expected)) {
    throw new AppError(403, 'ADMIN_FORBIDDEN', 'Invalid admin key');
  }
  await next();
});
