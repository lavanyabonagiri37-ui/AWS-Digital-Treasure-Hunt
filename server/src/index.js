import { config } from './config.js';
import { createDatabase } from './db/database.js';
import { createApp } from './app.js';

const db = createDatabase(config.dbPath);
const app = createApp({ db });

const server = app.listen(config.port, () => {
  console.log(`AWS Digital Treasure Hunt API listening on http://localhost:${config.port} (${config.nodeEnv})`);
  console.log(`Persistent SQLite database: ${config.dbPath}`);
});

function shutdown() {
  app.examEventsHub?.closeAll();
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
