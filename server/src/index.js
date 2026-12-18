import { config, inspectJwtExpiry, resolveConfiguredSmsProvider, validateStartupConfiguration } from './config.js';
import { createDatabase } from './db/database.js';
import { createApp } from './app.js';
import { verifySmtpConnection } from './utils/email.js';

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

  const brevoPrimary =
    Boolean(config.emailApi?.brevoApiKey) && config.emailApi?.provider !== 'smtp';

  if (brevoPrimary) {
    const sender = config.emailApi?.senderFrom || config.smtp?.from || '';
    const senderDomain = sender.includes('@') ? sender.split('@').pop().replace(/>$/, '').toLowerCase() : 'unconfigured';
    console.log(
      `[STARTUP_EMAIL_DIAGNOSTIC] mode=brevo_https_api senderConfigured=${Boolean(sender && !/no-reply@awsclub\.edu/i.test(sender))} senderDomain=${senderDomain} fallbackSmtp=${Boolean(config.smtp?.host && config.smtp?.user && config.smtp?.pass)}`
    );
  } else if (config.smtp?.host && config.smtp?.user && config.smtp?.pass) {
    verifySmtpConnection()
      .then((res) => {
        console.log(
          `[STARTUP_SMTP_DIAGNOSTIC] status=ok host=${res.host} port=${res.port} secure=${res.secure}`
        );
      })
      .catch((err) => {
        console.warn(
          `[STARTUP_SMTP_DIAGNOSTIC] status=failed code=${err?.code || 'SMTP_ERROR'} reason=${err?.extra?.smtpReason || 'UNKNOWN'} host=${config.smtp.host} port=${config.smtp.port} secure=${config.smtp.secure}`
        );
      });
  }

  if (resolveConfiguredSmsProvider(config.sms) === 'messagecentral') {
    const mc = config.sms.messageCentral;
    const tokenMeta = inspectJwtExpiry(mc.authToken);
    console.log(
      `[STARTUP_SMS_DIAGNOSTIC] provider=messagecentral hasCustomerId=${Boolean(mc.customerId)} hasAuthToken=${tokenMeta.present} authTokenIsJwt=${tokenMeta.isJwt} authTokenExpired=${tokenMeta.expired} hasAuthKey=${Boolean(mc.authKey)} otpLength=${mc.otpLength} baseUrl=${mc.baseUrl}`
    );
  }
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
