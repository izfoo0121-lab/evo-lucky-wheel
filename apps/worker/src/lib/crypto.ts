import type { JwtClaims } from '../types.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function todayDateStr(): string {
  return new Date().toISOString().slice(0, 10);
}

export function randomId(prefix = ''): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return prefix ? `${prefix}_${hex}` : hex;
}

export function randomCode(
  length = 8,
  alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return out;
}

export function randomNumericOtp(length = 6): string {
  return randomCode(length, '0123456789');
}

export function normalizeE164(phone: string): string | null {
  const cleaned = phone.trim().replace(/[\s\-()]/g, '');
  if (!/^\+[1-9]\d{6,14}$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export function bytesToHex(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Raw(input: string | Uint8Array): Promise<Uint8Array> {
  const data = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(digest);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  return bytesToHex(await sha256Raw(input));
}

export async function hmacSha256Raw(
  keyInput: string | Uint8Array,
  message: string | Uint8Array
): Promise<Uint8Array> {
  const keyBytes = typeof keyInput === 'string' ? encoder.encode(keyInput) : keyInput;
  const msgBytes = typeof message === 'string' ? encoder.encode(message) : message;
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, msgBytes);
  return new Uint8Array(sig);
}

export async function hmacSha256Hex(
  keyInput: string | Uint8Array,
  message: string | Uint8Array
): Promise<string> {
  return bytesToHex(await hmacSha256Raw(keyInput, message));
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function signJwt(
  payload: Omit<JwtClaims, 'iat' | 'exp'>,
  secret: string,
  ttlSeconds = 60 * 60 * 24 * 7
): Promise<string> {
  const now = nowSeconds();
  const fullPayload: JwtClaims = {
    ...payload,
    iat: now,
    exp: now + ttlSeconds,
  };
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadB64 = base64UrlEncode(JSON.stringify(fullPayload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = await hmacSha256Raw(secret, signingInput);
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export async function verifyJwt(token: string, secret: string): Promise<JwtClaims | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = base64UrlEncode(await hmacSha256Raw(secret, signingInput));
  if (!timingSafeEqualStr(sigB64, expectedSig)) return null;

  try {
    const claims = JSON.parse(decoder.decode(base64UrlDecode(payloadB64))) as JwtClaims;
    if (!claims.sub || !claims.role || typeof claims.exp !== 'number') return null;
    if (claims.exp <= nowSeconds()) return null;
    return claims;
  } catch {
    return null;
  }
}

export function secureRandomInt(maxExclusive: number): number {
  if (maxExclusive <= 0) throw new Error('maxExclusive must be positive');
  const range = 0x100000000;
  const limit = range - (range % maxExclusive);
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    const val = buf[0]!;
    if (val < limit) return val % maxExclusive;
  }
}
