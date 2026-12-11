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
  /**
   * Which model provider to use. Defaults to Gemini when only GEMINI_API_KEY is set
   * (free tier), otherwise OpenAI. Override with LLM_PROVIDER=openai|gemini.
   */
  get provider(): 'openai' | 'gemini' {
    const explicit = process.env.LLM_PROVIDER;
    if (explicit === 'openai' || explicit === 'gemini') return explicit;
    return process.env.GEMINI_API_KEY && !process.env.OPENAI_API_KEY ? 'gemini' : 'openai';
  },
  get apiKey() {
    return this.provider === 'gemini' ? required('GEMINI_API_KEY') : required('OPENAI_API_KEY');
  },
  get chatModel() {
    if (this.provider === 'gemini') return process.env.GEMINI_CHAT_MODEL || 'gemini-3.5-flash-lite';
    return process.env.OPENAI_CHAT_MODEL || 'gpt-5.4-mini';
  },
  /**
   * Gemini free-tier quotas are per model, so on a 429 we try this second model
   * before waiting. Empty string disables the fallback.
   */
  get chatFallbackModel(): string {
    if (this.provider !== 'gemini') return '';
    return process.env.GEMINI_FALLBACK_CHAT_MODEL ?? 'gemini-3.8-flash';
  },
  /** Optional: Groq (fast, free tier) answers questions first; others are fallbacks. */
  get groqApiKey(): string {
    return process.env.GROQ_API_KEY || '';
  },
  get groqChatModel(): string {
    return process.env.GROQ_CHAT_MODEL || 'openai/gpt-oss-120b';
  },
  /**
   * A second Groq model tried when the first is at its limit. Groq's free quotas are
   * per model, so this doubles Groq's capacity. Set GROQ_FALLBACK_MODEL=none to turn off.
   */
  get groqFallbackModel(): string {
    const v = process.env.GROQ_FALLBACK_MODEL ?? 'openai/gpt-oss-20b';
    return v === 'none' ? '' : v;
  },
  get embeddingModel() {
    if (this.provider === 'gemini') return process.env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-001';
    return process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small';
  },
  embeddingDimensions: 1536,
  /** Google OAuth client (Google Cloud console > Google Auth Platform > Clients). */
  get googleClientId() {
    return required('GOOGLE_CLIENT_ID');
  },
  get googleClientSecret() {
    return required('GOOGLE_CLIENT_SECRET');
  },
  /** Public URL of the web app (the OAuth redirect lands there and is proxied to the API). */
  get appUrl() {
    return (process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
  },
  /** DEV_LOGIN=1 enables a password-less test login for local E2E tests. Refused in production. */
  devLogin: process.env.DEV_LOGIN === '1',
  /** When unset, uploads go to local disk (development only). */
  blobToken: process.env.BLOB_READ_WRITE_TOKEN || '',
  isProduction: process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL),
  maxUploadBytes: 50 * 1024 * 1024,
  /**
   * Sections one file may index (MAX_SECTIONS_PER_FILE; "none" = no demo cap).
   * Every section costs one embedding from a daily pool shared by all users, so on
   * free tiers one huge upload could leave everyone else's questions failing.
   */
  get maxSectionsPerFile(): number {
    const v = process.env.MAX_SECTIONS_PER_FILE ?? '200';
    if (v === 'none') return Infinity;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 200;
  },
};

export const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
] as const;
export type AllowedMimeType = (typeof ALLOWED_MIME_TYPES)[number];
