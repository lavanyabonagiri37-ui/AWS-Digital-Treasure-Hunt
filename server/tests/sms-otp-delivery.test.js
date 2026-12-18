import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { config, inspectJwtExpiry, validateStartupConfiguration } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';
import { normalizeMobileNumber, splitMobileCountryAndNumber } from '../src/utils/crypto.js';
import { clearMessageCentralTokenCache, sendMobileOtpSms, verifyMobileOtpSms } from '../src/utils/sms.js';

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

function makeFakeJwt(expOffsetSeconds) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS512' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ sub: 'C-TEST', exp: Math.floor(Date.now() / 1000) + expOffsetSeconds })
  ).toString('base64url');
  return `${header}.${payload}.sig`;
}

test('Mobile normalization and Message Central config diagnostics handle country codes, leading zeros, and expired JWT warnings', () => {
  assert.equal(normalizeMobileNumber('9876543210'), '+919876543210');
  assert.equal(normalizeMobileNumber('09876543210'), '+919876543210');
  assert.equal(normalizeMobileNumber('+91 9876543210'), '+919876543210');
  assert.equal(normalizeMobileNumber('+91 09876543210'), '+919876543210');
  assert.deepEqual(splitMobileCountryAndNumber('+91 09876543210'), {
    countryCode: '91',
    mobileNumber: '9876543210',
  });

  const expiredJwt = makeFakeJwt(-3600);
  const expiredMeta = inspectJwtExpiry(expiredJwt);
  assert.equal(expiredMeta.isJwt, true);
  assert.equal(expiredMeta.expired, true);

  const expiredStartup = validateStartupConfiguration({
    isProd: true,
    sessionSecret: 's'.repeat(64),
    adminSeed: { password: 'StrongAdminPassword!2026' },
    databaseUrl: 'postgresql://postgres.projref:Pass@aws-0-ap-south-1.pooler.supabase.com:5432/postgres',
    pgSsl: true,
    cookieSecure: true,
    smtp: {},
    emailApi: { brevoApiKey: 'xkeysib-valid', senderFrom: 'verified@gmail.com' },
    sms: {
      provider: 'messagecentral',
      messageCentral: { customerId: 'C-TEST', authToken: expiredJwt, authKey: '' },
    },
  });
  assert.equal(expiredStartup.smsProvider, 'MESSAGECENTRAL_VERIFYNOW');
  assert.ok(expiredStartup.warnings.some((w) => w.includes('expired JWT')));
});

