import type { NextFunction, Request, Response } from 'express';
import { SignJWT, jwtVerify } from 'jose';
import { config } from './config.js';

export const SESSION_COOKIE = 'docchat_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
/** Bumped when sessions must be invalidated (v2: Google-only sign-in; old password sessions end). */
const SESSION_AUDIENCE = 'docchat-session-v2';

export async function issueSession(res: Response, user: { id: string; email: string }) {
  const token = await new SignJWT({ email: user.email })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setAudience(SESSION_AUDIENCE)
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
    const { payload } = await jwtVerify(token, config.jwtSecret, {
      algorithms: ['HS256'],
      audience: SESSION_AUDIENCE,
    });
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
