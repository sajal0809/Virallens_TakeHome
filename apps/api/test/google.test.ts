import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';

process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123';
process.env.GOOGLE_CLIENT_ID = 'client-123.apps.googleusercontent.com';
const { verifyIdToken, newOAuthState, sealState, unsealState, authorizeUrl } = await import('../src/google.js');

let keys: ReturnType<typeof createLocalJWKSet>;
let sign: (claims: Record<string, unknown>, opts?: { exp?: string }) => Promise<string>;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  keys = createLocalJWKSet({ keys: [jwk] });
  sign = (claims, opts = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer('https://accounts.google.com')
      .setAudience((claims.aud as string) ?? 'client-123.apps.googleusercontent.com')
      .setSubject('google-sub-1')
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? '5m')
      .sign(privateKey);
});

const good = { email: 'Ann@Example.com', email_verified: true, nonce: 'n1', name: 'Ann' };
const opts = () => ({ clientId: 'client-123.apps.googleusercontent.com', nonce: 'n1', keys });

describe('verifyIdToken', () => {
  it('accepts a valid token and lowercases the email', async () => {
    expect(await verifyIdToken(await sign(good), opts())).toEqual({
      sub: 'google-sub-1',
      email: 'ann@example.com',
      name: 'Ann',
    });
  });

  it('rejects an unverified Google email', async () => {
    await expect(verifyIdToken(await sign({ ...good, email_verified: false }), opts())).rejects.toThrow(/not verified/);
  });

  it('rejects a token issued for another app', async () => {
    await expect(verifyIdToken(await sign({ ...good, aud: 'someone-else' }), opts())).rejects.toThrow();
  });

  it('rejects a replayed token with a different nonce', async () => {
    await expect(verifyIdToken(await sign({ ...good, nonce: 'other' }), opts())).rejects.toThrow(/nonce/);
  });

  it('rejects an expired token', async () => {
    await expect(verifyIdToken(await sign(good, { exp: '-1m' }), opts())).rejects.toThrow();
  });

  it('rejects a token not signed by Google', async () => {
    const { privateKey } = await generateKeyPair('RS256');
    const forged = await new SignJWT(good)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer('https://accounts.google.com')
      .setAudience('client-123.apps.googleusercontent.com')
      .setSubject('attacker')
      .setExpirationTime('5m')
      .sign(privateKey);
    await expect(verifyIdToken(forged, opts())).rejects.toThrow();
  });
});

describe('OAuth state', () => {
  it('round-trips through the signed cookie and rejects tampering', async () => {
    const s = newOAuthState();
    expect(await unsealState(await sealState(s))).toEqual(s);
    const sealed = await sealState(s);
    await expect(unsealState(sealed.slice(0, -2) + 'xx')).rejects.toThrow();
  });

  it('builds a PKCE + nonce authorization URL for the app redirect', () => {
    const s = newOAuthState();
    const url = new URL(authorizeUrl(s));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('nonce')).toBe(s.nonce);
    expect(url.searchParams.get('state')).toBe(s.state);
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/auth/google/callback');
    expect(url.searchParams.get('scope')).toBe('openid email profile');
  });
});
