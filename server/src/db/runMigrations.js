import { config } from '../config.js';
import { createDatabase } from './database.js';
import { ensureSeeded } from './seed.js';

async function main() {
  if (!config.databaseUrl) {
    console.error('ERROR: DATABASE_URL environment variable is required to run PostgreSQL migrations.');
    process.exit(1);
  }

  const db = createDatabase({ connectionString: config.databaseUrl, ssl: config.pgSsl });
  try {
    await db.ensureInitialized();
    await ensureSeeded(db);
    const applied = await db.all('SELECT id, applied_at FROM schema_migrations ORDER BY id ASC');
    const qCount = (await db.get('SELECT COUNT(*) AS cnt FROM quiz_questions')).cnt;
    const aCount = (await db.get('SELECT COUNT(*) AS cnt FROM administrators')).cnt;
    console.log(`PostgreSQL migrations complete. Applied migrations: ${applied.map((r) => r.id).join(', ')}`);
    console.log(`Seed verification: ${qCount} questions, ${aCount} administrator(s).`);
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
