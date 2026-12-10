import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { NextFunction, Request, Response } from 'express';
import { SignJWT, jwtVerify } from 'jose';
import { config } from './config.js';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, keylen: number) => Promise<Buffer>;

export const SESSION_COOKIE = 'docchat_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

/** scrypt with a random 16-byte salt. Format: scrypt$<salt b64>$<hash b64> */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltB64, hashB64] = stored.split('$');
  if (scheme !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function issueSession(res: Response, user: { id: string; email: string }) {
  const token = await new SignJWT({ email: user.email })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
    .sign(config.jwtSecret);
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.isProduction,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS * 1000,
  });
}

export function clearSession(res: Response) {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

export interface AuthedRequest extends Request {
  user: { id: string; email: string };
}

/** Rejects the request unless it carries a valid session cookie. */
export async function requireUser(req: Request, res: Response, next: NextFunction) {
  const token: unknown = req.cookies?.[SESSION_COOKIE];
  if (typeof token !== 'string') {
    res.status(401).json({ error: 'Not signed in' });
    return;
  }
  try {
    const { payload } = await jwtVerify(token, config.jwtSecret, { algorithms: ['HS256'] });
    if (!payload.sub || typeof payload.email !== 'string') throw new Error('bad payload');
    (req as AuthedRequest).user = { id: payload.sub, email: payload.email };
    next();
  } catch {
    clearSession(res);
    res.status(401).json({ error: 'Session expired, please sign in again' });
  }
}

/**
 * CSRF defence for cookie auth, on top of SameSite=Lax: a cross-site page can only
 * send "simple" requests (forms: GET/POST with form/text bodies) without a CORS
 * preflight, which we never approve. Requiring JSON on POST/PUT/PATCH blocks those.
 * DELETE needs no body and cannot be sent cross-site without a preflight, so it is allowed.
 */
export function requireJsonForMutations(req: Request, res: Response, next: NextFunction) {
  const mutating = ['POST', 'PUT', 'PATCH'].includes(req.method);
  if (mutating && !req.is('application/json') && !req.path.startsWith('/api/uploads/local')) {
    res.status(415).json({ error: 'Expected application/json' });
    return;
  }
  next();
}

/** The signed-in user for a request that passed requireUser. */
export function userOf(req: Request): AuthedRequest['user'] {
  const user = (req as unknown as Partial<AuthedRequest>).user;
  if (!user) throw new Error('userOf() called on a route without requireUser');
  return user;
}
