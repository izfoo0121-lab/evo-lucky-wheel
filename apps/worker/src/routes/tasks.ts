import { Hono } from 'hono';
import { requireUserAuth, type AppContextEnv } from '../middleware/auth.ts';
import {
  getTasksOverview,
  performDailyCheckin,
  recordShareClick,
  verifyTelegramChannelTask,
} from '../services/task.service.ts';

export const taskRoutes = new Hono<AppContextEnv>();

taskRoutes.get('/overview', requireUserAuth, async (c) => {
  const userId = c.get('userId');
  const overview = await getTasksOverview(c.env, userId);
  return c.json(overview);
});

taskRoutes.post('/checkin', requireUserAuth, async (c) => {
  const userId = c.get('userId');
  const result = await performDailyCheckin(c.env, userId);
  return c.json(result);
});

taskRoutes.post('/share-click', async (c) => {
  const body = await c.req.json<{
    refCode: string;
    visitorFingerprint?: string;
    source?: string;
  }>();
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || null;
  const result = await recordShareClick(c.env, {
    refCode: body.refCode || '',
    visitorFingerprint: body.visitorFingerprint,
    ip,
    source: body.source,
  });
  return c.json(result);
});

taskRoutes.post('/tg-channel/verify', requireUserAuth, async (c) => {
  const userId = c.get('userId');
  const result = await verifyTelegramChannelTask(c.env, userId);
  return c.json(result);
});
