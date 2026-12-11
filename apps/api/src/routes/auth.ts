import { Router, type Response } from 'express';
import { z } from 'zod';
import { clearSession, issueSession, requireUser, userOf } from '../auth.js';
import { config } from '../config.js';
import { query } from '../db.js';
import { authorizeUrl, exchangeCode, newOAuthState, sealState, unsealState, verifyIdToken } from '../google.js';

/**
 * Sign-in is Google-only, so every account's email is verified by Google.
 * Email+password sign-up was removed: it let anyone register with an address they don't own.
 */
export const authRouter = Router();

const STATE_COOKIE = 'docchat_oauth';
const stateCookieOptions = {
  httpOnly: true,
  secure: config.isProduction,
  sameSite: 'lax' as const, // must survive the top-level redirect back from Google
  path: '/api/auth',
  maxAge: 10 * 60 * 1000,
};

function backToLogin(res: Response, error: string) {
  res.redirect(303, `${config.appUrl}/login?error=${encodeURIComponent(error)}`);
}

authRouter.get('/google', async (_req, res) => {
  const pending = newOAuthState();
  res.cookie(STATE_COOKIE, await sealState(pending), stateCookieOptions);
  res.redirect(303, authorizeUrl(pending));
});

authRouter.get('/google/callback', async (req, res) => {
  const { code, state, error } = req.query;
  const sealed: unknown = req.cookies?.[STATE_COOKIE];
  res.clearCookie(STATE_COOKIE, { path: '/api/auth' });

  if (typeof error === 'string') return backToLogin(res, 'Google sign-in was cancelled.');
  if (typeof code !== 'string' || typeof state !== 'string' || typeof sealed !== 'string') {
    return backToLogin(res, 'Sign-in expired. Please try again.');
  }
  try {
    const pending = await unsealState(sealed);
    if (pending.state !== state) throw new Error('state mismatch');
    const idToken = await exchangeCode(code, pending.verifier);
    const identity = await verifyIdToken(idToken, { clientId: config.googleClientId, nonce: pending.nonce });

    const { rows } = await query<{ id: string; email: string }>(
      `insert into users (email, google_sub, name) values ($1, $2, $3)
       on conflict (google_sub) do update set email = excluded.email, name = excluded.name
       returning id, email`,
      [identity.email, identity.sub, identity.name],
    );
    await issueSession(res, rows[0]!);
    res.redirect(303, `${config.appUrl}/`);
  } catch (err) {
    console.error('google sign-in failed', { error: err instanceof Error ? err.message : String(err) });
    backToLogin(res, 'Google sign-in failed. Please try again.');
  }
});

// Local end-to-end tests only (no Google available there). Refused in production.
if (config.devLogin) {
  if (config.isProduction) throw new Error('DEV_LOGIN must never be enabled in production');
  authRouter.post('/dev-login', async (req, res) => {
    const email = z.string().email().safeParse(req.body?.email);
    if (!email.success) {
      res.status(400).json({ error: 'email required' });
      return;
    }
    const { rows } = await query<{ id: string; email: string }>(
      `insert into users (email, google_sub, name) values ($1, $2, null)
       on conflict (google_sub) do update set email = excluded.email
       returning id, email`,
      [email.data.toLowerCase(), `dev:${email.data.toLowerCase()}`],
    );
    await issueSession(res, rows[0]!);
    res.json({ user: rows[0] });
  });
}

authRouter.post('/logout', (_req, res) => {
  clearSession(res);
  res.json({ ok: true });
});

authRouter.get('/me', requireUser, (req, res) => {
  res.json({ user: userOf(req) });
});
