import pg from 'pg';
import { MIGRATIONS } from './migrations.js';

const LOCK_KEY = 727_001; // arbitrary, app-specific advisory lock id

/**
 * Apply pending migrations. Each one runs in its own transaction behind a
 * transaction-scoped advisory lock, so concurrent cold starts serialise safely,
 * including through PgBouncer in transaction-pooling mode (Neon's pooled URL).
 */
export async function runMigrations(db: pg.Pool | pg.Client, log: (msg: string) => void = () => undefined) {
  for (const migration of MIGRATIONS) {
    const pooled = db instanceof pg.Pool ? await db.connect() : null;
    const client = pooled ?? (db as pg.Client);
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock($1)', [LOCK_KEY]);
      await client.query(
        'create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())',
      );
      const { rowCount } = await client.query('select 1 from schema_migrations where name = $1', [migration.name]);
      if (rowCount) {
        await client.query('commit');
        continue;
      }
      await client.query(migration.sql);
      await client.query('insert into schema_migrations (name) values ($1)', [migration.name]);
      await client.query('commit');
      log(`applied ${migration.name}`);
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      pooled?.release();
    }
  }
}
