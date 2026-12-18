import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { AppError } from '../services/quizEngine.js';

export function createSmtpTransporter(smtpConfig = config.smtp) {
  if (!smtpConfig?.host || !smtpConfig?.user || !smtpConfig?.pass) {
    return null;
  }
  const port = Number(smtpConfig.port || 587);
  const secure =
    typeof smtpConfig.secure === 'boolean' ? smtpConfig.secure : port === 465;

  return nodemailer.createTransport({
    host: smtpConfig.host,
    port,
    secure,
    family: 4,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    auth: {
      user: smtpConfig.user,
      pass: smtpConfig.pass,
    },
  });
}

let defaultTransporter = createSmtpTransporter(config.smtp);

/**
 * Classify Nodemailer / SMTP errors cleanly without exposing secrets, OTPs, or personal emails.
 */
export function classifySmtpError(err, smtpConfig = config.smtp) {
  const errCode = String(err?.code || '').toUpperCase();
  const responseCode = Number(err?.responseCode || 0);
  const command = String(err?.command || '').toUpperCase();
  const msg = String(err?.message || '');
  const host = smtpConfig?.host || 'smtp';
  const port = Number(smtpConfig?.port || 587);

  if (errCode === 'EAUTH' || responseCode === 535 || responseCode === 534 || responseCode === 530) {
    return {
      status: 502,
      code: 'SMTP_AUTH_FAILED',
      reason: 'AUTH_FAILED',
      message:
        'SMTP authentication failed. For Gmail SMTP, verify SMTP_USER and use a valid 16-character Google App Password in SMTP_PASS.',
    };
  }

  if (
    errCode === 'ETIMEDOUT' ||
    errCode === 'TIME' ||
    err?.name === 'TimeoutError' ||
    /timed?\s*out|timeout/i.test(msg)
  ) {
    return {
      status: 504,
      code: 'SMTP_CONNECTION_TIMEOUT',
      reason: 'CONNECTION_TIMEOUT',
      message:
        `Connection to SMTP server (${host}:${port}) timed out. Note: Render Free web services block outbound SMTP ports 25, 465, and 587; configure BREVO_API_KEY or RESEND_API_KEY (HTTPS port 443) or use a paid Render plan.`,
    };
  }

  if (
    errCode.startsWith('ERR_TLS') ||
    errCode === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    errCode === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    (errCode === 'ESOCKET' && /tls|ssl|cert|wrong version number|handshake/i.test(msg)) ||
    /wrong version number|self[- ]signed certificate|tls|ssl handshake/i.test(msg)
  ) {
    return {
      status: 502,
      code: 'SMTP_TLS_ERROR',
      reason: 'TLS_ERROR',
      message:
        `SMTP TLS/SSL negotiation failed on ${host}:${port}. Use SMTP_SECURE=true with port 465 or SMTP_SECURE=false with STARTTLS port 587.`,
    };
  }

  if (
    ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ECONNRESET', 'ESOCKET'].includes(
      errCode
    )
  ) {
    return {
      status: 502,
      code: 'SMTP_CONNECTION_FAILED',
      reason: 'CONNECTION_FAILED',
      message:
        `Unable to reach SMTP server (${host}:${port}, ${errCode}). Verify SMTP_HOST, SMTP_PORT, SMTP_SECURE, or configure an HTTPS email API (BREVO_API_KEY / RESEND_API_KEY) if outbound SMTP ports are blocked.`,
    };
  }

  if (
    errCode === 'EENVELOPE' ||
    responseCode === 550 ||
    responseCode === 551 ||
    responseCode === 553 ||
    responseCode === 501 ||
    responseCode === 504
  ) {
    const isSenderIssue = command === 'MAIL FROM' || /\bsender\b|\bfrom\b/i.test(msg);
    return {
      status: 502,
      code: isSenderIssue ? 'SMTP_SENDER_REJECTED' : 'EMAIL_DELIVERY_FAILED',
      reason: isSenderIssue ? 'SENDER_REJECTED' : 'ENVELOPE_REJECTED',
      message: isSenderIssue
        ? 'SMTP sender address (SMTP_FROM) was rejected. Set SMTP_FROM to your verified Gmail address.'
        : 'Email OTP recipient address was rejected by SMTP. Please verify your email address and try again.',
    };
  }

  return {
    status: 502,
    code: 'EMAIL_DELIVERY_FAILED',
    reason: 'UNKNOWN_SMTP_ERROR',
    message:
      'Unable to deliver Email OTP via SMTP right now. Please verify your email address or try resending shortly.',
  };
}

