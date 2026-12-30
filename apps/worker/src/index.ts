import { weeklyTick } from './services/weekly-dispatch.ts';
import { dispatchTelegramAlerts } from './services/telegram-alerts.ts';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { AppError } from './db/helpers.ts';
import type { AppContextEnv } from './middleware/auth.ts';
import { salesmanRoutes } from './routes/salesman.ts';
import { adminRoutes } from './routes/admin.ts';
import { agentRoutes } from './routes/agent.ts';
import { authRoutes } from './routes/auth.ts';
import { dailyWheelRoutes } from './routes/daily-wheel.ts';
import { invoiceCheckerRoutes } from './routes/invoice-checker.ts';
import { taskRoutes } from './routes/tasks.ts';
import { telegramWebhookRoutes } from './routes/telegram-webhook.ts';
import { walletRoutes } from './routes/wallet.ts';
import { wheelRoutes } from './routes/wheel.ts';
import { settleMatureCommissions } from './services/wallet.service.ts';
import { reclaimExpiredGuestHolds } from './services/wheel.service.ts';
import type { Env } from './types.ts';

export const app = new Hono<AppContextEnv>();

app.use('/api/invoice-checker/*', async (c,next) => {
  await next();
  c.header('Cache-Control','private, no-store');
});

app.use(
  '/api/*',
  cors({
    origin: (origin, c) => c.env.CORS_ORIGIN || origin || '*',
    allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Admin-Key'],
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  })
);

// The D1 transaction queues the message. Never wait for Telegram in the customer response.
const alertPaths = new Set(['/api/salesman/grants','/api/wheel/spin','/api/wheel/recover-guest','/api/auth/otp/verify']);
app.use('/api/*', async (c,next) => {
  await next();
  if (c.req.method !== 'POST' || !alertPaths.has(c.req.path) || !c.res.ok || c.env.TG_API_MODE !== 'real') return;
  let ctx;
  try { ctx = c.executionCtx; } catch { return; } // Direct app.request() may omit a runtime context.
  ctx.waitUntil(dispatchTelegramAlerts(c.env).catch(() => {
    console.error('Telegram alert dispatch failed');
  }));
});

app.onError((err, c) => {
  if (err instanceof AppError) {
    return c.json(
      {
        error: {
          code: err.code,
          message: err.message,
        },
      },
      err.status as 400
    );
  }
  console.error('Unhandled Worker error:', err);
  return c.json(
    {
      error: {
        code: 'INTERNAL_ERROR',
        message: c.env.APP_ENV === 'local' ? String(err) : 'Internal server error',
      },
    },
    500
  );
});

app.get('/', (c) => {
  return c.json({
    service: 'tg-growth-worker',
    health: '/api/health',
    webAppUrl: c.env.WEBAPP_PUBLIC_URL || 'http://127.0.0.1:8788',
    agentConsoleUrl: `${c.env.WEBAPP_PUBLIC_URL || 'http://127.0.0.1:8788'}/agent`,
  });
});

app.get('/api/health', async (c) => {
  const row = await c.env.DB.prepare('SELECT 1 as ok').first<{ ok: number }>();
  return c.json({
    ok: row?.ok === 1,
    env: c.env.APP_ENV || 'local',
    timestamp: Math.floor(Date.now() / 1000),
  });
});

app.route('/api/auth', authRoutes);
app.route('/api/daily-wheel', dailyWheelRoutes);
app.route('/api/wheel', wheelRoutes);
app.route('/api/tasks', taskRoutes);
app.route('/api/wallet', walletRoutes);
app.route('/api/agent', agentRoutes);
app.route('/api/admin', adminRoutes);
app.route('/api/invoice-checker', invoiceCheckerRoutes);
app.route('/api/salesman', salesmanRoutes);
app.route('/webhook/telegram', telegramWebhookRoutes);

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    if (event.cron === '0 * * * *' || event.cron === '*/5 * * * *') {
      ctx.waitUntil(weeklyTick(env,event.cron === '0 * * * *'));
    }
    // A dedicated reminder schedule must never run settlement or other business jobs.
    if (event.cron === '*/5 * * * *') {
      ctx.waitUntil(dispatchTelegramAlerts(env,true));
      return;
    }
    if (env.APP_ENV === 'staging') return;
    ctx.waitUntil(
      Promise.all([
        reclaimExpiredGuestHolds(env.DB),
        settleMatureCommissions(env.DB),
      ])
    );
  },
};
