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
  get jwtSecret() {
    const secret = required('JWT_SECRET');
    if (secret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
    return new TextEncoder().encode(secret);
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