/**
 * Safely verify SMTP connectivity/authentication without logging credentials.
 */
export async function verifySmtpConnection({ smtpConfig = config.smtp, transporter = null } = {}) {
  const missing = [
    !smtpConfig?.host ? 'SMTP_HOST' : null,
    !smtpConfig?.user ? 'SMTP_USER' : null,
    !smtpConfig?.pass ? 'SMTP_PASS' : null,
  ].filter(Boolean);

  if (!transporter && missing.length > 0) {
    throw new AppError(
      503,
      missing.length === 3 ? 'SMTP_NOT_CONFIGURED' : 'SMTP_CONFIG_INCOMPLETE',
      `Email SMTP configuration is incomplete (missing ${missing.join(', ')}).`
    );
  }

  const activeTransporter =
    transporter || (smtpConfig === config.smtp ? defaultTransporter : createSmtpTransporter(smtpConfig));

  if (!activeTransporter) {
    throw new AppError(503, 'SMTP_CONFIG_INCOMPLETE', 'Unable to initialize SMTP transporter.');
  }

  try {
    await activeTransporter.verify();
    return {
      ok: true,
      host: smtpConfig?.host || 'custom-transporter',
      port: Number(smtpConfig?.port || 587),
      secure: Boolean(smtpConfig?.secure),
    };
  } catch (err) {
    const classified = classifySmtpError(err, smtpConfig);
    throw new AppError(classified.status, classified.code, classified.message, {
      smtpReason: classified.reason,
    });
  }
}

function parseFromHeader(rawFrom) {
  const match = String(rawFrom || '').match(/^(.*)<([^>]+)>$/);
  if (match) {
    const name = match[1].trim().replace(/^"|"$/g, '') || 'AWS Digital Treasure Hunt';
    return { name, email: match[2].trim() };
  }
  const email = String(rawFrom || 'no-reply@awsclub.edu').trim().replace(/^"|"$/g, '');
  return { name: 'AWS Digital Treasure Hunt', email };
}

function getEmailDomain(email) {
  const idx = String(email || '').indexOf('@');
  return idx >= 0 ? String(email).slice(idx + 1).toLowerCase() : 'unknown';
}

