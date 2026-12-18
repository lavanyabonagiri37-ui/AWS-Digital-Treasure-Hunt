import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnvValue, inspectPostgresConnectionString } from './db/pgConnection.js';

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

const nodeEnv = cleanEnvValue(process.env.NODE_ENV) || 'development';
const isProd = nodeEnv === 'production';

export const DEFAULT_ADMIN_PASSWORD = 'ChangeMe!AwsHunt2026';

/**
 * Normalize administrator seed/sync credentials from environment variables.
 */
export function buildAdminSeedConfig(env = process.env) {
  const rawUsername = cleanEnvValue(env.ADMIN_USERNAME);
  const rawEmail = cleanEnvValue(env.ADMIN_EMAIL);
  const rawFullName = cleanEnvValue(env.ADMIN_FULL_NAME);
  const rawPassword = cleanEnvValue(env.ADMIN_PASSWORD);
  const syncEnv = cleanEnvValue(env.ADMIN_SYNC_CREDENTIALS).toLowerCase();

  return {
    username: (rawUsername || 'cloudadmin').toLowerCase(),
    email: (rawEmail || 'admin@awsclub.edu').toLowerCase(),
    fullName: rawFullName || 'AWS Club Lead Admin',
    password: rawPassword || DEFAULT_ADMIN_PASSWORD,
    syncFromEnv: syncEnv !== 'false',
    hasExplicitUsername: Boolean(rawUsername),
    hasExplicitEmail: Boolean(rawEmail),
    hasExplicitFullName: Boolean(rawFullName),
    hasExplicitPassword: Boolean(rawPassword),
  };
}

/**
 * Build normalized SMTP configuration (supports Gmail App Passwords with spaces and port 465 SSL defaults).
 */
export function buildSmtpConfig(env = process.env) {
  const host = cleanEnvValue(env.SMTP_HOST);
  const parsedPort = Number(cleanEnvValue(env.SMTP_PORT) || 587);
  const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 587;
  const secureEnv = cleanEnvValue(env.SMTP_SECURE).toLowerCase();
  const secure = secureEnv ? ['true', '1', 'yes'].includes(secureEnv) : port === 465;
  const user = cleanEnvValue(env.SMTP_USER);
  const rawPass = cleanEnvValue(env.SMTP_PASS);
  const isGmailHost = ['smtp.gmail.com', 'smtp.googlemail.com'].includes(host.toLowerCase());
  const pass = isGmailHost ? rawPass.replace(/\s+/g, '') : rawPass;
  const rawFromEnv = cleanEnvValue(env.SMTP_FROM);
  const isPlaceholderFrom =
    /your-verified-sender@gmail\.com|no-reply@example\.com/i.test(rawFromEnv) ||
    (rawFromEnv && !rawFromEnv.includes('@'));
  const fromEnv = isPlaceholderFrom ? '' : rawFromEnv;
  const from = fromEnv || (user ? `AWS Digital Treasure Hunt <${user}>` : 'AWS Digital Treasure Hunt <no-reply@awsclub.edu>');

  return { host, port, secure, user, pass, from };
}

