import { config, validateStartupConfiguration } from './config.js';
import { createDatabase } from './db/database.js';
import { createApp } from './app.js';

const startupCheck = validateStartupConfiguration(config);
if (!startupCheck.ok) {
  for (const msg of startupCheck.errors) {
    console.error(`[STARTUP_CONFIG_ERROR] ${msg}`);
  }
  process.exit(1);
}
for (const warn of startupCheck.warnings) {
  console.warn(`[STARTUP_CONFIG_WARN] ${warn}`);
}

const db = createDatabase();
const app = createApp({ db });

await app.ready;

const server = app.listen(config.port, () => {
  console.log(`AWS Digital Treasure Hunt API listening on port ${config.port} (${config.nodeEnv})`);
  console.log(
    db.dialect === 'postgres'
      ? 'Persistent database: Supabase PostgreSQL (DATABASE_URL)'
      : `Local SQLite database: ${config.dbPath}`
  );
  console.log(`[STARTUP] Email OTP Provider: ${startupCheck.emailProvider}`);
  console.log(`[STARTUP] Mobile SMS OTP Provider: ${startupCheck.smsProvider}`);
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