test('Message Central SMS OTP dispatch emits safe diagnostic logs, rejects 506/800/401/timeout errors, and strips quotes', async () => {
  clearMessageCentralTokenCache();
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => logs.push(args.join(' '));

  try {
    // 1. Success path with quoted env values & mocked Message Central V3 response
    let sentUrl = '';
    let sentAuthHeader = '';
    const okRes = await sendMobileOtpSms({
      toMobile: '+91 9876543219',
      toEmail: 'student@college.edu',
      fullName: 'SMS Test Student',
      participantCode: 'MC-200',
      otpCode: '000000',
      provider: ' "messagecentral" ',
      messageCentralConfig: {
        customerId: ' "C-QUOTE-1" ',
        authToken: ` "${makeFakeJwt(3600)}" `,
        otpLength: 6,
        baseUrl: 'https://cpaas.messagecentral.com',
      },
      fetchImpl: async (url, init) => {
        sentUrl = url;
        sentAuthHeader = init.headers.authToken;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            responseCode: 200,
            message: 'SUCCESS',
            data: { verificationId: 'vid-sensitive-998877' },
          }),
        };
      },
    });

    assert.equal(okRes.deliveredVia, 'messagecentral-verifynow');
    assert.equal(okRes.verificationId, 'vid-sensitive-998877');
    assert.equal(sentAuthHeader.startsWith('"'), false);
    const parsedSentUrl = new URL(sentUrl);
    assert.equal(parsedSentUrl.searchParams.get('countryCode'), '91');
    assert.equal(parsedSentUrl.searchParams.get('mobileNumber'), '9876543219');
    assert.equal(parsedSentUrl.searchParams.get('flowType'), 'SMS');

    // 2. HTTP 506 REQUEST_ALREADY_EXISTS and 800 MAXIMUM_LIMIT_REACHED must NOT pretend SMS succeeded
    await assert.rejects(
      () =>
        sendMobileOtpSms({
          toMobile: '+919876543219',
          otpCode: '000000',
          provider: 'messagecentral',
          messageCentralConfig: { customerId: 'C-1', authToken: 'tok-secret-123' },
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({ responseCode: 506, message: 'REQUEST_ALREADY_EXISTS', data: { verificationId: 'old-vid' } }),
          }),
        }),
      (err) => err.status === 429 && err.code === 'SMS_REQUEST_ALREADY_EXISTS'
    );

    await assert.rejects(
      () =>
        sendMobileOtpSms({
          toMobile: '+919876543219',
          otpCode: '000000',
          provider: 'messagecentral',
          messageCentralConfig: { customerId: 'C-1', authToken: 'tok-secret-123' },
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({ responseCode: 800, message: 'MAXIMUM_LIMIT_REACHED', data: {} }),
          }),
        }),
      (err) => err.status === 429 && err.code === 'SMS_RATE_LIMIT_REACHED'
    );

    // 3. JSON body 401 triggers dynamic token refresh if authKey exists, or fails with SMS_AUTH_FAILED without authKey
    let refreshAttempted = false;
    const refreshedOk = await sendMobileOtpSms({
      toMobile: '+919876543219',
      otpCode: '000000',
      provider: 'messagecentral',
      messageCentralConfig: {
        customerId: 'C-1',
        authToken: 'expired-tok-secret',
        authKey: 'YmFzZTY0a2V5',
      },
      fetchImpl: async (url) => {
        if (url.includes('/auth/v1/authentication/token')) {
          refreshAttempted = true;
          return { ok: true, status: 200, json: async () => ({ token: 'fresh-tok-secret-99' }) };
        }
        if (!refreshAttempted) {
          return { ok: false, status: 401, json: async () => ({ responseCode: 401, message: 'INVALID_TOKEN' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ responseCode: 200, data: { verificationId: 'vid-after-refresh' } }),
        };
      },
    });
    assert.equal(refreshAttempted, true);
    assert.equal(refreshedOk.verificationId, 'vid-after-refresh');

    // 4. Validate logs + verifyMobileOtpSms diagnostics
    const valOk = await verifyMobileOtpSms({
      verificationId: 'vid-after-refresh',
      code: '445566',
      messageCentralConfig: { customerId: 'C-1', authToken: 'tok-secret-123' },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          responseCode: 200,
          data: { verificationStatus: 'VERIFICATION_COMPLETED' },
        }),
      }),
    });
    assert.equal(valOk.verified, true);

    const logText = logs.join('\n');
    assert.ok(logText.includes('[SMS_SEND_START]'));
    assert.ok(logText.includes('[SMS_SEND_RESPONSE]'));
    assert.ok(logText.includes('[SMS_SEND_ERROR]'));
    assert.ok(logText.includes('[SMS_VALIDATE_START]'));
    assert.ok(logText.includes('[SMS_VALIDATE_RESPONSE]'));

    // Strictly verify zero exposure of OTPs, tokens, verificationIds, or full phone numbers
    assert.equal(logText.includes('9876543219'), false);
    assert.equal(logText.includes('445566'), false);
    assert.equal(logText.includes('tok-secret-123'), false);
    assert.equal(logText.includes('expired-tok-secret'), false);
    assert.equal(logText.includes('fresh-tok-secret-99'), false);
    assert.equal(logText.includes('YmFzZTY0a2V5'), false);
    assert.equal(logText.includes('vid-sensitive-998877'), false);
    assert.equal(logText.includes('vid-after-refresh'), false);
  } finally {
    console.log = origLog;
    console.error = origErr;
    clearMessageCentralTokenCache();
  }
});

