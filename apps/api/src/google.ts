import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTVerifyGetKey } from 'jose';
import { config } from './config.js';

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

let googleJwks: JWTVerifyGetKey | undefined;
const jwks = () => (googleJwks ??= createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs')));

const b64url = (buf: Buffer) => buf.toString('base64url');

export const redirectUri = () => `${config.appUrl}/api/auth/google/callback`;

export interface OAuthState {
  state: string;
  nonce: string;
  verifier: string;
}

/** Fresh state (CSRF), nonce (replay) and PKCE verifier (code interception). */
export function newOAuthState(): OAuthState {
  return { state: b64url(randomBytes(24)), nonce: b64url(randomBytes(24)), verifier: b64url(randomBytes(48)) };
}

export function authorizeUrl(s: OAuthState): string {
  const challenge = b64url(createHash('sha256').update(s.verifier).digest());
  const params = new URLSearchParams({
    client_id: config.googleClientId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: 'openid email profile',
    state: s.state,
    nonce: s.nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  return `${AUTHORIZE_URL}?${params}`;
}

/** The pending OAuth values travel in a short-lived signed cookie, not server memory (serverless). */
export async function sealState(s: OAuthState): Promise<string> {
  return new SignJWT({ ...s })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience('docchat-oauth-state')
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(config.jwtSecret);
}

export async function unsealState(token: string): Promise<OAuthState> {
  const { payload } = await jwtVerify(token, config.jwtSecret, {
    audience: 'docchat-oauth-state',
    algorithms: ['HS256'],
  });
  const { state, nonce, verifier } = payload as Record<string, unknown>;
  if (typeof state !== 'string' || typeof nonce !== 'string' || typeof verifier !== 'string') {
    throw new Error('bad state cookie');
  }
  return { state, nonce, verifier };
}

export async function exchangeCode(code: string, verifier: string): Promise<string> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: config.googleClientId,
      client_secret: config.googleClientSecret,
      redirect_uri: redirectUri(),
      grant_type: 'authorization_code',
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => null)) as { id_token?: string; error?: string } | null;
  if (!res.ok || !body?.id_token) throw new Error(`Google token exchange failed: ${body?.error ?? res.status}`);
  return body.id_token;
}

export interface GoogleIdentity {
  sub: string;
  email: string;
  name: string | null;
}

/**
 * Verify Google's ID token ourselves: signature (Google's keys), issuer, audience
 * (our client ID), expiry, our nonce, and that Google has verified the email.
 */
export async function verifyIdToken(
  idToken: string,
  opts: { clientId: string; nonce: string; keys?: JWTVerifyGetKey },
): Promise<GoogleIdentity> {
  const { payload } = await jwtVerify(idToken, opts.keys ?? jwks(), {
    issuer: GOOGLE_ISSUERS,
    audience: opts.clientId,
  });
  if (payload.nonce !== opts.nonce) throw new Error('nonce mismatch');
  if (payload.email_verified !== true || typeof payload.email !== 'string') {
    throw new Error('Google account email is not verified');
  }
  if (!payload.sub) throw new Error('missing subject');
  return {
    sub: payload.sub,
    email: payload.email.toLowerCase(),
    name: typeof payload.name === 'string' ? payload.name.slice(0, 200) : null,
  };
}
