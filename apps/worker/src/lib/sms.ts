import type { Env } from '../types.ts';
import { hmacSha256Hex } from './crypto.ts';

export interface SmsSendResult {
  provider: string;
  delivered: boolean;
  delegatedVerification: boolean;
  debugCode?: string;
}

export interface SmsProvider {
  readonly name: string;
  readonly delegatesVerification: boolean;
  sendOtp(phoneE164: string, code: string | null, challengeId: string): Promise<SmsSendResult>;
  verifyOtp?(phoneE164: string, code: string): Promise<boolean>;
}

class MockSmsProvider implements SmsProvider {
  readonly name = 'mock';
  readonly delegatesVerification = false;
  private readonly allowDebugExpose: boolean;
  constructor(allowDebugExpose: boolean) {
    this.allowDebugExpose = allowDebugExpose;
  }

  async sendOtp(phoneE164: string, code: string | null, challengeId: string): Promise<SmsSendResult> {
    console.log(`[MOCK SMS] to=${phoneE164} challenge=${challengeId} code=${code}`);
    return {
      provider: this.name,
      delivered: true,
      delegatedVerification: false,
      debugCode: this.allowDebugExpose && code ? code : undefined,
    };
  }
}

class TwilioVerifySmsProvider implements SmsProvider {
  readonly name = 'twilio_verify';
  readonly delegatesVerification = true;
  private readonly accountSid: string;
  private readonly authToken: string;
  private readonly serviceSid: string;

  constructor(accountSid: string, authToken: string, serviceSid: string) {
    this.accountSid = accountSid;
    this.authToken = authToken;
    this.serviceSid = serviceSid;
  }

  private authHeader(): string {
    return 'Basic ' + btoa(`${this.accountSid}:${this.authToken}`);
  }

  async sendOtp(phoneE164: string): Promise<SmsSendResult> {
    const url = `https://verify.twilio.com/v2/Services/${this.serviceSid}/Verifications`;
    const body = new URLSearchParams({ To: phoneE164, Channel: 'sms' });
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: this.authHeader(),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`Twilio Verify send failed (${res.status}): ${await res.text()}`);
    }
    return { provider: this.name, delivered: true, delegatedVerification: true };
  }

  async verifyOtp(phoneE164: string, code: string): Promise<boolean> {
    const url = `https://verify.twilio.com/v2/Services/${this.serviceSid}/VerificationCheck`;
    const body = new URLSearchParams({ To: phoneE164, Code: code });
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: this.authHeader(),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { status?: string };
    return data.status === 'approved';
  }
}

class GenericWebhookSmsProvider implements SmsProvider {
  readonly name = 'webhook';
  readonly delegatesVerification = false;
  private readonly webhookUrl: string;
  private readonly webhookSecret?: string;

  constructor(webhookUrl: string, webhookSecret?: string) {
    this.webhookUrl = webhookUrl;
    this.webhookSecret = webhookSecret;
  }

  async sendOtp(phoneE164: string, code: string | null, challengeId: string): Promise<SmsSendResult> {
    const payload = JSON.stringify({
      phone: phoneE164,
      code,
      challengeId,
      channel: 'sms',
    });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (this.webhookSecret) {
      headers['x-sms-signature'] = await hmacSha256Hex(this.webhookSecret, payload);
    }
    const res = await fetch(this.webhookUrl, {
      method: 'POST',
      headers,
      body: payload,
    });
    if (!res.ok) {
      throw new Error(`SMS webhook failed (${res.status}): ${await res.text()}`);
    }
    return { provider: this.name, delivered: true, delegatedVerification: false };
  }
}

/**
 * Reserved WhatsApp Business Cloud API OTP provider (Meta Graph API authentication template).
 * Ready to activate once WHATSAPP_CLOUD_TOKEN and WHATSAPP_PHONE_NUMBER_ID are provisioned.
 */
class WhatsAppBusinessReservedProvider implements SmsProvider {
  readonly name = 'whatsapp_reserved';
  readonly delegatesVerification = false;
  private readonly accessToken: string;
  private readonly phoneNumberId: string;
  private readonly templateName: string;

  constructor(accessToken: string, phoneNumberId: string, templateName: string) {
    this.accessToken = accessToken;
    this.phoneNumberId = phoneNumberId;
    this.templateName = templateName;
  }

  async sendOtp(phoneE164: string, code: string | null): Promise<SmsSendResult> {
    const toDigits = phoneE164.replace(/^\+/, '');
    const url = `https://graph.facebook.com/v21.0/${this.phoneNumberId}/messages`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: toDigits,
        type: 'template',
        template: {
          name: this.templateName || 'otp_auth_code',
          language: { code: 'en_US' },
          components: [
            {
              type: 'body',
              parameters: [{ type: 'text', text: code ?? '' }],
            },
          ],
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`WhatsApp Business Cloud API failed (${res.status}): ${await res.text()}`);
    }
    return { provider: this.name, delivered: true, delegatedVerification: false };
  }
}

export function createSmsProvider(env: Env): SmsProvider {
  const mode = (env.SMS_PROVIDER || 'mock').toLowerCase();
  if (mode === 'twilio_verify') {
    if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_VERIFY_SERVICE_SID) {
      throw new Error('Twilio Verify credentials are not configured');
    }
    return new TwilioVerifySmsProvider(
      env.TWILIO_ACCOUNT_SID,
      env.TWILIO_AUTH_TOKEN,
      env.TWILIO_VERIFY_SERVICE_SID
    );
  }
  if (mode === 'webhook') {
    if (!env.SMS_WEBHOOK_URL) {
      throw new Error('SMS_WEBHOOK_URL is not configured');
    }
    return new GenericWebhookSmsProvider(env.SMS_WEBHOOK_URL, env.SMS_WEBHOOK_SECRET);
  }
  if (mode === 'whatsapp_reserved') {
    if (!env.WHATSAPP_CLOUD_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID) {
      throw new Error('WhatsApp Business Cloud API credentials are not configured');
    }
    return new WhatsAppBusinessReservedProvider(
      env.WHATSAPP_CLOUD_TOKEN,
      env.WHATSAPP_PHONE_NUMBER_ID,
      env.WHATSAPP_OTP_TEMPLATE_NAME || 'otp_auth_code'
    );
  }
  const allowDebug = env.ALLOW_MOCK_OTP === 'true' && env.APP_ENV !== 'production';
  return new MockSmsProvider(allowDebug);
}
