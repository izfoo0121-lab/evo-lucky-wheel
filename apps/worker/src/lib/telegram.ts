import { AppError } from '../db/helpers.ts';
import type { Env } from '../types.ts';
import {
  hmacSha256Hex,
  hmacSha256Raw,
  nowSeconds,
  sha256Raw,
  timingSafeEqualStr,
} from './crypto.ts';

export interface VerifiedTelegramUser {
  id: string;
  username?: string;
  firstName?: string;
  lastName?: string;
  startParam?: string;
}

export interface TelegramLoginWidgetPayload {
  id: number | string;
  first_name?: string;
  last_name?: string;
  username?: string;
  photo_url?: string;
  auth_date: number | string;
  hash: string;
}

/**
 * Verifies Telegram Mini App WebApp.initData per official spec:
 * secret_key = HMAC-SHA256("WebAppData", bot_token)
 * signature  = HMAC-SHA256(secret_key, sorted_data_check_string)
 */
export async function verifyTelegramMiniAppInitData(
  initData: string,
  botToken: string,
  maxAgeSeconds = 900,
  requestTimeSeconds?: number
): Promise<VerifiedTelegramUser | null> {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  const authDateStr = params.get('auth_date');
  if (!hash || !authDateStr) return null;

  const authDate = Number(authDateStr);
  if (!Number.isFinite(authDate) || authDate > (requestTimeSeconds ?? nowSeconds()) + 60) {
    return null;
  }

  const pairs: string[] = [];
  params.forEach((value, key) => {
    if (key !== 'hash') {
      pairs.push(`${key}=${value}`);
    }
  });
  pairs.sort();
  const dataCheckString = pairs.join('\n');

  const secretKey = await hmacSha256Raw('WebAppData', botToken);
  const computedHash = await hmacSha256Hex(secretKey, dataCheckString);
  if (!timingSafeEqualStr(computedHash.toLowerCase(), hash.toLowerCase())) {
    return null;
  }

  if ((requestTimeSeconds ?? nowSeconds()) - authDate > maxAgeSeconds) {
    throw new AppError(401, 'TG_PROOF_EXPIRED', 'Reopen the Mini App to refresh Telegram authorization');
  }

  const userJson = params.get('user');
  if (!userJson) return null;
  try {
    const user = JSON.parse(userJson) as {
      id?: number | string;
      username?: string;
      first_name?: string;
      last_name?: string;
    };
    if (!user.id) return null;
    return {
      id: String(user.id),
      username: user.username,
      firstName: user.first_name,
      lastName: user.last_name,
      startParam: params.get('start_param') ?? undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Verifies Telegram Login Widget payload per official spec:
 * secret_key = SHA-256(bot_token)
 * signature  = HMAC-SHA256(secret_key, sorted_data_check_string)
 */
export async function verifyTelegramLoginWidget(
  payload: TelegramLoginWidgetPayload,
  botToken: string,
  maxAgeSeconds = 3600
): Promise<VerifiedTelegramUser | null> {
  if (!payload || !payload.id || !payload.auth_date || !payload.hash) return null;
  const authDate = Number(payload.auth_date);
  if (!Number.isFinite(authDate) || authDate > nowSeconds() + 60 || nowSeconds() - authDate > maxAgeSeconds) {
    return null;
  }

  const entries: [string, string][] = [];
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'hash' || v === undefined || v === null || v === '') continue;
    entries.push([k, String(v)]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');

  const secretKey = await sha256Raw(botToken);
  const computedHash = await hmacSha256Hex(secretKey, dataCheckString);
  if (!timingSafeEqualStr(computedHash.toLowerCase(), payload.hash.toLowerCase())) {
    return null;
  }

  return {
    id: String(payload.id),
    username: payload.username,
    firstName: payload.first_name,
    lastName: payload.last_name,
  };
}

export async function checkTelegramChannelMembership(
  telegramUserId: string,
  env: Env
): Promise<{ isMember: boolean; status: string }> {
  if (env.TG_API_MODE === 'mock' && env.APP_ENV !== 'production') {
    if (telegramUserId.startsWith('nonmember_')) {
      return { isMember: false, status: 'left' };
    }
    return { isMember: true, status: 'member' };
  }

  if (!env.TG_BOT_TOKEN || !env.TG_CHANNEL_ID) {
    throw new Error('TG_BOT_TOKEN or TG_CHANNEL_ID not configured');
  }

  const url = new URL(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/getChatMember`);
  url.searchParams.set('chat_id', env.TG_CHANNEL_ID);
  url.searchParams.set('user_id', telegramUserId);

  const res = await fetch(url.toString());
  if (!res.ok) {
    return { isMember: false, status: `api_http_${res.status}` };
  }
  const data = (await res.json()) as {
    ok: boolean;
    result?: { status: string; is_member?: boolean };
  };
  if (!data.ok || !data.result) {
    return { isMember: false, status: 'not_found' };
  }
  const st = data.result.status;
  const isMember =
    st === 'creator' ||
    st === 'administrator' ||
    st === 'member' ||
    (st === 'restricted' && data.result.is_member === true);
  return { isMember, status: st };
}

// Do not propagate Telegram URLs, credentials, chat ids or message text to logs.
export class TelegramRejected extends Error {
  constructor(status:number, delay=0) {
    super('Telegram rejected delivery');
    this.status=status;
    this.retryAfter=delay;
  }
  readonly status:number;
  readonly retryAfter:number;
}

export async function downloadTelegramFile(env: Env, fileId: string) {
  const token = env.TG_BOT_TOKEN;
  if (!token || env.TG_API_MODE !== 'real') throw new AppError(503,'TG_CONFIG_MISSING','Bot not configured');
  const unavailable = () => new AppError(502,'TELEGRAM_FILE_UNAVAILABLE','Telegram file unavailable');
  try {
    const info = await fetch(`https://api.telegram.org/bot${token}/getFile`, {
      method:'POST', redirect:'manual', signal:AbortSignal.timeout(5000),
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({file_id:fileId}),
    });
    if (info.status !== 200) {
      await info.body?.cancel();
      throw unavailable();
    }
    const data = await info.json() as {ok?:boolean;result?:{file_path?:unknown}};
    const path = data?.result?.file_path;
    if (data?.ok !== true || typeof path !== 'string' || path.includes('..') ||
        !path.split('/').every(part=>/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))) throw unavailable();

    // A single fetch deadline also aborts the body. Time only the wait for headers
    // and each upstream read, never total transfer time or downstream backpressure.
    const abort = new AbortController();
    const deadline = () => setTimeout(()=>abort.abort(),15000);
    const timer = deadline();
    const file = await fetch(`https://api.telegram.org/file/bot${token}/${path}`, {
      redirect:'manual', signal:abort.signal,
    }).finally(()=>clearTimeout(timer));
    if (file.status !== 200 || !file.body) {
      await file.body?.cancel();
      throw unavailable();
    }
    const reader = file.body.getReader();
    const readChunk = () => {
      const timer = deadline();
      return reader.read().finally(()=>clearTimeout(timer));
    };
    // Wait for the first chunk so a failure before any bytes arrive still returns HTTP 502.
    const first = await readChunk();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        if (first.done) controller.close();
        else controller.enqueue(first.value);
      },
      async pull(controller) {
        try {
          const { done, value } = await readChunk();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch {
          // Headers may already be committed. Never propagate upstream error text.
          controller.error(unavailable());
        }
      },
      async cancel() {
        await reader.cancel().catch(()=>{});
      },
    });
  } catch {
    throw unavailable();
  }
}

export async function sendTelegramMessage(
  chatId: string | number,
  text: string,
  env: Env,
  replyMarkup?: unknown
): Promise<void> {
  if (env.TG_API_MODE === 'mock' && env.APP_ENV === 'local') return;
  if (!env.TG_BOT_TOKEN || env.TG_API_MODE !== 'real') throw new Error('Bot configuration missing');

  let body: {ok?:boolean;error_code?:number;parameters?:{retry_after?:number}};
  let status:number;
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      // The pinned workerd runtime supports manual redirects. Never forward
      // a Bot request or accept the body of a redirect as a Telegram reply.
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({chat_id:chatId,text,parse_mode:'HTML',reply_markup:replyMarkup}),
    });
    status=response.status;
    if (status>=300 && status<400) {
      await response.body?.cancel();
      throw new Error('Unexpected redirect');
    }
    body=await response.json() as typeof body;
  } catch {
    throw new Error('Telegram delivery not confirmed');
  }
  if (status===200 && body?.ok===true) return;
  if (body?.ok===false) {
    const retry=body.parameters?.retry_after;
    throw new TelegramRejected(body.error_code || status, Number.isSafeInteger(retry) ? retry : 0);
  }
  throw new Error('Telegram delivery not confirmed');
}