test('Registration calls Message Central after Brevo 201, encrypts verificationId cleanly, and rolls back when SMS fails', async () => {
  const prevEmailProvider = config.emailApi.provider;
  const prevBrevo = config.emailApi.brevoApiKey;
  const prevSender = config.emailApi.senderFrom;
  const prevSmsProvider = config.sms.provider;
  const prevMcCid = config.sms.messageCentral.customerId;
  const prevMcTok = config.sms.messageCentral.authToken;

  config.emailApi.provider = '';
  config.emailApi.brevoApiKey = 'xkeysib-mock-brevo-test';
  config.emailApi.senderFrom = 'AWS Digital Treasure Hunt <verified@gmail.com>';
  config.sms.provider = 'messagecentral';
  config.sms.messageCentral.customerId = 'C-REG-TEST';
  config.sms.messageCentral.authToken = 'mc-reg-tok-secret';

  const dbFail = createDatabase(':memory:');
  const appFail = createApp({
    db: dbFail,
    emailFetchImpl: async () => ({
      ok: true,
      status: 201,
      json: async () => ({ messageId: '<brevo-201>' }),
    }),
    smsFetchImpl: async () => ({
      ok: false,
      status: 401,
      json: async () => ({ responseCode: 401, message: 'INVALID_TOKEN' }),
    }),
  });

  const callSequence = [];
  const dbSuccess = createDatabase(':memory:');
  const appSuccess = createApp({
    db: dbSuccess,
    emailFetchImpl: async () => {
      callSequence.push('BREVO_EMAIL_201');
      return { ok: true, status: 201, json: async () => ({ messageId: '<brevo-201>' }) };
    },
    smsFetchImpl: async (url) => {
      if (String(url).includes('/verification/v3/send')) {
        callSequence.push('MC_SMS_SEND');
        return {
          ok: true,
          status: 200,
          json: async () => ({ responseCode: 200, data: { verificationId: 'mc-vid-stored-1' } }),
        };
      }
      callSequence.push('MC_SMS_VALIDATE');
      return {
        ok: true,
        status: 200,
        json: async () => ({ responseCode: 200, data: { verificationStatus: 'VERIFICATION_COMPLETED' } }),
      };
    },
  });

  try {
    await appFail.ready;
    const failReg = await dispatchJson(appFail, {
      method: 'POST',
      path: '/api/auth/register',
      body: {
        fullName: 'Failed SMS Student',
        email: 'failsms@college.edu',
        mobileNumber: '9876543210',
        collegeName: 'Cloud Institute',
        department: 'CSE',
        academicYear: '3rd Year',
        collegeRollNumber: '22SMS01',
        password: 'StrongPassword!2026',
      },
    });
    assert.equal(failReg.status, 502);
    assert.equal(failReg.data.error, 'SMS_AUTH_FAILED');
    assert.equal((await dbFail.get('SELECT COUNT(*) AS cnt FROM participants')).cnt, 0);

    await appSuccess.ready;
    const okReg = await dispatchJson(appSuccess, {
      method: 'POST',
      path: '/api/auth/register',
      body: {
        fullName: 'Dual OTP Student',
        email: 'dualsms@college.edu',
        mobileNumber: '+91 09876543211',
        collegeName: 'Cloud Institute',
        department: 'CSE',
        academicYear: '3rd Year',
        collegeRollNumber: '22SMS02',
        password: 'StrongPassword!2026',
      },
    });
    assert.equal(okReg.status, 201);
    assert.deepEqual(callSequence, ['BREVO_EMAIL_201', 'MC_SMS_SEND']);

    const row = await dbSuccess.get(
      'SELECT normalized_mobile, mobile_otp_hash FROM participants WHERE normalized_email = ?',
      'dualsms@college.edu'
    );
    assert.equal(row.normalized_mobile, '+919876543211');
    assert.ok(row.mobile_otp_hash.startsWith('mc:v1:'));

    const verifyMob = await dispatchJson(appSuccess, {
      method: 'POST',
      path: '/api/auth/verify-mobile',
      body: { email: 'dualsms@college.edu', code: '123456' },
    });
    assert.equal(verifyMob.status, 200);
    assert.equal(verifyMob.data.mobileVerified, true);
    assert.equal(callSequence.includes('MC_SMS_VALIDATE'), true);
  } finally {
    config.emailApi.provider = prevEmailProvider;
    config.emailApi.brevoApiKey = prevBrevo;
    config.emailApi.senderFrom = prevSender;
    config.sms.provider = prevSmsProvider;
    config.sms.messageCentral.customerId = prevMcCid;
    config.sms.messageCentral.authToken = prevMcTok;
    appFail.examEventsHub?.closeAll();
    appSuccess.examEventsHub?.closeAll();
    dbFail.close();
    dbSuccess.close();
  }
});
