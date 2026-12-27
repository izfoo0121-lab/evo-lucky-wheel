import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { AppError } from '../db/helpers.ts';
import { timingSafeEqualStr } from '../lib/crypto.ts';
import type { AppContextEnv } from '../middleware/auth.ts';
import { getInvoiceFile, invalidCheckResult, listInvoiceJobs, recordInvoiceResult } from '../services/invoice-checker.service.ts';

export const invoiceCheckerRoutes = new Hono<AppContextEnv>();

const requireCheckerKey = createMiddleware<AppContextEnv>(async (c,next) => {
  const expected = c.env.INVOICE_CHECKER_KEY;
  if (!expected || expected.length < 32) throw new AppError(503,'CHECKER_NOT_CONFIGURED','Checker not configured');
  const provided = c.req.header('X-Checker-Key');
  if (!provided || !timingSafeEqualStr(provided,expected)) {
    throw new AppError(403,'CHECKER_FORBIDDEN','Invalid checker key');
  }
  await next();
});

async function readResult(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) invalidCheckResult();
  const bytes = new Uint8Array(16 * 1024);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > bytes.length) {
        void reader.cancel().catch(()=>{});
        invalidCheckResult();
      }
      bytes.set(value,size);
      size += value.byteLength;
    }
    return JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:false}).decode(bytes.subarray(0,size)));
  } catch {
    invalidCheckResult();
  } finally {
    reader.releaseLock();
  }
}

invoiceCheckerRoutes.use('*',requireCheckerKey);
invoiceCheckerRoutes.get('/jobs',async c => c.json(await listInvoiceJobs(c.env.DB,c.req.query('limit'))));
invoiceCheckerRoutes.get('/jobs/:id/file',async c => {
  const { id, body } = await getInvoiceFile(c.env,c.req.param('id'));
  const filename = id.replace(/[^A-Za-z0-9_-]/g,'_')+'.pdf';
  return c.body(body,200,{
    'Content-Type':'application/pdf',
    'X-Content-Type-Options':'nosniff',
    'Content-Disposition':`attachment; filename="${filename}"`,
  });
});
invoiceCheckerRoutes.post('/jobs/:id/result',async c =>
  c.json(await recordInvoiceResult(c.env.DB,c.req.param('id'),await readResult(c.req.raw))));