export const config = {
  nodeEnv,
  isProd,
  port: Number(process.env.PORT || 4000),
  appOrigin: cleanEnvValue(process.env.APP_ORIGIN) || 'http://localhost:5173',
  trustProxy: cleanEnvValue(process.env.TRUST_PROXY).toLowerCase() === 'true',
  databaseUrl: cleanEnvValue(process.env.DATABASE_URL),
  pgSsl: cleanEnvValue(process.env.PG_SSL).toLowerCase() !== 'false',
  dbPath: path.resolve(ROOT_DIR, process.env.DB_PATH || './data/treasure-hunt.db'),
  sessionSecret: cleanEnvValue(process.env.SESSION_SECRET) || 'dev-only-treasure-hunt-session-secret-change-in-prod',
  cookieSecure: cleanEnvValue(process.env.COOKIE_SECURE).toLowerCase() === 'true' || isProd,
  participantSessionTtlMs: 24 * 60 * 60 * 1000,
  adminSessionTtlMs: 12 * 60 * 60 * 1000,
  verificationTtlMs: 15 * 60 * 1000,
  otpResendCooldownMs: Number(process.env.OTP_RESEND_COOLDOWN_MS || 60 * 1000),
  maxOtpResends: Number(process.env.MAX_OTP_RESENDS || 5),
  maxOtpAttempts: Number(process.env.MAX_OTP_ATTEMPTS || 5),
  quizTotalQuestions: 10,
  defaultQuestionDurationSeconds: 30,
  defaultMaxViolations: 3,
  adminSeed: buildAdminSeedConfig(process.env),
  smtp: buildSmtpConfig(process.env),
  emailApi: {
    provider: cleanEnvValue(process.env.EMAIL_PROVIDER).toLowerCase(),
    brevoApiKey: cleanEnvValue(process.env.BREVO_API_KEY),
    resendApiKey: cleanEnvValue(process.env.RESEND_API_KEY),
    senderFrom: cleanEnvValue(process.env.BREVO_SENDER_EMAIL || process.env.EMAIL_FROM),
  },
  sms: {
    provider: cleanEnvValue(process.env.SMS_PROVIDER).toLowerCase(),
    messageCentral: {
      customerId: cleanEnvValue(process.env.MESSAGECENTRAL_CUSTOMER_ID),
      authToken: cleanEnvValue(process.env.MESSAGECENTRAL_AUTH_TOKEN),
      authKey: cleanEnvValue(process.env.MESSAGECENTRAL_AUTH_KEY || process.env.MESSAGECENTRAL_KEY),
      email: cleanEnvValue(process.env.MESSAGECENTRAL_EMAIL),
      otpLength: Math.min(8, Math.max(4, Number(cleanEnvValue(process.env.MESSAGECENTRAL_OTP_LENGTH) || 6))),
      baseUrl: (cleanEnvValue(process.env.MESSAGECENTRAL_BASE_URL) || 'https://cpaas.messagecentral.com').replace(/\/+$/, ''),
    },
    twilioAccountSid: cleanEnvValue(process.env.TWILIO_ACCOUNT_SID),
    twilioAuthToken: cleanEnvValue(process.env.TWILIO_AUTH_TOKEN),
    twilioFromNumber: cleanEnvValue(process.env.TWILIO_FROM_NUMBER),
    webhookUrl: cleanEnvValue(process.env.SMS_WEBHOOK_URL),
    apiKey: cleanEnvValue(process.env.SMS_API_KEY),
    timeoutMs: Number(cleanEnvValue(process.env.SMS_TIMEOUT_MS) || 10_000),
  },
};

/**
 * Safely inspect a JWT's `exp` claim without exposing or logging the token.
 */
export function inspectJwtExpiry(token) {
  const cleaned = cleanEnvValue(token);
  if (!cleaned) {
    return { present: false, isJwt: false, expired: false, expIso: null };
  }
  const parts = cleaned.split('.');
  if (parts.length !== 3) {
    return { present: true, isJwt: false, expired: false, expIso: null };
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (typeof payload?.exp === 'number') {
      const expMs = payload.exp * 1000;
      return {
        present: true,
        isJwt: true,
        expired: Date.now() >= expMs,
        expIso: new Date(expMs).toISOString(),
      };
    }
    return { present: true, isJwt: true, expired: false, expIso: null };
  } catch {
    return { present: true, isJwt: false, expired: false, expIso: null };
  }
}

/**
 * Resolve the active SMS provider name from explicit SMS_PROVIDER or configured credentials.
 */
