import { config } from './config.js';
import { createDatabase } from './db/database.js';
import { createApp } from './app.js';

const db = createDatabase();
const app = createApp({ db });

await app.ready;

const server = app.listen(config.port, () => {
  console.log(`AWS Digital Treasure Hunt API listening on port ${config.port} (${config.nodeEnv})`);
  console.log(
    db.dialect === 'postgres'
      ? 'Persistent database: PostgreSQL (DATABASE_URL)'
      : `Persistent SQLite database: ${config.dbPath}`
  );
});

function shutdown() {
  app.examEventsHub?.closeAll();
  server.close(async () => {
    await db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
