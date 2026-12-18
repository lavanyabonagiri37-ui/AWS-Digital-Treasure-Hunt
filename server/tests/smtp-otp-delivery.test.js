import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { buildSmtpConfig, config, validateStartupConfiguration } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';
import { classifySmtpError, sendVerificationEmail, verifySmtpConnection } from '../src/utils/email.js';

function dispatchJson(app, { method = 'GET', path, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.method = method;
    req.url = path;
    req.headers = {};
    for (const [k, v] of Object.entries(headers)) {
      req.headers[k.toLowerCase()] = v;
    }
    req.connection = socket;
    req.socket = socket;

    const rawBody = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    if (rawBody) {
      req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(rawBody.length);
    }

    const res = new ServerResponse(req);
    const chunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      return origWrite(chunk, encoding, cb);
    };

    res.end = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      const text = Buffer.concat(chunks).toString('utf8');
      let data = text;
      try {
        if (String(res.getHeader('content-type') || '').includes('application/json') && text) {
          data = JSON.parse(text);
        }
      } catch {
        // leave text
      }
      origEnd(chunk, encoding, cb);
      resolve({ status: res.statusCode, data });
    };

    app.handle(req, res, (err) => {
      if (err) reject(err);
    });

    if (rawBody) req.push(rawBody);
    req.push(null);
  });
}

test('Gmail SMTP error classification, placeholder SMTP_FROM cleanup, diagnostics, and HTTPS fallback work safely', async () => {
  // 1. Placeholder SMTP_FROM falls back to configured Gmail SMTP_USER and spaces are removed from App Password
  const gmailCfg = buildSmtpConfig({
    SMTP_HOST: 'smtp.gmail.com',
    SMTP_PORT: '465',
    SMTP_SECURE: 'true',
    SMTP_USER: 'awsclub.organizer@gmail.com',
    SMTP_PASS: 'abcd efgh ijkl mnop',
    SMTP_FROM: '"AWS Digital Treasure Hunt <your-verified-sender@gmail.com>"',
  });
  assert.equal(gmailCfg.pass, 'abcdefghijklmnop');
  assert.equal(gmailCfg.from, 'AWS Digital Treasure Hunt <awsclub.organizer@gmail.com>');

  const startupMeta = validateStartupConfiguration({
    isProd: true,
    sessionSecret: 'x'.repeat(64),
    adminSeed: { password: 'VeryStrongAdminPassword!1' },
    databaseUrl: 'postgresql://postgres.projref:Pass@aws-0-ap-south-1.pooler.supabase.com:5432/postgres',
    pgSsl: true,
    cookieSecure: true,
    smtp: gmailCfg,
    emailApi: { brevoApiKey: 'brevo-fallback-key' },
    sms: { provider: 'messagecentral', messageCentral: { customerId: 'C-1', authToken: 'tok' } },
  });
  assert.equal(startupMeta.ok, true);
  assert.equal(
    startupMeta.emailProvider,
    'BREVO_HTTP_API (HTTPS 443 primary) + SMTP (smtp.gmail.com:465) fallback'
  );

  // 2. Exact classification of EAUTH, ETIMEDOUT, TLS, ECONNREFUSED, and invalid MAIL FROM
  const authErr = Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535 });
  assert.equal(classifySmtpError(authErr, gmailCfg).code, 'SMTP_AUTH_FAILED');

  const timeoutErr = Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT', command: 'CONN' });
  const timeoutMapped = classifySmtpError(timeoutErr, gmailCfg);
  assert.equal(timeoutMapped.code, 'SMTP_CONNECTION_TIMEOUT');
  assert.equal(timeoutMapped.status, 504);

  const tlsErr = Object.assign(new Error('wrong version number'), { code: 'ESOCKET' });
  assert.equal(classifySmtpError(tlsErr, gmailCfg).code, 'SMTP_TLS_ERROR');

  const refusedErr = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  assert.equal(classifySmtpError(refusedErr, gmailCfg).code, 'SMTP_CONNECTION_FAILED');

  const senderErr = Object.assign(new Error('Sender address rejected'), {
    code: 'EENVELOPE',
    responseCode: 553,
    command: 'MAIL FROM',
  });
  assert.equal(classifySmtpError(senderErr, gmailCfg).code, 'SMTP_SENDER_REJECTED');

  // 3. Safe verifySmtpConnection diagnostics propagate classified failure without exposing pass
  await assert.rejects(
    () =>
      verifySmtpConnection({
        smtpConfig: gmailCfg,
        transporter: { verify: async () => { throw timeoutErr; } },
      }),
    (err) => err.status === 504 && err.code === 'SMTP_CONNECTION_TIMEOUT' && !err.message.includes('abcdefghijklmnop')
  );

  // 4. Fallback to Brevo HTTPS API (Port 443) when SMTP times out (e.g. Render Free blocking port 465/587)
  const fallbackResult = await sendVerificationEmail({
    toEmail: 'student@uni.edu',
    fullName: 'Cloud Student',
    participantCode: 'CLD-100',
    verificationUrl: 'https://hunt.example/verify-email?token=abc',
    verificationCode: '654321',
    smtpConfig: gmailCfg,
    emailApiConfig: { brevoApiKey: 'brevo-key-443' },
    transporter: {
      sendMail: async () => {
        throw timeoutErr;
      },
    },
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.brevo.com/v3/smtp/email');
      assert.equal(init.headers['api-key'], 'brevo-key-443');
      return { ok: true, status: 201 };
    },
  });
  assert.equal(fallbackResult.deliveredVia, 'brevo-api');
});

