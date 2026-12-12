/**
 * Validra — Third-party credential protection.
 *
 * - encryptSecret/decryptSecret: AES-256-GCM with INTEGRATION_ENCRYPTION_KEY
 *   (32 bytes, base64 or hex). Stored as `enc:v1:<iv>:<tag>:<ciphertext>`.
 *   Values written before encryption was enabled (plaintext) are still read.
 * - hashToken: one-way SHA-256 for inbound credentials (n8n ingestion
 *   tokens) that the server only needs to compare, never to read back.
 */

import crypto from 'crypto';
import settings from '../../config';

const PREFIX = 'enc:v1:';
export const TOKEN_HASH_PREFIX = 'sha256:';

function key(): Buffer | null {
  const raw = settings.integrationEncryptionKey;
  if (!raw) return null;
  const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (buf.length !== 32) throw new Error('INTEGRATION_ENCRYPTION_KEY must be 32 bytes (64 hex chars or base64).');
  return buf;
}

export function isEncrypted(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

export function encryptSecret(plain: string): string {
  const k = key();
  if (!k) return plain; // reported as misconfigured at startup
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${PREFIX}${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
}

export function decryptSecret(stored: unknown): string {
  if (typeof stored !== 'string') return '';
  if (!stored.startsWith(PREFIX)) return stored; // legacy plaintext
  const k = key();
  if (!k) throw new Error('A stored credential is encrypted but INTEGRATION_ENCRYPTION_KEY is not set.');
  const [ivB64, tagB64, dataB64] = stored.slice(PREFIX.length).split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
}

export function hashToken(token: string): string {
  return `${TOKEN_HASH_PREFIX}${crypto.createHash('sha256').update(token).digest('hex')}`;
}

export function generateToken(prefix = 'vld_n8n_'): string {
  return `${prefix}${crypto.randomBytes(24).toString('base64url')}`;
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
