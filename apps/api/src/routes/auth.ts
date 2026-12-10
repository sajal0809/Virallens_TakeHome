import { Router } from 'express';
import { z } from 'zod';
import {
  clearSession,
  hashPassword,
  issueSession,
  requireUser,
  verifyPassword,
  userOf,
} from '../auth.js';
import { query } from '../db.js';

export const authRouter = Router();

const credentials = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
});

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

authRouter.post('/signup', async (req, res) => {
  const parsed = credentials.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' });
    return;
  }
  const { email, password } = parsed.data;
  const passwordHash = await hashPassword(password);
  const result = await query<{ id: string; email: string }>(
    `insert into users (email, password_hash) values ($1, $2)
     on conflict (lower(email)) do nothing
     returning id, email`,
    [email, passwordHash],
  );
  const user = result.rows[0];
  if (!user) {
    res.status(409).json({ error: 'An account with this email already exists' });
    return;
  }
  await issueSession(res, user);
  res.status(201).json({ user });
});

authRouter.post('/login', async (req, res) => {
  const parsed = credentials.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid email or password' });
    return;
  }
  const { email, password } = parsed.data;
  const { rows } = await query<{
    id: string;
    email: string;
    password_hash: string;
    locked: boolean;
  }>(
    `select id, email, password_hash, coalesce(locked_until > now(), false) as locked
       from users where lower(email) = $1`,
    [email],
  );
  const user = rows[0];
  if (user?.locked) {
    res.status(429).json({ error: `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes.` });
    return;
  }
  // Same response for unknown email and wrong password, so emails can't be enumerated.
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    if (user) {
      await query(
        `update users
            set locked_until = case when failed_logins + 1 >= $2
                                    then now() + make_interval(mins => $3) end,
                failed_logins = case when failed_logins + 1 >= $2 then 0
                                     else failed_logins + 1 end
          where id = $1`,
        [user.id, MAX_FAILED_LOGINS, LOCK_MINUTES],
      );
    }
    res.status(401).json({ error: 'Invalid email or password' });
    return;
  }
  await query('update users set failed_logins = 0, locked_until = null where id = $1', [user.id]);
  await issueSession(res, user);
  res.json({ user: { id: user.id, email: user.email } });
});

authRouter.post('/logout', (_req, res) => {
  clearSession(res);
  res.json({ ok: true });
});

authRouter.get('/me', requireUser, (req, res) => {
  res.json({ user: userOf(req) });
});