test('Registration and Email OTP resend handle SMTP auth/timeout failures gracefully without leaving partial records or wasting SMS', async () => {
  const errLogs = [];
  const warnLogs = [];
  const origErr = console.error;
  const origWarn = console.warn;
  console.error = (...args) => errLogs.push(args.join(' '));
  console.warn = (...args) => warnLogs.push(args.join(' '));

  // Ensure config.emailApi has no fallback during failure tests
  const prevBrevo = config.emailApi.brevoApiKey;
  const prevResend = config.emailApi.resendApiKey;
  config.emailApi.brevoApiKey = '';
  config.emailApi.resendApiKey = '';

  const baseBody = {
    fullName: 'Gmail Test Student',
    email: 'gmail.student@college.edu',
    mobileNumber: '+919876501234',
    collegeName: 'AWS Engineering College',
    department: 'CSE',
    academicYear: '3rd Year',
    collegeRollNumber: '22CS900',
    password: 'StrongPassword!123',
  };

  // 1. SMTP EAUTH failure during /register rolls back row & does not invoke SMS
  let smsCallCount = 0;
  const dbAuthFail = createDatabase(':memory:');
  const appAuthFail = createApp({
    db: dbAuthFail,
    emailTransporter: {
      sendMail: async () => {
        throw Object.assign(new Error('535-5.7.8 Username and Password not accepted'), {
          code: 'EAUTH',
          responseCode: 535,
        });
      },
    },
    smsFetchImpl: async () => {
      smsCallCount += 1;
      return { ok: true, status: 200, json: async () => ({ data: { verificationId: 'vid-unused' } }) };
    },
  });

  // 2. SMTP ETIMEDOUT failure during /register rolls back row with 504 SMTP_CONNECTION_TIMEOUT
  const dbTimeout = createDatabase(':memory:');
  const appTimeout = createApp({
    db: dbTimeout,
    emailTransporter: {
      sendMail: async () => {
        throw Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT', command: 'CONN' });
      },
    },
    smsFetchImpl: async () => {
      smsCallCount += 1;
      return { ok: true, status: 200, json: async () => ({ data: { verificationId: 'vid-unused' } }) };
    },
  });

  // 3. Successful SMTP registration -> failed resend leaves OTP valid -> successful resend verifies cleanly
  let mailAttempt = 0;
  const sentEmails = [];
  const dbSuccess = createDatabase(':memory:');
  const prevCooldown = config.otpResendCooldownMs;
  config.otpResendCooldownMs = 0;

  const appSuccess = createApp({
    db: dbSuccess,
    onOtpDispatched: (evt) => {
      if (evt.channel === 'EMAIL') sentEmails.push(evt.code);
    },
    emailTransporter: {
      sendMail: async (mail) => {
        mailAttempt += 1;
        if (mailAttempt === 2) {
          throw Object.assign(new Error('Connection timeout on resend'), { code: 'ETIMEDOUT', command: 'CONN' });
        }
        return { messageId: `<msg-${mailAttempt}@gmail.com>`, accepted: [mail.to] };
      },
    },
    smsFetchImpl: async (url) => {
      if (String(url).includes('/verification/v3/send')) {
        return { ok: true, status: 200, json: async () => ({ responseCode: 200, data: { verificationId: 'mc-vid-1' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ responseCode: 200, data: { verificationStatus: 'VERIFICATION_COMPLETED' } }) };
    },
  });

  try {
    await appAuthFail.ready;
    const regAuthErr = await dispatchJson(appAuthFail, {
      method: 'POST',
      path: '/api/auth/register',
      body: baseBody,
    });
    assert.equal(regAuthErr.status, 502);
    assert.equal(regAuthErr.data.error, 'SMTP_AUTH_FAILED');
    assert.equal((await dbAuthFail.get('SELECT COUNT(*) AS cnt FROM participants')).cnt, 0);
    assert.equal(smsCallCount, 0);

    await appTimeout.ready;
    const regTimeout = await dispatchJson(appTimeout, {
      method: 'POST',
      path: '/api/auth/register',
      body: baseBody,
    });
    assert.equal(regTimeout.status, 504);
    assert.equal(regTimeout.data.error, 'SMTP_CONNECTION_TIMEOUT');
    assert.equal((await dbTimeout.get('SELECT COUNT(*) AS cnt FROM participants')).cnt, 0);
    assert.equal(smsCallCount, 0);

    await appSuccess.ready;
    const regOk = await dispatchJson(appSuccess, {
      method: 'POST',
      path: '/api/auth/register',
      body: baseBody,
    });
    assert.equal(regOk.status, 201);
    const firstCode = sentEmails[0];
    assert.match(firstCode, /^\d{6}$/);

    // Attempt 2 on transporter fails with ETIMEDOUT -> resend returns 504, does not overwrite firstCode or increment resend count
    const resendFail = await dispatchJson(appSuccess, {
      method: 'POST',
      path: '/api/auth/resend-verification',
      body: { email: baseBody.email },
    });
    assert.equal(resendFail.status, 504);
    assert.equal(resendFail.data.error, 'SMTP_CONNECTION_TIMEOUT');
    const rowAfterFailedResend = await dbSuccess.get(
      'SELECT email_verified, email_otp_resend_count FROM participants WHERE normalized_email = ?',
      baseBody.email
    );
    assert.equal(rowAfterFailedResend.email_verified, 0);
    assert.equal(rowAfterFailedResend.email_otp_resend_count, 0);

    // Attempt 3 succeeds -> new OTP issued and verified cleanly
    const resendOk = await dispatchJson(appSuccess, {
      method: 'POST',
      path: '/api/auth/resend-verification',
      body: { email: baseBody.email },
    });
    assert.equal(resendOk.status, 200);
    assert.equal(resendOk.data.sent, true);
    const latestCode = sentEmails[sentEmails.length - 1];
    assert.match(latestCode, /^\d{6}$/);

    const verifyOk = await dispatchJson(appSuccess, {
      method: 'POST',
      path: '/api/auth/verify-email',
      body: { email: baseBody.email, code: latestCode },
    });
    assert.equal(verifyOk.status, 200);
    assert.equal(verifyOk.data.emailVerified, true);

    // Ensure logs never expose student email or OTP codes
    const combinedErrLogs = errLogs.join('\n');
    assert.equal(combinedErrLogs.includes(baseBody.email), false);
    assert.equal(combinedErrLogs.includes(firstCode), false);
    assert.equal(combinedErrLogs.includes(latestCode), false);
  } finally {
    console.error = origErr;
    console.warn = origWarn;
    config.emailApi.brevoApiKey = prevBrevo;
    config.emailApi.resendApiKey = prevResend;
    config.otpResendCooldownMs = prevCooldown;
    appAuthFail.examEventsHub?.closeAll();
    appTimeout.examEventsHub?.closeAll();
    appSuccess.examEventsHub?.closeAll();
    dbAuthFail.close();
    dbTimeout.close();
    dbSuccess.close();
  }
});

test('Brevo HTTPS API works directly when BREVO_API_KEY is set alongside Render SMTP defaults, targets participant email only, and logs errors safely', async () => {
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => logs.push(args.join(' '));

  const prevBrevo = config.emailApi.brevoApiKey;
  const prevSender = config.emailApi.senderFrom;
  const prevProvider = config.emailApi.provider;

  try {
    // 1. Direct Brevo API call even when SMTP_HOST=smtp.gmail.com is configured in env
    let calledUrl = '';
    let calledHeaders = null;
    let calledBody = null;

    const directRes = await sendVerificationEmail({
      toEmail: 'participant.one@university.edu',
      fullName: 'Participant One',
      participantCode: 'CLD-777',
      verificationUrl: 'https://hunt.example/verify?token=tok777',
      verificationCode: '777888',
      smtpConfig: {
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        user: 'organizer@gmail.com',
        pass: '',
        from: 'AWS Digital Treasure Hunt <organizer@gmail.com>',
      },
      emailApiConfig: {
        provider: '',
        brevoApiKey: 'xkeysib-secret-test-key',
      },
      fetchImpl: async (url, init) => {
        calledUrl = url;
        calledHeaders = init.headers;
        calledBody = JSON.parse(init.body);
        return {
          ok: true,
          status: 201,
          json: async () => ({ messageId: '<brevo-msg-1@smtp-relay.mailin.fr>' }),
        };
      },
    });

    assert.equal(directRes.deliveredVia, 'brevo-api');
    assert.equal(calledUrl, 'https://api.brevo.com/v3/smtp/email');
    assert.equal(calledHeaders['api-key'], 'xkeysib-secret-test-key');
    assert.equal(calledHeaders['Content-Type'], 'application/json');
    assert.deepEqual(calledBody.sender, {
      name: 'AWS Digital Treasure Hunt',
      email: 'organizer@gmail.com',
    });
    assert.deepEqual(calledBody.to, [
      { email: 'participant.one@university.edu', name: 'Participant One' },
    ]);
    assert.notEqual(calledBody.to[0].email, 'organizer@gmail.com');

    // 2. Brevo HTTP 400 unverified sender & HTTP 401 auth errors map cleanly without leaking API key or OTP
    await assert.rejects(
      () =>
        sendVerificationEmail({
          toEmail: 'participant.one@university.edu',
          fullName: 'Participant One',
          participantCode: 'CLD-777',
          verificationUrl: 'https://hunt.example/verify?token=tok777',
          verificationCode: '777888',
          smtpConfig: { host: 'smtp.gmail.com', from: 'unverified@example.edu' },
          emailApiConfig: { brevoApiKey: 'xkeysib-secret-test-key' },
          fetchImpl: async () => ({
            ok: false,
            status: 400,
            json: async () => ({ code: 'invalid_parameter', message: 'sender is not valid' }),
          }),
        }),
      (err) => err.status === 502 && err.code === 'BREVO_SENDER_REJECTED'
    );

    await assert.rejects(
      () =>
        sendVerificationEmail({
          toEmail: 'participant.one@university.edu',
          fullName: 'Participant One',
          participantCode: 'CLD-777',
          verificationUrl: 'https://hunt.example/verify?token=tok777',
          verificationCode: '777888',
          smtpConfig: { host: '', from: 'verified@gmail.com' },
          emailApiConfig: { brevoApiKey: 'xkeysib-bad-key' },
          fetchImpl: async () => ({
            ok: false,
            status: 401,
            json: async () => ({ code: 'unauthorized', message: 'Key not found' }),
          }),
        }),
      (err) => err.status === 502 && err.code === 'BREVO_AUTH_FAILED'
    );

    // 3. End-to-end /api/auth/register via config.emailApi.brevoApiKey (mocked SMS too, zero real SMS)
    config.emailApi.brevoApiKey = 'xkeysib-e2e-brevo-key';
    config.emailApi.senderFrom = 'AWS Digital Treasure Hunt <verified-sender@gmail.com>';
    config.emailApi.provider = '';

    const db = createDatabase(':memory:');
    const app = createApp({
      db,
      emailFetchImpl: async (url, init) => {
        const parsedPayload = JSON.parse(init.body);
        assert.equal(url, 'https://api.brevo.com/v3/smtp/email');
        assert.equal(parsedPayload.to[0].email, 'real.student@college.edu');
        assert.equal(parsedPayload.sender.email, 'verified-sender@gmail.com');
        return {
          ok: true,
          status: 201,
          json: async () => ({ messageId: '<e2e-msg@brevo>' }),
        };
      },
      smsFetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ responseCode: 200, data: { verificationId: 'mock-mc-vid' } }),
      }),
    });

    try {
      await app.ready;
      const regRes = await dispatchJson(app, {
        method: 'POST',
        path: '/api/auth/register',
        body: {
          fullName: 'Brevo Verified Student',
          email: 'real.student@college.edu',
          mobileNumber: '+919876540001',
          collegeName: 'Cloud Academy',
          department: 'CSE',
          academicYear: '3rd Year',
          collegeRollNumber: '22BRV01',
          password: 'StudentPassword!2026',
        },
      });
      assert.equal(regRes.status, 201);
      assert.equal(regRes.data.registered, true);
      assert.equal(regRes.data.participant.email, 'real.student@college.edu');
    } finally {
      app.examEventsHub?.closeAll();
      db.close();
    }

    const joinedLogs = logs.join('\n');
    assert.ok(joinedLogs.includes('[EMAIL_BREVO_SENT]'));
    assert.ok(joinedLogs.includes('[EMAIL_BREVO_ERROR]'));
    assert.equal(joinedLogs.includes('xkeysib-secret-test-key'), false);
    assert.equal(joinedLogs.includes('xkeysib-bad-key'), false);
    assert.equal(joinedLogs.includes('xkeysib-e2e-brevo-key'), false);
    assert.equal(joinedLogs.includes('777888'), false);
    assert.equal(joinedLogs.includes('participant.one@university.edu'), false);
    assert.equal(joinedLogs.includes('real.student@college.edu'), false);
  } finally {
    console.log = origLog;
    console.error = origErr;
    config.emailApi.brevoApiKey = prevBrevo;
    config.emailApi.senderFrom = prevSender;
    config.emailApi.provider = prevProvider;
  }
});
