import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '../..');

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadEnvFile(path.join(ROOT_DIR, '.env'));

const nodeEnv = process.env.NODE_ENV || 'development';
const isProd = nodeEnv === 'production';

export const config = {
  nodeEnv,
  isProd,
  port: Number(process.env.PORT || 4000),
  appOrigin: process.env.APP_ORIGIN || 'http://localhost:5173',
  trustProxy: process.env.TRUST_PROXY === 'true',
  databaseUrl: process.env.DATABASE_URL || '',
  pgSsl: process.env.PG_SSL !== 'false',
  dbPath: path.resolve(ROOT_DIR, process.env.DB_PATH || './data/treasure-hunt.db'),
  sessionSecret: process.env.SESSION_SECRET || 'dev-only-treasure-hunt-session-secret-change-in-prod',
  cookieSecure: process.env.COOKIE_SECURE === 'true' || isProd,
  participantSessionTtlMs: 24 * 60 * 60 * 1000,
  adminSessionTtlMs: 12 * 60 * 60 * 1000,
  verificationTtlMs: 15 * 60 * 1000,
  maxOtpAttempts: 5,
  quizTotalQuestions: 10,
  defaultQuestionDurationSeconds: 30,
  defaultMaxViolations: 3,
  adminSeed: {
    username: process.env.ADMIN_USERNAME || 'cloudadmin',
    email: process.env.ADMIN_EMAIL || 'admin@awsclub.edu',
    fullName: process.env.ADMIN_FULL_NAME || 'AWS Club Lead Admin',
    password: process.env.ADMIN_PASSWORD || 'ChangeMe!AwsHunt2026',
  },
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || 'AWS Digital Treasure Hunt <no-reply@awsclub.edu>',
  },
  emailApi: {
    brevoApiKey: process.env.BREVO_API_KEY || '',
    resendApiKey: process.env.RESEND_API_KEY || '',
  },
  sms: {
    webhookUrl: process.env.SMS_WEBHOOK_URL || '',
    apiKey: process.env.SMS_API_KEY || '',
    timeoutMs: Number(process.env.SMS_TIMEOUT_MS || 10_000),
  },
};
