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

let db;
try {
  db = createDatabase();
} catch (err) {
  console.error(`[STARTUP_DB_CONFIG_ERROR] ${err?.message || 'Invalid database configuration.'}`);
  process.exit(1);
}

const app = createApp({ db });

try {
  await app.ready;
} catch (err) {
  console.error(`[STARTUP_DB_ERROR] ${err?.message || 'Failed to initialize database.'}`);
  try {
    await db.close();
  } catch {
    // Ignore pool cleanup errors after failed startup
  }
  process.exit(1);
}

const server = app.listen(config.port, () => {
  console.log(`AWS Digital Treasure Hunt API listening on port ${config.port} (${config.nodeEnv})`);
  console.log(
    db.dialect === 'postgres' && db.connectionMeta
      ? `Persistent database: Supabase PostgreSQL (${db.connectionMeta.user}@${db.connectionMeta.host}:${db.connectionMeta.port}/${db.connectionMeta.database}, ssl=${db.connectionMeta.sslEnabled})`
      : db.dialect === 'postgres'
        ? 'Persistent database: PostgreSQL (DATABASE_URL)'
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
