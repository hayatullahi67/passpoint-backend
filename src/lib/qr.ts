import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { normalizeCode } from './codes.js';

/**
 * What kind of thing a QR code stands for:
 * v = estate visitor code, s = student card, p = school pickup pass,
 * i = event invitation, x = estate exit code.
 */
export type QrKind = 'v' | 's' | 'p' | 'i' | 'x';

const PREFIX = 'PP1';

function signature(body: string): string {
  // 128 bits of HMAC-SHA256: far beyond guessing, short enough for a small QR.
  return createHmac('sha256', env.QR_SIGNING_SECRET).update(body).digest().subarray(0, 16).toString('base64url');
}

/**
 * The text to put inside the QR image. It carries the code and a signature
 * only this server can produce, so a QR made up or edited by someone else
 * is rejected before it is even looked up.
 */
export function signQr(kind: QrKind, organizationId: number, code: string): string {
  const body = `${PREFIX}.${kind}.${organizationId}.${code}`;
  return `${body}.${signature(body)}`;
}

export interface ScanResult {
  /** The short code, ready to look up. Empty when the scan was rejected. */
  code: string;
  /** True when it looked like one of our QR codes but failed the checks. */
  rejected: boolean;
  /** What to record in the gate log for a rejected scan. */
  reason?: 'forged_qr' | 'wrong_organisation' | 'wrong_code_type';
  /** What to show in the log as the thing that was presented. */
  shown: string;
}

/**
 * Reads what a gate received: either the text of a scanned QR, or a short
 * code someone typed. A scanned QR must carry a valid signature, belong to
 * this organisation and be of an accepted kind. A typed code is passed
 * through for the normal lookup.
 */
export function readScan(raw: string, organizationId: number, kinds: QrKind[]): ScanResult {
  const text = raw.trim();
  if (!text.startsWith(`${PREFIX}.`)) {
    const code = normalizeCode(text);
    return { code, rejected: false, shown: code || text.slice(0, 12) };
  }

  const parts = text.split('.');
  const [, kind, organization, code, given] = parts;
  const shown = normalizeCode(code ?? '').slice(0, 12) || 'QR';
  const reject = (reason: NonNullable<ScanResult['reason']>): ScanResult => ({ code: '', rejected: true, reason, shown });

  if (parts.length !== 5 || !kind || !organization || !code || !given) return reject('forged_qr');

  const expected = Buffer.from(signature(`${PREFIX}.${kind}.${organization}.${code}`));
  const provided = Buffer.from(given);
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) return reject('forged_qr');

  // Genuine, but for another estate, school or organiser.
  if (Number(organization) !== organizationId) return reject('wrong_organisation');
  if (!kinds.includes(kind as QrKind)) return reject('wrong_code_type');

  return { code: normalizeCode(code), rejected: false, shown };
}
