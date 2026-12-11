import { hkdfSync } from 'node:crypto';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

// Read lazily so tests can import pure modules without a full environment.
export const config = {
  get databaseUrl() {
    return required('DATABASE_URL');
  },
  /**
   * Session signing key. Uses JWT_SECRET when set; otherwise derives a key from
   * DATABASE_URL (itself a server-only secret) with HKDF, so a fresh deployment
   * needs one less manual secret. Changing either value signs everyone out.
   */
  get jwtSecret(): Uint8Array {
    const explicit = process.env.JWT_SECRET;
    if (explicit) {
      if (explicit.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
      return new TextEncoder().encode(explicit);
    }
    return new Uint8Array(hkdfSync('sha256', required('DATABASE_URL'), 'docchat', 'session-jwt-v1', 32));
  },
  get openaiApiKey() {
    return required('OPENAI_API_KEY');
  },
  chatModel: process.env.OPENAI_CHAT_MODEL || 'gpt-5.4-mini',
  embeddingModel: process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small',
  embeddingDimensions: 1536,
  /** When unset, uploads go to local disk (development only). */
  blobToken: process.env.BLOB_READ_WRITE_TOKEN || '',
  isProduction: process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL),
  maxUploadBytes: 50 * 1024 * 1024,
};

export const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
] as const;
export type AllowedMimeType = (typeof ALLOWED_MIME_TYPES)[number];