export function resolveConfiguredSmsProvider(smsCfg = config.sms) {
  const explicit = cleanEnvValue(smsCfg?.provider).toLowerCase();
  if (explicit) return explicit;
  const mc = smsCfg?.messageCentral;
  if (cleanEnvValue(mc?.customerId) || cleanEnvValue(mc?.authToken) || cleanEnvValue(mc?.authKey)) {
    return 'messagecentral';
  }
  if (
    cleanEnvValue(smsCfg?.twilioAccountSid) ||
    cleanEnvValue(smsCfg?.twilioAuthToken) ||
    cleanEnvValue(smsCfg?.twilioFromNumber)
  ) {
    return 'twilio';
  }
  if (cleanEnvValue(smsCfg?.webhookUrl)) return 'webhook';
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

  if (cfg.databaseUrl) {
    const inspected = inspectPostgresConnectionString(cfg.databaseUrl, { ssl: cfg.pgSsl });
    if (!inspected.ok) {
      errors.push(`DATABASE_URL is invalid: ${inspected.error}`);
    } else if (inspected.meta.isSupabasePooler && inspected.meta.user === 'postgres') {
      errors.push(
        `DATABASE_URL uses Supabase Session Pooler (${inspected.meta.host}) with bare username "postgres". Update it to "postgres.<project-reference>".`
      );
    } else if (inspected.meta.isSupabaseDirect) {
      warnings.push(
        `DATABASE_URL points to Supabase Direct connection (${inspected.meta.host}); Render Free containers require the IPv4-compatible Supabase Session Pooler (*.pooler.supabase.com:5432) with user "postgres.<project-reference>".`
      );
    }
  }

  let emailProvider = 'NONE';
  const smtpHost = cleanEnvValue(cfg.smtp?.host);
  const smtpUser = cleanEnvValue(cfg.smtp?.user);
  const smtpPass = cleanEnvValue(cfg.smtp?.pass);
  const smtpPort = Number(cfg.smtp?.port || 587);
  const hasAnySmtp = Boolean(smtpHost || smtpUser || smtpPass);
  const hasFullSmtp = Boolean(smtpHost && smtpUser && smtpPass);
  const explicitEmailProvider = cleanEnvValue(cfg.emailApi?.provider).toLowerCase();
  const hasBrevo = Boolean(cfg.emailApi?.brevoApiKey);
  const hasResend = Boolean(cfg.emailApi?.resendApiKey);
  const resolvedSender = cleanEnvValue(cfg.emailApi?.senderFrom || cfg.smtp?.from);

  if (hasBrevo && (explicitEmailProvider === 'brevo' || explicitEmailProvider !== 'smtp')) {
    emailProvider = hasFullSmtp
      ? `BREVO_HTTP_API (HTTPS 443 primary) + SMTP (${smtpHost}:${smtpPort}) fallback`
      : 'BREVO_HTTP_API';
    if (!resolvedSender || /no-reply@awsclub\.edu/i.test(resolvedSender)) {
      warnings.push(
        'BREVO_API_KEY is set without a verified sender email; configure SMTP_FROM or BREVO_SENDER_EMAIL to a Brevo-verified sender.'
      );
    }
  } else if (hasResend && (explicitEmailProvider === 'resend' || explicitEmailProvider !== 'smtp')) {
    emailProvider = hasFullSmtp
      ? `RESEND_HTTP_API (HTTPS 443 primary) + SMTP (${smtpHost}:${smtpPort}) fallback`
      : 'RESEND_HTTP_API';
  } else if (hasFullSmtp) {
    const httpsFallback = hasBrevo
      ? ' + BREVO_HTTP_API fallback'
      : hasResend
        ? ' + RESEND_HTTP_API fallback'
        : '';
    emailProvider = `SMTP (${smtpHost}:${smtpPort})${httpsFallback}`;
    if (smtpHost.toLowerCase() === 'smtp.gmail.com' && smtpPort === 465 && cfg.smtp?.secure === false) {
      warnings.push('Gmail SMTP on port 465 requires SMTP_SECURE=true.');
    }
    if (cfg.smtp?.from && !String(cfg.smtp.from).includes('@')) {
      warnings.push('SMTP_FROM is missing a valid sender email address.');
    }
  } else if (hasAnySmtp) {
    const missingSmtp = [
      !smtpHost ? 'SMTP_HOST' : null,
      !smtpUser ? 'SMTP_USER' : null,
      !smtpPass ? 'SMTP_PASS' : null,
    ].filter(Boolean);
    warnings.push(
      `Email SMTP configuration is incomplete (missing ${missingSmtp.join(', ')}; SMTP_HOST, SMTP_USER, and SMTP_PASS are required).`
    );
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
      const tokenMeta = inspectJwtExpiry(mc?.authToken);
      if (mc?.authToken && tokenMeta.isJwt && tokenMeta.expired && !mc?.authKey) {
        warnings.push(
          'MESSAGECENTRAL_AUTH_TOKEN is an expired JWT and MESSAGECENTRAL_AUTH_KEY is not set; mobile OTP sending will fail with 401 until refreshed.'
        );
      }
      if (mc?.authToken && !tokenMeta.isJwt && !mc?.authKey) {
        warnings.push(
          'MESSAGECENTRAL_AUTH_TOKEN is not in JWT format; verify it is an Auth Token (not the Base64 Auth Key) or set MESSAGECENTRAL_AUTH_KEY.'
        );
      }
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
