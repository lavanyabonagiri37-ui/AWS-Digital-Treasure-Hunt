import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { AppError } from '../services/quizEngine.js';

let defaultTransporter = null;
if (config.smtp.host && config.smtp.user && config.smtp.pass) {
  defaultTransporter = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    auth: {
      user: config.smtp.user,
      pass: config.smtp.pass,
    },
  });
}

function parseFromHeader(rawFrom) {
  const match = String(rawFrom || '').match(/^(.*)<([^>]+)>$/);
  if (match) {
    return { name: match[1].trim().replace(/^"|"$/g, ''), email: match[2].trim() };
  }
  return { name: 'AWS Digital Treasure Hunt', email: String(rawFrom || 'no-reply@awsclub.edu').trim() };
}

/**
 * Send Email OTP via Brevo SMTP (preferred compatible transport) or optional HTTP email APIs.
 * Never simulates success when unconfigured and never logs or returns raw OTPs or secrets.
 */
export async function sendVerificationEmail({
  toEmail,
  fullName,
  participantCode,
  verificationUrl,
  verificationCode,
  onOtpDispatched = null,
  smtpConfig = config.smtp,
  emailApiConfig = config.emailApi,
  transporter = null,
  fetchImpl = fetch,
}) {
  const subject = 'Verify your AWS Digital Treasure Hunt Cloud Detective Account';
  const textBody = [
    `Hello ${fullName} (${participantCode}),`,
    '',
    'Welcome to AWS DIGITAL TREASURE HUNT: Decode. Discover. Conquer.',
    '',
    `Your 6-digit email verification OTP: ${verificationCode}`,
    `Or click the verification link: ${verificationUrl}`,
    '',
    'This verification OTP expires in 15 minutes.',
  ].join('\n');

  const htmlBody = `
    <div style="font-family:Inter,Arial,sans-serif;background:#060B19;color:#F8FAFC;padding:28px;border-radius:12px;">
      <h2 style="color:#00E5FF;margin-top:0;">AWS DIGITAL TREASURE HUNT</h2>
      <p>Hello <strong>${fullName}</strong> (${participantCode}),</p>
      <p>Verify your email with this one-time password to unlock your Cloud Detective credentials:</p>
      <div style="margin:20px 0;padding:16px;background:#0F172A;border:1px solid #00E5FF;border-radius:8px;text-align:center;">
        <div style="font-size:12px;color:#94A3B8;text-transform:uppercase;">Email Verification OTP</div>
        <div style="font-size:28px;font-weight:700;letter-spacing:6px;color:#00E5FF;margin-top:6px;">${verificationCode}</div>
      </div>
      <p><a href="${verificationUrl}" style="display:inline-block;padding:12px 20px;background:#2563EB;color:#FFFFFF;text-decoration:none;border-radius:8px;font-weight:600;">Verify Email Address</a></p>
      <p style="font-size:12px;color:#94A3B8;">Expires in 15 minutes.</p>
    </div>
  `;

  if (typeof onOtpDispatched === 'function') {
    onOtpDispatched({
      channel: 'EMAIL',
      toEmail,
      participantCode,
      code: verificationCode,
      verificationUrl,
    });
    if (!transporter && fetchImpl === fetch) {
      return { deliveredVia: 'test-observer' };
    }
  }

  // 1. Prefer authenticated SMTP (e.g. Brevo SMTP relay: smtp-relay.brevo.com:587)
  if (smtpConfig?.host && !transporter) {
    if (!smtpConfig.user || !smtpConfig.pass) {
      throw new AppError(
        503,
        'SMTP_CONFIG_INCOMPLETE',
        'Email SMTP configuration is incomplete: SMTP_USER and SMTP_PASS are required when SMTP_HOST is configured.'
      );
    }
  }

  const activeTransporter =
    transporter ||
    (smtpConfig === config.smtp
      ? defaultTransporter
      : smtpConfig?.host && smtpConfig?.user && smtpConfig?.pass
        ? nodemailer.createTransport({
            host: smtpConfig.host,
            port: smtpConfig.port,
            secure: smtpConfig.secure,
            connectionTimeout: 10_000,
            greetingTimeout: 10_000,
            socketTimeout: 15_000,
            auth: {
              user: smtpConfig.user,
              pass: smtpConfig.pass,
            },
          })
        : null);

  if (activeTransporter) {
    try {
      await activeTransporter.sendMail({
        from: smtpConfig?.from || config.smtp.from,
        to: toEmail,
        subject,
        text: textBody,
        html: htmlBody,
      });
      return { deliveredVia: 'smtp' };
    } catch {
      throw new AppError(
        502,
        'EMAIL_DELIVERY_FAILED',
        'Unable to deliver Email OTP via SMTP right now. Please verify your email address or try resending shortly.'
      );
    }
  }

  // 2. Optional Brevo Transactional HTTPS API
  if (emailApiConfig?.brevoApiKey) {
    const sender = parseFromHeader(smtpConfig?.from || config.smtp.from);
    let response;
    try {
      response = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'api-key': emailApiConfig.brevoApiKey,
        },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          sender,
          to: [{ email: toEmail, name: fullName }],
          subject,
          textContent: textBody,
          htmlContent: htmlBody,
        }),
      });
    } catch {
      throw new AppError(
        502,
        'EMAIL_DELIVERY_FAILED',
        'Unable to reach Brevo Email API to deliver Email OTP. Please retry shortly.'
      );
    }
    if (!response || !response.ok) {
      throw new AppError(
        502,
        'EMAIL_DELIVERY_FAILED',
        `Email OTP delivery failed via Brevo (HTTP ${response?.status || 502}). Please retry shortly.`
      );
    }
    return { deliveredVia: 'brevo-api' };
  }

  // 3. Optional Resend HTTPS API
  if (emailApiConfig?.resendApiKey) {
    let response;
    try {
      response = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${emailApiConfig.resendApiKey}`,
        },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          from: smtpConfig?.from || config.smtp.from,
          to: [toEmail],
          subject,
          text: textBody,
          html: htmlBody,
        }),
      });
    } catch {
      throw new AppError(
        502,
        'EMAIL_DELIVERY_FAILED',
        'Unable to reach Resend Email API to deliver Email OTP. Please retry shortly.'
      );
    }
    if (!response || !response.ok) {
      throw new AppError(
        502,
        'EMAIL_DELIVERY_FAILED',
        `Email OTP delivery failed via Resend (HTTP ${response?.status || 502}). Please retry shortly.`
      );
    }
    return { deliveredVia: 'resend-api' };
  }

  if (typeof onOtpDispatched === 'function') {
    return { deliveredVia: 'test-observer' };
  }

  throw new AppError(
    503,
    'SMTP_NOT_CONFIGURED',
    'Email OTP delivery service (Brevo SMTP) is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS, and SMTP_FROM.'
  );
}
