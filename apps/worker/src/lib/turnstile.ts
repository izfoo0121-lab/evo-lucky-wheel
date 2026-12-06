import type { Env } from '../types.ts';

export interface TurnstileResult {
  success: boolean;
  errorCodes?: string[];
}

export async function verifyTurnstileToken(
  token: string | undefined,
  remoteIp: string | null,
  env: Env
): Promise<TurnstileResult> {
  if (env.TURNSTILE_MODE === 'mock' && env.APP_ENV !== 'production') {
    if (!token || token === 'mock-fail') {
      return { success: false, errorCodes: ['mock-turnstile-rejected'] };
    }
    return { success: true };
  }

  if (!token) {
    return { success: false, errorCodes: ['missing-input-response'] };
  }
  if (!env.TURNSTILE_SECRET_KEY) {
    return { success: false, errorCodes: ['missing-turnstile-secret'] };
  }

  const body = new URLSearchParams({
    secret: env.TURNSTILE_SECRET_KEY,
    response: token,
  });
  if (remoteIp) {
    body.set('remoteip', remoteIp);
  }

  const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!resp.ok) {
    return { success: false, errorCodes: [`http-${resp.status}`] };
  }
  const data = (await resp.json()) as { success?: boolean; 'error-codes'?: string[] };
  return {
    success: Boolean(data.success),
    errorCodes: data['error-codes'],
  };
}
