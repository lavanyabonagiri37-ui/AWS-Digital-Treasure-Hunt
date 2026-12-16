import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { AppError } from '../services/quizEngine.js';

let defaultTransporter = null;
if (config.smtp.host) {
  defaultTransporter = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    auth: config.smtp.user
      ? {
          user: config.smtp.user,
          pass: config.smtp.pass,
        }
      : undefined,
  });
}

/**
 * Send Email OTP via configured SMTP transporter (or in-memory test observer).
 * Fails cleanly without silently reporting success when SMTP is not configured,
 * and never logs or returns raw OTPs or verification tokens.
 */
export async function sendVerificationEmail({
  toEmail,
  fullName,
  participantCode,
  verificationUrl,
  verificationCode,
  onOtpDispatched = null,
  smtpConfig = config.smtp,
  transporter = null,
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
  }

  const activeTransporter =
    transporter ||
    (smtpConfig === config.smtp
      ? defaultTransporter
      : smtpConfig?.host
        ? nodemailer.createTransport({
            host: smtpConfig.host,
            port: smtpConfig.port,
            secure: smtpConfig.secure,
            connectionTimeout: 10_000,
            greetingTimeout: 10_000,
            socketTimeout: 15_000,
            auth: smtpConfig.user
              ? {
                  user: smtpConfig.user,
                  pass: smtpConfig.pass,
                }
              : undefined,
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

  if (typeof onOtpDispatched === 'function') {
    return { deliveredVia: 'test-observer' };
  }

  throw new AppError(
    503,
    'SMTP_NOT_CONFIGURED',
    'Email OTP delivery service (SMTP) is not configured. Please contact the event organizer.'
  );
}
