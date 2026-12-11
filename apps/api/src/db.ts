import pg from 'pg';
import { config } from './config.js';
import { runMigrations } from './migrate.js';

let pool: pg.Pool | undefined;

export function getPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: config.databaseUrl,
      // Serverless: keep the pool small; Neon's pooled endpoint does the real pooling.
      max: 5,
      idleTimeoutMillis: 10_000,
    });
  }
  return pool;
}

export type Db = pg.PoolClient;

let schemaReady: Promise<void> | undefined;

/** Applies pending migrations once per process before the first query. */
function ensureSchema(): Promise<void> {
  schemaReady ??= runMigrations(getPool(), (m) => console.log(m)).catch((err) => {
    schemaReady = undefined; // retry on the next request
    throw err;
  });
  return schemaReady;
}

/**
 * Run `fn` in a transaction with Row Level Security scoped to `userId`.
 * Every query that touches user data must go through here. The RLS policies
 * compare rows against app.user_id, so a query that forgets its WHERE clause
 * still cannot read or write another user's rows.
 */
export async function withUser<T>(userId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query('begin');
    await client.query("select set_config('app.user_id', $1, true)", [userId]);
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** For the users table only (auth), which is not user-scoped by RLS. */
export async function query<R extends pg.QueryResultRow>(text: string, params: unknown[] = []) {
  await ensureSchema();
  return getPool().query<R>(text, params);
}

/** pgvector literal for a JS number array. */
export function toVector(values: number[]): string {
  return `[${values.join(',')}]`;
}
