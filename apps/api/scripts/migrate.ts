// Applies pending migrations. Usage: npm run db:migrate
// (The API also applies them automatically on first database use.)
import pg from 'pg';
import { runMigrations } from '../src/migrate.js';

const url = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!url) {
  console.error('Set DATABASE_URL (or DATABASE_URL_UNPOOLED).');
  process.exit(1);
}
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await runMigrations(client, console.log);
  console.log('migrations up to date');
} finally {
  await client.end();
}
