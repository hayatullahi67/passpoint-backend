import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { bufferToEmbedding, embeddingToBuffer, EMBEDDING_DIM, InvalidEmbeddingError } from '../../lib/embedding.js';

/**
 * Encryption of face templates at rest.
 *
 * Wire format of the stored blob: 12-byte random IV | 16-byte GCM auth tag |
 * ciphertext of the float32 little-endian embedding. The key comes from
 * BIOMETRIC_ENCRYPTION_KEY and is never stored with the data. Decryption with
 * a different key, or of a tampered blob, fails the authentication tag.
 */
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Stored next to each template so a key can be rotated later. */
export const BIOMETRIC_KEY_VERSION = 1;

/** The configured key, or null when the environment has none. */
export function biometricKey(): Buffer | null {
  const raw = env.BIOMETRIC_ENCRYPTION_KEY;
  if (!raw) return null;
  return Buffer.from(raw, 'base64');
}

/**
 * True only when the global switch is on AND a key exists. This is the single
 * gate for enrolment and matching; a missing key fails closed, never open.
 * The optional argument exists so the rule can be unit-tested directly.
 */
export function biometricsReady(
  config: { enabled: boolean; hasKey: boolean } = { enabled: env.BIOMETRIC_ENABLED, hasKey: biometricKey() !== null },
): boolean {
  return config.enabled && config.hasKey;
}

/** The key, or a 503 that fails the request closed. */
export function requireBiometricKey(): Buffer {
  const key = biometricKey();
  if (!key) {
    throw new AppError(503, 'BIOMETRICS_NOT_CONFIGURED', 'Face recognition is not configured on this server.');
  }
  return key;
}

/** Encrypts one normalised embedding. The key defaults to the configured one. */
export function encryptEmbedding(vector: Float32Array, key: Buffer = requireBiometricKey()): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(embeddingToBuffer(vector)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

/** Decrypts one stored template. Throws when the key is wrong or the data was changed. */
export function decryptEmbedding(payload: Buffer, dim: number = EMBEDDING_DIM, key: Buffer = requireBiometricKey()): Float32Array {
  if (payload.length !== IV_BYTES + TAG_BYTES + dim * 4) {
    throw new InvalidEmbeddingError('Stored face template has an unexpected size.');
  }
  const iv = payload.subarray(0, IV_BYTES);
  const tag = payload.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = payload.subarray(IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return bufferToEmbedding(plain, dim);
}