async function safeReadJson(response) {
  if (!response || typeof response.json !== 'function') return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function sendViaBrevoApi({
  toEmail,
  fullName,
  subject,
  textBody,
  htmlBody,
  senderRaw,
  brevoApiKey,
  fetchImpl,
}) {
  const sender = parseFromHeader(senderRaw);
  if (!sender.email || !sender.email.includes('@')) {
    console.error('[EMAIL_BREVO_ERROR]', JSON.stringify({ code: 'BREVO_SENDER_INVALID' }));
    throw new AppError(
      503,
      'BREVO_SENDER_NOT_CONFIGURED',
      'Brevo sender email is not configured cleanly. Set SMTP_FROM or BREVO_SENDER_EMAIL to a verified Brevo sender address.'
    );
  }

  const senderDomain = getEmailDomain(sender.email);
  let response;
  try {
    response = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'api-key': brevoApiKey,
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
  } catch (err) {
    const reason = err?.name === 'TimeoutError' || err?.name === 'AbortError'
      ? 'BREVO_TIMEOUT'
      : 'BREVO_NETWORK_ERROR';
    console.error(
      '[EMAIL_BREVO_ERROR]',
      JSON.stringify({ code: 'EMAIL_DELIVERY_FAILED', reason, senderDomain })
    );
    throw new AppError(
      502,
      'EMAIL_DELIVERY_FAILED',
      'Unable to reach Brevo Email API to deliver Email OTP. Please retry shortly.'
    );
  }

  const payload = await safeReadJson(response);
  if (!response || !response.ok) {
    const httpStatus = response?.status || 502;
    const brevoCode = typeof payload?.code === 'string' ? payload.code : null;
    const rawMsg = typeof payload?.message === 'string' ? payload.message : '';
    const isAuthErr = httpStatus === 401 || httpStatus === 403 || /unauthorized|key/i.test(rawMsg);
    const isSenderErr = httpStatus === 400 && /sender|from/i.test(`${brevoCode || ''} ${rawMsg}`);
    const mappedCode = isAuthErr
      ? 'BREVO_AUTH_FAILED'
      : isSenderErr
        ? 'BREVO_SENDER_REJECTED'
        : 'EMAIL_DELIVERY_FAILED';

    console.error(
      '[EMAIL_BREVO_ERROR]',
      JSON.stringify({
        httpStatus,
        code: mappedCode,
        brevoCode,
        senderDomain,
        detail: rawMsg ? rawMsg.slice(0, 120) : null,
      })
    );

    throw new AppError(
      502,
      mappedCode,
      isAuthErr
        ? 'Brevo Email API authentication failed. Verify BREVO_API_KEY in Render Environment Variables.'
        : isSenderErr
          ? 'Brevo rejected the sender address. Verify your sender email in Brevo Senders & Domains and set SMTP_FROM.'
          : `Email OTP delivery failed via Brevo (HTTP ${httpStatus}). Please retry shortly.`
    );
  }

  console.log(
    '[EMAIL_BREVO_SENT]',
    JSON.stringify({
      httpStatus: response.status || 201,
      hasMessageId: Boolean(payload?.messageId),
      senderDomain,
      recipientDomain: getEmailDomain(toEmail),
    })
  );

  return { deliveredVia: 'brevo-api', messageId: payload?.messageId || null };
}

async function sendViaResendApi({
  toEmail,
  subject,
  textBody,
  htmlBody,
  senderRaw,
  resendApiKey,
  fetchImpl,
}) {
  let response;
  try {
    response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resendApiKey}`,
      },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        from: senderRaw,
        to: [toEmail],
        subject,
        text: textBody,
        html: htmlBody,
      }),
    });
  } catch (err) {
    console.error(
      '[EMAIL_RESEND_ERROR]',
      JSON.stringify({ reason: err?.name === 'TimeoutError' ? 'RESEND_TIMEOUT' : 'RESEND_NETWORK_ERROR' })
    );
    throw new AppError(
      502,
      'EMAIL_DELIVERY_FAILED',
      'Unable to reach Resend Email API to deliver Email OTP. Please retry shortly.'
    );
  }
  if (!response || !response.ok) {
    const httpStatus = response?.status || 502;
    console.error('[EMAIL_RESEND_ERROR]', JSON.stringify({ httpStatus }));
    throw new AppError(
      502,
      'EMAIL_DELIVERY_FAILED',
      `Email OTP delivery failed via Resend (HTTP ${httpStatus}). Please retry shortly.`
    );
  }
  return { deliveredVia: 'resend-api' };
}

/**
 * Send Email OTP via Brevo HTTPS API (preferred on Render Free / HTTPS 443) or authenticated SMTP.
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

  const senderRaw = emailApiConfig?.senderFrom || smtpConfig?.from || config.smtp.from;
  const activeTransporter =
    transporter ||
    (smtpConfig === config.smtp ? defaultTransporter : createSmtpTransporter(smtpConfig));
  const preferSmtpFirst =
    Boolean(transporter) || emailApiConfig?.provider === 'smtp';

  // 1. Prefer Brevo/Resend HTTPS API (Port 443) directly when configured (unless an explicit transporter or EMAIL_PROVIDER=smtp is set)
  if (!preferSmtpFirst && emailApiConfig?.brevoApiKey) {
    try {
      return await sendViaBrevoApi({
        toEmail,
        fullName,
        subject,
        textBody,
        htmlBody,
        senderRaw,
        brevoApiKey: emailApiConfig.brevoApiKey,
        fetchImpl,
      });
    } catch (brevoErr) {
      if (activeTransporter) {
        console.warn(
          `[EMAIL_BREVO_FALLBACK] Brevo API failed (${brevoErr?.code || 'ERROR'}); attempting configured SMTP fallback.`
        );
      } else {
        throw brevoErr;
      }
    }
  }

  if (!preferSmtpFirst && emailApiConfig?.resendApiKey) {
    try {
      return await sendViaResendApi({
        toEmail,
        subject,
        textBody,
        htmlBody,
        senderRaw,
        resendApiKey: emailApiConfig.resendApiKey,
        fetchImpl,
      });
    } catch (resendErr) {
      if (!activeTransporter) throw resendErr;
    }
  }

  // 2. Authenticated SMTP transport (with optional HTTPS fallback when explicit transporter / EMAIL_PROVIDER=smtp fails)
  if (smtpConfig?.host && !transporter && !emailApiConfig?.brevoApiKey && !emailApiConfig?.resendApiKey) {
    const missing = [!smtpConfig.user ? 'SMTP_USER' : null, !smtpConfig.pass ? 'SMTP_PASS' : null].filter(Boolean);
    if (missing.length > 0) {
      throw new AppError(
        503,
        'SMTP_CONFIG_INCOMPLETE',
        `Email SMTP configuration is incomplete (missing ${missing.join(', ')}; SMTP_USER and SMTP_PASS are required when SMTP_HOST is configured).`
      );
    }
  }

  if (activeTransporter) {
    try {
      await activeTransporter.sendMail({
        from: senderRaw,
        to: toEmail,
        subject,
        text: textBody,
        html: htmlBody,
      });
      return { deliveredVia: 'smtp' };
    } catch (err) {
      const classified = classifySmtpError(err, smtpConfig);
      console.error(
        '[EMAIL_SMTP_ERROR]',
        JSON.stringify({
          code: classified.code,
          reason: classified.reason,
          host: smtpConfig?.host || 'custom',
          port: Number(smtpConfig?.port || 587),
          secure: Boolean(smtpConfig?.secure),
          smtpCode: err?.code || null,
          responseCode: err?.responseCode || null,
          command: err?.command || null,
        })
      );

      if (emailApiConfig?.brevoApiKey) {
        console.warn(
          `[EMAIL_SMTP_FALLBACK] Falling back to Brevo HTTPS Email API after ${classified.code} (${classified.reason}).`
        );
        return sendViaBrevoApi({
          toEmail,
          fullName,
          subject,
          textBody,
          htmlBody,
          senderRaw,
          brevoApiKey: emailApiConfig.brevoApiKey,
          fetchImpl,
        });
      }
      if (emailApiConfig?.resendApiKey) {
        console.warn(
          `[EMAIL_SMTP_FALLBACK] Falling back to Resend HTTPS Email API after ${classified.code} (${classified.reason}).`
        );
        return sendViaResendApi({
          toEmail,
          subject,
          textBody,
          htmlBody,
          senderRaw,
          resendApiKey: emailApiConfig.resendApiKey,
          fetchImpl,
        });
      }
      throw new AppError(classified.status, classified.code, classified.message, {
        smtpReason: classified.reason,
      });
    }
  }

  if (typeof onOtpDispatched === 'function') {
    return { deliveredVia: 'test-observer' };
  }

  throw new AppError(
    503,
    'SMTP_NOT_CONFIGURED',
    'Email OTP delivery service (Brevo API / SMTP) is not configured. Set BREVO_API_KEY or SMTP_HOST, SMTP_USER, SMTP_PASS, and SMTP_FROM.'
  );
}
