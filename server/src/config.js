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
  otpResendCooldownMs: Number(process.env.OTP_RESEND_COOLDOWN_MS || 60 * 1000),
  maxOtpResends: Number(process.env.MAX_OTP_RESENDS || 5),
  maxOtpAttempts: Number(process.env.MAX_OTP_ATTEMPTS || 5),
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
    provider: (process.env.SMS_PROVIDER || '').trim().toLowerCase(),
    messageCentral: {
      customerId: (process.env.MESSAGECENTRAL_CUSTOMER_ID || '').trim(),
      authToken: (process.env.MESSAGECENTRAL_AUTH_TOKEN || '').trim(),
      authKey: (process.env.MESSAGECENTRAL_AUTH_KEY || process.env.MESSAGECENTRAL_KEY || '').trim(),
      email: (process.env.MESSAGECENTRAL_EMAIL || '').trim(),
      otpLength: Math.min(8, Math.max(4, Number(process.env.MESSAGECENTRAL_OTP_LENGTH || 6))),
      baseUrl: (process.env.MESSAGECENTRAL_BASE_URL || 'https://cpaas.messagecentral.com').replace(/\/+$/, ''),
    },
    twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || '',
    twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || '',
    twilioFromNumber: process.env.TWILIO_FROM_NUMBER || '',
    webhookUrl: process.env.SMS_WEBHOOK_URL || '',
    apiKey: process.env.SMS_API_KEY || '',
    timeoutMs: Number(process.env.SMS_TIMEOUT_MS || 10_000),
  },
};

/**
 * Resolve the active SMS provider name from explicit SMS_PROVIDER or configured credentials.
 */
export function resolveConfiguredSmsProvider(smsCfg = config.sms) {
  const explicit = (smsCfg?.provider || '').trim().toLowerCase();
  if (explicit) return explicit;
  const mc = smsCfg?.messageCentral;
  if (mc?.customerId || mc?.authToken || mc?.authKey) return 'messagecentral';
  if (smsCfg?.twilioAccountSid || smsCfg?.twilioAuthToken || smsCfg?.twilioFromNumber) return 'twilio';
  if (smsCfg?.webhookUrl) return 'webhook';
  return 'none';
}

/**
 * Validate production & OTP provider readiness at startup without logging or returning secrets.
 */
export function validateStartupConfiguration(cfg = config) {
  const errors = [];
  const warnings = [];

  if (cfg.isProd) {
    if (!cfg.sessionSecret || cfg.sessionSecret.startsWith('dev-only-') || cfg.sessionSecret.length < 32) {
      errors.push('SESSION_SECRET must be set to a strong random value (32+ chars) in production.');
    }
    if (cfg.adminSeed?.password === 'ChangeMe!AwsHunt2026') {
      warnings.push('ADMIN_PASSWORD is still set to the default template value; change it immediately.');
    }
    if (!cfg.databaseUrl) {
      warnings.push('DATABASE_URL is not set; falling back to ephemeral local SQLite instead of Supabase PostgreSQL.');
    }
    if (!cfg.cookieSecure) {
      warnings.push('COOKIE_SECURE is false in production; enable COOKIE_SECURE=true behind HTTPS.');
    }
  }

  let emailProvider = 'NONE';
  const hasAnySmtp = Boolean(cfg.smtp?.host || cfg.smtp?.user || cfg.smtp?.pass);
  const hasFullSmtp = Boolean(cfg.smtp?.host && cfg.smtp?.user && cfg.smtp?.pass);

  if (hasFullSmtp) {
    emailProvider = `SMTP (${cfg.smtp.host}:${cfg.smtp.port})`;
  } else if (cfg.emailApi?.brevoApiKey) {
    emailProvider = 'BREVO_HTTP_API';
  } else if (cfg.emailApi?.resendApiKey) {
    emailProvider = 'RESEND_HTTP_API';
  } else if (hasAnySmtp) {
    warnings.push('Email SMTP configuration is incomplete (SMTP_HOST, SMTP_USER, and SMTP_PASS are required).');
  } else {
    warnings.push('No Email OTP provider configured (configure Gmail/Brevo SMTP via SMTP_HOST/SMTP_USER/SMTP_PASS).');
  }

  let smsProvider = 'NONE';
  const resolvedSms = resolveConfiguredSmsProvider(cfg.sms);
  const mc = cfg.sms?.messageCentral;
  const hasFullMc = Boolean(mc?.customerId && (mc?.authToken || mc?.authKey));
  const hasAnyTwilio = Boolean(
    cfg.sms?.twilioAccountSid || cfg.sms?.twilioAuthToken || cfg.sms?.twilioFromNumber
  );
  const hasFullTwilio = Boolean(
    cfg.sms?.twilioAccountSid && cfg.sms?.twilioAuthToken && cfg.sms?.twilioFromNumber
  );

  if (resolvedSms === 'messagecentral') {
    if (hasFullMc) {
      smsProvider = 'MESSAGECENTRAL_VERIFYNOW';
    } else {
      warnings.push(
        'Message Central VerifyNow configuration is incomplete (MESSAGECENTRAL_CUSTOMER_ID and MESSAGECENTRAL_AUTH_TOKEN or MESSAGECENTRAL_AUTH_KEY are required).'
      );
    }
  } else if (resolvedSms === 'twilio') {
    if (hasFullTwilio) {
      smsProvider = 'TWILIO_SMS';
    } else if (hasAnyTwilio) {
      warnings.push(
        'Twilio SMS configuration is incomplete (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER are all required).'
      );
    }
  } else if (resolvedSms === 'webhook' && cfg.sms?.webhookUrl) {
    smsProvider = 'SMS_WEBHOOK';
  } else {
    warnings.push(
      'No Mobile SMS OTP provider configured (configure Message Central VerifyNow, Twilio, or SMS_WEBHOOK_URL; registrations will return 503 SMS_NOT_CONFIGURED until set).'
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    emailProvider,
    smsProvider,
  };
}
