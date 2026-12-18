import assert from 'node:assert/strict';
import fs from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { config, validateStartupConfiguration } from '../src/config.js';
import { convertSqlPlaceholdersToPostgres, createDatabase } from '../src/db/database.js';
import { initializeSchema } from '../src/db/schema.js';
import { hashPassword } from '../src/utils/crypto.js';
import { sendVerificationEmail } from '../src/utils/email.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..');

function dispatchToExpress(app, { method = 'GET', path: reqPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.method = method;
    req.url = reqPath;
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
      const rawText = Buffer.concat(chunks).toString('utf8');
      const contentType = String(res.getHeader('content-type') || '');
      let data = rawText;
      if (contentType.includes('application/json') && rawText) {
        try {
          data = JSON.parse(rawText);
        } catch {
          // keep text
        }
      }
      const setCookieHeader = res.getHeader('set-cookie');
      const setCookies = Array.isArray(setCookieHeader)
        ? setCookieHeader
        : setCookieHeader
          ? [String(setCookieHeader)]
          : [];
      resolve({ status: res.statusCode, data, setCookies });
      return origEnd(chunk, encoding, cb);
    };

    res.on('error', reject);
    app(req, res);

    queueMicrotask(() => {
      if (rawBody) req.push(rawBody);
      req.push(null);
    });
  });
}

class CookieClient {
  constructor(app) {
    this.app = app;
    this.cookies = new Map();
  }

  async request(reqPath, { method = 'GET', body, headers = {} } = {}) {
    const reqHeaders = { ...headers };
    if (this.cookies.size > 0) {
      reqHeaders.Cookie = Array.from(this.cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    }
    const res = await dispatchToExpress(this.app, {
      method,
      path: reqPath,
      headers: reqHeaders,
      body,
    });
    for (const rawCookie of res.setCookies) {
      const [pair] = rawCookie.split(';');
      const eqIdx = pair.indexOf('=');
      if (eqIdx > 0) {
        const name = pair.slice(0, eqIdx).trim();
        const val = pair.slice(eqIdx + 1).trim();
        if (!val) this.cookies.delete(name);
        else this.cookies.set(name, val);
      }
    }
    return { status: res.status, data: res.data };
  }
}

async function setupEnv() {
  const db = createDatabase(':memory:');
  const otpStore = new Map();
  const app = createApp({
    db,
    onOtpDispatched: ({ channel, toEmail, code }) => {
      const prev = otpStore.get(toEmail) || {};
      if (channel === 'EMAIL') prev.emailOtp = code;
      otpStore.set(toEmail, prev);
    },
  });
  app._otpStore = otpStore;

  const admin = new CookieClient(app);
  const login = await admin.request('/api/admin/login', {
    method: 'POST',
    body: { username: config.adminSeed.username, password: config.adminSeed.password },
  });
  assert.equal(login.status, 200);
  const startExam = await admin.request('/api/admin/exam/start', { method: 'POST' });
  assert.equal(startExam.status, 200);

  return {
    db,
    app,
    admin,
    otpStore,
    close: () => {
      app.examEventsHub?.closeAll();
      db.close();
    },
  };
}

test('One-Person-One-Registration: Email OTP, duplicate mobile/college+roll prevention, DB UNIQUE constraints, Admin detections & zero secret leaks', async () => {
  const capturedLogs = [];
  const origLog = console.log;
  console.log = (...args) => capturedLogs.push(args.join(' '));

  const env = await setupEnv();
  try {
    // Verify frontend code does NOT contain devVerificationPreview or verification secrets
    const landingSrc = fs.readFileSync(path.join(ROOT_DIR, 'client/src/pages/LandingAuthPage.jsx'), 'utf8');
    assert.equal(landingSrc.includes('devVerificationPreview'), false);

    const s1 = new CookieClient(env.app);
    const reg1 = await s1.request('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'Ananya Rao',
        email: 'ananya.rao@college.edu',
        mobileNumber: '9876543210',
        collegeName: 'St. Xavier Cloud Institute',
        department: 'Computer Science',
        academicYear: '3rd Year',
        collegeRollNumber: '22CS-045',
        participantCode: 'REG-101',
        password: 'StrongPassword!2026',
      },
    });
    assert.equal(reg1.status, 201);
    assert.equal(reg1.data.requiresEmailVerification, true);
    assert.equal(reg1.data.requiresMobileVerification, undefined);
    assert.equal(reg1.data.devVerificationPreview, undefined);
    assert.equal(JSON.stringify(reg1.data).includes('9876543210'), false, 'Response should mask mobile number');

    // /api/auth/dev-email-preview must not expose secrets
    const previewRes = await s1.request('/api/auth/dev-email-preview?email=ananya.rao@college.edu');
    assert.equal(previewRes.status, 404);

    // Removed SMS endpoints return 404
    assert.equal(
      (await s1.request('/api/auth/verify-mobile', { method: 'POST', body: { email: 'ananya.rao@college.edu', code: '123456' } })).status,
      404
    );
    assert.equal(
      (await s1.request('/api/auth/resend-mobile-otp', { method: 'POST', body: { email: 'ananya.rao@college.edu' } })).status,
      404
    );

    const otps = env.otpStore.get('ananya.rao@college.edu');
    assert.ok(/^\d{6}$/.test(otps.emailOtp));

    // Verify OTP never leaked to console.log
    const joinedLogs = capturedLogs.join('\n');
    assert.equal(joinedLogs.includes(otps.emailOtp), false, 'Email OTP must never appear in logs');

    // Cannot log in before verifying Email OTP
    const preLogin = await s1.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'ananya.rao@college.edu', password: 'StrongPassword!2026' },
    });
    assert.equal(preLogin.status, 403);
    assert.equal(preLogin.data.error, 'EMAIL_NOT_VERIFIED');

    // Wrong OTP rejected cleanly and increments attempts
    const badEmailOtp = await s1.request('/api/auth/verify-email', {
      method: 'POST',
      body: { email: 'ananya.rao@college.edu', code: otps.emailOtp === '000000' ? '111111' : '000000' },
    });
    assert.equal(badEmailOtp.status, 400);

    // Verify Email OTP activates login directly (Email OTP only)
    const vEmail = await s1.request('/api/auth/verify-email', {
      method: 'POST',
      body: { email: 'ananya.rao@college.edu', code: otps.emailOtp },
    });
    assert.equal(vEmail.status, 200);
    assert.equal(vEmail.data.emailVerified, true);
    assert.equal(vEmail.data.fullyVerified, true);

    const loginOk = await s1.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'ananya.rao@college.edu', password: 'StrongPassword!2026' },
    });
    assert.equal(loginOk.status, 200);
    assert.equal(loginOk.data.participant.department, 'Computer Science');
    assert.equal(loginOk.data.participant.academicYear, '3rd Year');
    assert.equal(loginOk.data.participant.collegeRollNumber, '22CS-045');

    // 1. Different email, SAME mobile number (formatting/country-code variation) -> 409 DUPLICATE_MOBILE
    const sDupMobile = new CookieClient(env.app);
    const dupMobRes = await sDupMobile.request('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'Ananya Second Email',
        email: 'ananya.alt@gmail.com',
        mobileNumber: '+91 98765-43210',
        collegeName: 'St. Xavier Cloud Institute',
        department: 'Computer Science',
        academicYear: '3rd Year',
        collegeRollNumber: '22CS999',
        participantCode: 'REG-102',
        password: 'StrongPassword!2026',
      },
    });
    assert.equal(dupMobRes.status, 409);
    assert.equal(dupMobRes.data.error, 'DUPLICATE_MOBILE');

    // 2. Different email & different mobile, SAME college + roll number (spacing/punctuation/case trick) -> 409 DUPLICATE_COLLEGE_ROLL
    const sDupRoll = new CookieClient(env.app);
    const dupRollRes = await sDupRoll.request('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'Ananya Third Email',
        email: 'ananya.third@outlook.com',
        mobileNumber: '9123456789',
        collegeName: 'st xavier  cloud institute',
        department: 'Computer Science',
        academicYear: '3rd Year',
        collegeRollNumber: '22cs045',
        participantCode: 'REG-103',
        password: 'StrongPassword!2026',
      },
    });
    assert.equal(dupRollRes.status, 409);
    assert.equal(dupRollRes.data.error, 'DUPLICATE_COLLEGE_ROLL');

    // 3. Direct DB insert bypassing API triggers SQLite UNIQUE constraint
    assert.throws(() => {
      env.db.prepare(`
        INSERT INTO participants (
          full_name, email, normalized_email, mobile_number, normalized_mobile,
          college_name, normalized_college_name, college_roll_number, normalized_roll_number,
          participant_code, password_hash, created_at, updated_at
        ) VALUES ('Direct Bypass', 'bypass@uni.edu', 'bypass@uni.edu', '09876543210', '+919876543210',
          'Other College', 'other college', 'ROLL1', 'ROLL1', 'BYP-1', 'hash', 1, 1)
      `).run();
    }, /UNIQUE constraint failed/);

    assert.throws(() => {
      env.db.prepare(`
        INSERT INTO participants (
          full_name, email, normalized_email, mobile_number, normalized_mobile,
          college_name, normalized_college_name, college_roll_number, normalized_roll_number,
          participant_code, password_hash, created_at, updated_at
        ) VALUES ('Direct Bypass 2', 'bypass2@uni.edu', 'bypass2@uni.edu', '9999988888', '+919999988888',
          'St. Xavier Cloud Institute', 'st xavier cloud institute', '22CS045', '22CS045', 'BYP-2', 'hash', 1, 1)
      `).run();
    }, /UNIQUE constraint failed/);

    // 4. Suspicious email alias cluster check (same name + college or gmail+tag) & Admin Duplicate Detection API
    const sAlias = new CookieClient(env.app);
    const aliasRes = await sAlias.request('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'Ananya Rao',
        email: 'ananya.rao+2@college.edu',
        mobileNumber: '9888877777',
        collegeName: 'St. Xavier Cloud Institute',
        department: 'CSE',
        academicYear: '3rd Year',
        collegeRollNumber: '22CS777',
        participantCode: 'REG-104',
        password: 'StrongPassword!2026',
      },
    });
    assert.equal(aliasRes.status, 201);

    // Student cannot read admin duplicate detections
    const forbiddenDup = await s1.request('/api/admin/duplicate-detections');
    assert.equal(forbiddenDup.status, 401);

    const adminDup = await env.admin.request('/api/admin/duplicate-detections');
    assert.equal(adminDup.status, 200);
    assert.equal(adminDup.data.summary.totalBlockedAttempts, 2);
    assert.equal(adminDup.data.summary.byConflictType.mobile, 1);
    assert.equal(adminDup.data.summary.byConflictType.collegeRoll, 1);
    assert.ok(adminDup.data.summary.suspiciousClusterCount >= 1);
    assert.equal(adminDup.data.blockedAttempts[0].matchedParticipantCode, 'REG-101');
  } finally {
    console.log = origLog;
    env.close();
  }
});

test('Concurrent duplicate registrations: only one succeeds and duplicate official exam attempt is prevented', async () => {
  const env = await setupEnv();
  try {
    const c1 = new CookieClient(env.app);
    const c2 = new CookieClient(env.app);
    const c3 = new CookieClient(env.app);

    // Simultaneous registrations sharing the exact same mobile number
    const results = await Promise.all([
      c1.request('/api/auth/register', {
        method: 'POST',
        body: {
          fullName: 'Race User A',
          email: 'racea@college.edu',
          mobileNumber: '9000011111',
          collegeName: 'Cloud Uni',
          department: 'CSE',
          academicYear: '2nd Year',
          collegeRollNumber: '22R001',
          participantCode: 'RACE-1',
          password: 'StrongPassword!2026',
        },
      }),
      c2.request('/api/auth/register', {
        method: 'POST',
        body: {
          fullName: 'Race User B',
          email: 'raceb@college.edu',
          mobileNumber: '+91 90000-11111',
          collegeName: 'Cloud Uni',
          department: 'CSE',
          academicYear: '2nd Year',
          collegeRollNumber: '22R002',
          participantCode: 'RACE-2',
          password: 'StrongPassword!2026',
        },
      }),
      c3.request('/api/auth/register', {
        method: 'POST',
        body: {
          fullName: 'Race User C',
          email: 'racec@college.edu',
          mobileNumber: '09000011111',
          collegeName: 'Cloud Uni',
          department: 'CSE',
          academicYear: '2nd Year',
          collegeRollNumber: '22R003',
          participantCode: 'RACE-3',
          password: 'StrongPassword!2026',
        },
      }),
    ]);

    const created = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409 && r.data.error === 'DUPLICATE_MOBILE');
    assert.equal(created.length, 1);
    assert.equal(conflicts.length, 2);
  } finally {
    env.close();
  }
});

test('Safe SQLite migration preserves legacy verified participants, exam history, and blocks duplicate official exam attempts', async () => {
  // Simulate pre-upgrade SQLite DB (without mobile/department/roll columns) with an existing participant + completed attempt
  const db = new DatabaseSync(':memory:');
  const now = Date.now() - 100_000;
  db.exec(`
    CREATE TABLE participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL,
      normalized_email TEXT NOT NULL UNIQUE,
      college_name TEXT NOT NULL,
      participant_code TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      email_verified INTEGER NOT NULL DEFAULT 0,
      verification_token_hash TEXT,
      verification_code_hash TEXT,
      verification_expires_at INTEGER,
      verified_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE quiz_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      participant_id INTEGER NOT NULL,
      attempt_number INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'IN_PROGRESS',
      is_valid_slot INTEGER NOT NULL DEFAULT 1,
      question_order_json TEXT NOT NULL,
      current_question_index INTEGER NOT NULL DEFAULT 0,
      active_session_id TEXT,
      active_tab_id TEXT,
      last_heartbeat_at INTEGER,
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      total_time_ms INTEGER,
      score INTEGER NOT NULL DEFAULT 0,
      correct_count INTEGER NOT NULL DEFAULT 0,
      incorrect_count INTEGER NOT NULL DEFAULT 0,
      unanswered_count INTEGER NOT NULL DEFAULT 0,
      violation_count INTEGER NOT NULL DEFAULT 0,
      is_flagged INTEGER NOT NULL DEFAULT 0,
      termination_reason TEXT,
      achievement_level TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE participant_answers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      attempt_id INTEGER NOT NULL,
      question_id INTEGER NOT NULL,
      question_index INTEGER NOT NULL,
      option_order_json TEXT NOT NULL,
      selected_original_option TEXT,
      selected_display_index INTEGER,
      is_correct INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'PENDING',
      question_started_at INTEGER NOT NULL,
      question_deadline_at INTEGER NOT NULL,
      answered_at INTEGER,
      time_spent_ms INTEGER
    );
    CREATE TABLE security_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      participant_id INTEGER,
      attempt_id INTEGER,
      event_type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'LOW',
      counts_as_violation INTEGER NOT NULL DEFAULT 0,
      details_json TEXT,
      ip_address TEXT,
      user_agent TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE quiz_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      event_title TEXT NOT NULL DEFAULT 'AWS DIGITAL TREASURE HUNT',
      registration_open INTEGER NOT NULL DEFAULT 1,
      quiz_enabled INTEGER NOT NULL DEFAULT 1,
      quiz_start_at INTEGER,
      quiz_end_at INTEGER,
      max_violations INTEGER NOT NULL DEFAULT 3,
      question_duration_seconds INTEGER NOT NULL DEFAULT 30,
      allow_answer_review INTEGER NOT NULL DEFAULT 0,
      require_email_verification INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      updated_by_admin_id INTEGER
    );
  `);

  db.prepare(`
    INSERT INTO participants (id, full_name, email, normalized_email, college_name, participant_code, password_hash, email_verified, verified_at, created_at, updated_at)
    VALUES (1, 'Legacy Verified User', 'legacy@uni.edu', 'legacy@uni.edu', 'Legacy College', 'LEG-001', ?, 1, ?, ?, ?)
  `).run(hashPassword('LegacyPass!2026'), now, now, now);

  db.prepare(`
    INSERT INTO quiz_attempts (id, participant_id, attempt_number, status, is_valid_slot, question_order_json, current_question_index, started_at, completed_at, score, correct_count, created_at, updated_at)
    VALUES (10, 1, 1, 'COMPLETED', 1, '[1,2]', 2, ?, ?, 80, 8, ?, ?)
  `).run(now, now + 60000, now, now + 60000);

  // Run schema migration & boot app
  initializeSchema(db);
  const app = createApp({ db });
  try {
    // Existing verified participant is preserved with history and can still log in seamlessly
    const legacyClient = new CookieClient(app);
    const loginRes = await legacyClient.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'legacy@uni.edu', password: 'LegacyPass!2026' },
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.data.authenticated, true);
    assert.equal(loginRes.data.participant.participantCode, 'LEG-001');
    assert.equal(loginRes.data.attemptSummary.status, 'COMPLETED');

    const admin = new CookieClient(app);
    await admin.request('/api/admin/login', {
      method: 'POST',
      body: { username: config.adminSeed.username, password: config.adminSeed.password },
    });
    await admin.request('/api/admin/exam/start', { method: 'POST' });

    // Even if another legacy row existed before constraints with same college+roll as an account that already has an official attempt, quizEngine blocks creating a new official attempt
    db.prepare(`
      UPDATE participants
      SET normalized_mobile = '+919777766666', normalized_college_name = 'legacy college', normalized_roll_number = 'LEG001'
      WHERE id = 1
    `).run();

    // Temporarily drop unique indexes to simulate pre-constraint duplicate rows in DB, then test quizEngine block
    db.exec('DROP INDEX idx_unique_participants_mobile; DROP INDEX idx_unique_verified_mobile; DROP INDEX idx_unique_participants_college_roll;');
    db.prepare(`
      INSERT INTO participants (
        id, full_name, email, normalized_email, mobile_number, normalized_mobile,
        college_name, normalized_college_name, department, academic_year,
        college_roll_number, normalized_roll_number, participant_code, password_hash,
        email_verified, mobile_verified, created_at, updated_at
      ) VALUES (2, 'Duplicate Legacy', 'dup.legacy@uni.edu', 'dup.legacy@uni.edu', '9777766666', '+919777766666',
        'Legacy College', 'legacy college', 'CSE', '4th Year', 'LEG001', 'LEG001', 'LEG-DUP', ?, 1, 1, ?, ?)
    `).run(hashPassword('DupPass!2026'), now, now);

    const dupClient = new CookieClient(app);
    const dupLogin = await dupClient.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'dup.legacy@uni.edu', password: 'DupPass!2026' },
    });
    assert.equal(dupLogin.status, 200);

    const attemptStart = await dupClient.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-dup' },
    });
    assert.equal(attemptStart.status, 403);
    assert.equal(attemptStart.data.error, 'DUPLICATE_PARTICIPANT_ATTEMPT');

    // Admin Practice Mode remains isolated & functional
    const pracRes = await admin.request('/api/admin/practice/start', { method: 'POST', body: {} });
    assert.equal(pracRes.status, 201);
  } finally {
    app.examEventsHub?.closeAll();
    db.close();
  }
});

test('Production OTP delivery checks: Email OTP error handling, timeout, non-exposure of secrets, rollback & Render config', async () => {
  const capturedLogs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => capturedLogs.push(args.join(' '));
  console.error = (...args) => capturedLogs.push(args.join(' '));

  try {
    // 1. Email unconfigured fails clearly with 503 SMTP_NOT_CONFIGURED; incomplete SMTP throws 503 SMTP_CONFIG_INCOMPLETE; SMTP failure throws 502 EMAIL_DELIVERY_FAILED
    await assert.rejects(
      () =>
        sendVerificationEmail({
          toEmail: 'ops@college.edu',
          fullName: 'Ops Tester',
          participantCode: 'OPS-1',
          verificationUrl: 'https://app.example/verify-email?token=tok123',
          verificationCode: '123456',
          smtpConfig: { host: '' },
          emailApiConfig: {},
        }),
      (err) => err.status === 503 && err.code === 'SMTP_NOT_CONFIGURED'
    );

    await assert.rejects(
      () =>
        sendVerificationEmail({
          toEmail: 'ops@college.edu',
          fullName: 'Ops Tester',
          participantCode: 'OPS-1',
          verificationUrl: 'https://app.example/verify-email?token=tok123',
          verificationCode: '123456',
          smtpConfig: { host: 'smtp-relay.brevo.com', port: 587, user: '', pass: '' },
          emailApiConfig: {},
        }),
      (err) => err.status === 503 && err.code === 'SMTP_CONFIG_INCOMPLETE'
    );

    await assert.rejects(
      () =>
        sendVerificationEmail({
          toEmail: 'ops@college.edu',
          fullName: 'Ops Tester',
          participantCode: 'OPS-1',
          verificationUrl: 'https://app.example/verify-email?token=tok123',
          verificationCode: '123456',
          smtpConfig: { host: 'smtp.example.invalid', from: 'no-reply@example.com' },
          transporter: {
            sendMail: async () => {
              throw new Error('SMTP auth rejected');
            },
          },
        }),
      (err) =>
        err.status === 502 &&
        err.code === 'EMAIL_DELIVERY_FAILED' &&
        !err.message.includes('123456') &&
        !err.message.includes('tok123')
    );

    // 6. Verify Brevo & Resend HTTPS email providers work cleanly and reject HTTP errors without secret leakage
    const brevoOk = await sendVerificationEmail({
      toEmail: 'ops@college.edu',
      fullName: 'Ops Tester',
      participantCode: 'OPS-1',
      verificationUrl: 'https://app.example/verify-email?token=tok123',
      verificationCode: '123456',
      smtpConfig: { host: '', from: 'AWS Hunt <no-reply@example.com>' },
      emailApiConfig: { brevoApiKey: 'brevo-secret-key' },
      fetchImpl: async (url, init) => {
        assert.equal(url, 'https://api.brevo.com/v3/smtp/email');
        assert.equal(init.headers['api-key'], 'brevo-secret-key');
        return { ok: true, status: 201 };
      },
    });
    assert.equal(brevoOk.deliveredVia, 'brevo-api');

    const resendOk = await sendVerificationEmail({
      toEmail: 'ops@college.edu',
      fullName: 'Ops Tester',
      participantCode: 'OPS-1',
      verificationUrl: 'https://app.example/verify-email?token=tok123',
      verificationCode: '123456',
      smtpConfig: { host: '', from: 'no-reply@example.com' },
      emailApiConfig: { resendApiKey: 'resend-secret-key' },
      fetchImpl: async (url, init) => {
        assert.equal(url, 'https://api.resend.com/emails');
        assert.equal(init.headers.Authorization, 'Bearer resend-secret-key');
        return { ok: true, status: 200 };
      },
    });
    assert.equal(resendOk.deliveredVia, 'resend-api');

    // 3. Registration email delivery failure rolls back unverified row cleanly
    const db = createDatabase(':memory:');
    const appDeliveryFail = createApp({
      db,
      emailTransporter: {
        sendMail: async () => {
          throw Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535 });
        },
      },
    });
    const prevBrevo = config.emailApi.brevoApiKey;
    const prevResend = config.emailApi.resendApiKey;
    config.emailApi.brevoApiKey = '';
    config.emailApi.resendApiKey = '';
    try {
      const client = new CookieClient(appDeliveryFail);
      const health = await client.request('/api/health');
      assert.equal(health.status, 200);
      assert.equal(health.data.status, 'ok');
      assert.equal(health.data.database, 'sqlite');

      const failReg = await client.request('/api/auth/register', {
        method: 'POST',
        body: {
          fullName: 'Delivery Fail User',
          email: 'failuser@college.edu',
          mobileNumber: '9876543200',
          collegeName: 'Cloud Uni',
          department: 'CSE',
          academicYear: '3rd Year',
          collegeRollNumber: '22FAIL01',
          participantCode: 'FAIL-1',
          password: 'StrongPassword!2026',
        },
      });
      assert.equal(failReg.status, 502);
      assert.equal(failReg.data.error, 'SMTP_AUTH_FAILED');
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM participants').get().cnt, 0);
    } finally {
      config.emailApi.brevoApiKey = prevBrevo;
      config.emailApi.resendApiKey = prevResend;
      appDeliveryFail.examEventsHub?.closeAll();
      db.close();
    }

    // 8. Verify PostgreSQL placeholder rewrite and initial/followup schema migration SQL
    assert.equal(
      convertSqlPlaceholdersToPostgres("SELECT * FROM participants WHERE status = 'What?' AND id = ? AND code = ?"),
      "SELECT * FROM participants WHERE status = 'What?' AND id = $1 AND code = $2"
    );
    const pgMigrationSql = fs.readFileSync(
      path.join(ROOT_DIR, 'server/src/db/migrations/001_initial_postgres.sql'),
      'utf8'
    );
    const pgMigration002Sql = fs.readFileSync(
      path.join(ROOT_DIR, 'server/src/db/migrations/002_otp_resend_limits.sql'),
      'utf8'
    );
    assert.ok(pgMigrationSql.includes('GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY'));
    assert.ok(pgMigrationSql.includes('idx_unique_participants_college_roll'));
    assert.ok(pgMigrationSql.includes('idx_unique_verified_mobile'));
    assert.ok(pgMigrationSql.includes('BIGINT NOT NULL'));
    assert.ok(pgMigration002Sql.includes('email_otp_resend_count'));
    assert.ok(pgMigration002Sql.includes('mobile_otp_resend_count'));

    // 5. Verify startup configuration validator reports errors/warnings cleanly without leaking secrets
    const badProd = validateStartupConfiguration({
      isProd: true,
      sessionSecret: 'dev-only-treasure-hunt-session-secret-change-in-prod',
      adminSeed: { password: 'ChangeMe!AwsHunt2026' },
      databaseUrl: '',
      cookieSecure: false,
      smtp: { host: 'smtp-relay.brevo.com', port: 587, user: '', pass: '' },
      emailApi: {},
    });
    assert.equal(badProd.ok, false);
    assert.ok(badProd.errors.some((e) => e.includes('SESSION_SECRET')));
    assert.equal(badProd.emailProvider, 'NONE');

    const goodProd = validateStartupConfiguration({
      isProd: true,
      sessionSecret: 'a'.repeat(64),
      adminSeed: { password: 'VeryStrongUniquePassword!99' },
      databaseUrl: 'postgresql://user:pass@aws-0-ap-south-1.pooler.supabase.com:5432/postgres',
      cookieSecure: true,
      smtp: {},
      emailApi: { brevoApiKey: 'xkeysib-brevo-valid', senderFrom: 'AWS Club <club@gmail.com>' },
    });
    assert.equal(goodProd.ok, true);
    assert.equal(goodProd.errors.length, 0);
    assert.equal(goodProd.warnings.length, 0);
    assert.equal(goodProd.emailProvider, 'BREVO_HTTP_API');

    // 6. Verify logs never contained any OTP or API secrets
    const allLogText = capturedLogs.join('\n');
    assert.equal(allLogText.includes('654321'), false);
    assert.equal(allLogText.includes('123456'), false);
    assert.equal(allLogText.includes('brevo-secret-key'), false);
    assert.equal(allLogText.includes('resend-secret-key'), false);

    // 7. Verify Render Free configuration, Dockerfile, DEPLOYMENT.md, and .env.example alignment
    const envExample = fs.readFileSync(path.join(ROOT_DIR, '.env.example'), 'utf8');
    assert.equal(envExample.includes('ALLOW_DEV_EMAIL_PREVIEW'), false);
    assert.equal(envExample.includes('MESSAGECENTRAL'), false);
    assert.ok(envExample.includes('DATABASE_URL='));
    assert.ok(envExample.includes('BREVO_API_KEY='));
    assert.ok(envExample.includes('SMTP_FROM='));
    assert.ok(envExample.includes('OTP_RESEND_COOLDOWN_MS='));

    const renderYaml = fs.readFileSync(path.join(ROOT_DIR, 'render.yaml'), 'utf8');
    assert.ok(renderYaml.includes('runtime: docker'));
    assert.ok(renderYaml.includes('plan: free'));
    assert.ok(renderYaml.includes('numInstances: 1'));
    assert.equal(renderYaml.includes('mountPath: /var/data'), false);
    assert.equal(renderYaml.includes('MESSAGECENTRAL'), false);
    assert.ok(renderYaml.includes('key: DATABASE_URL'));
    assert.ok(renderYaml.includes('key: TRUST_PROXY'));
    assert.ok(renderYaml.includes('key: COOKIE_SECURE'));
    assert.ok(renderYaml.includes('key: APP_ORIGIN'));
    assert.ok(renderYaml.includes('key: BREVO_API_KEY'));
    assert.ok(renderYaml.includes('key: SMTP_FROM'));
    assert.ok(fs.existsSync(path.join(ROOT_DIR, 'DEPLOYMENT.md')));

    const dockerfile = fs.readFileSync(path.join(ROOT_DIR, 'Dockerfile'), 'utf8');
    assert.ok(dockerfile.includes('FROM node:24-alpine'));
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
});

test('OTP security rules: expired Email OTP, resend cooldown, max resend limit, and max verification attempts', async () => {
  const env = await setupEnv();
  try {
    const client = new CookieClient(env.app);
    const email = 'otpsec@college.edu';

    const reg = await client.request('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'OTP Security User',
        email,
        mobileNumber: '9876598765',
        collegeName: 'Cloud Uni',
        department: 'CSE',
        academicYear: '3rd Year',
        collegeRollNumber: '22OTP001',
        participantCode: 'OTP-SEC-1',
        password: 'StrongPassword!2026',
      },
    });
    assert.equal(reg.status, 201);

    // 1. Immediate resend hits cooldown (429 OTP_RESEND_COOLDOWN)
    const cooldownEmail = await client.request('/api/auth/resend-verification', {
      method: 'POST',
      body: { email },
    });
    assert.equal(cooldownEmail.status, 429);
    assert.equal(cooldownEmail.data.error, 'OTP_RESEND_COOLDOWN');

    // 2. Resend after cooldown succeeds and increments resend counter
    const pastSentAt = Date.now() - 120_000;
    env.db
      .prepare('UPDATE participants SET email_otp_last_sent_at = ? WHERE normalized_email = ?')
      .run(pastSentAt, email);

    const resendEmailOk = await client.request('/api/auth/resend-verification', {
      method: 'POST',
      body: { email },
    });
    assert.equal(resendEmailOk.status, 200);
    assert.equal(resendEmailOk.data.sent, true);

    // 3. Exceeding maxOtpResends (5) rejects with 429 OTP_RESEND_LIMIT_EXCEEDED
    env.db
      .prepare('UPDATE participants SET email_otp_resend_count = ?, email_otp_last_sent_at = ? WHERE normalized_email = ?')
      .run(config.maxOtpResends, pastSentAt, email);

    const maxResendEmail = await client.request('/api/auth/resend-verification', {
      method: 'POST',
      body: { email },
    });
    assert.equal(maxResendEmail.status, 429);
    assert.equal(maxResendEmail.data.error, 'OTP_RESEND_LIMIT_EXCEEDED');

    // 4. Expired OTP returns 410 VERIFICATION_EXPIRED
    const expiredTs = Date.now() - 10_000;
    env.db
      .prepare('UPDATE participants SET verification_expires_at = ? WHERE normalized_email = ?')
      .run(expiredTs, email);

    const otps = env.otpStore.get(email);
    const expiredEmail = await client.request('/api/auth/verify-email', {
      method: 'POST',
      body: { email, code: otps.emailOtp },
    });
    assert.equal(expiredEmail.status, 410);
    assert.equal(expiredEmail.data.error, 'VERIFICATION_EXPIRED');

    // 5. Restore valid expiry and verify max wrong OTP attempts returns 429 OTP_ATTEMPTS_EXCEEDED
    const futureTs = Date.now() + 300_000;
    env.db
      .prepare('UPDATE participants SET verification_expires_at = ?, email_otp_attempts = ? WHERE normalized_email = ?')
      .run(futureTs, config.maxOtpAttempts, email);

    const lockedEmailOtp = await client.request('/api/auth/verify-email', {
      method: 'POST',
      body: { email, code: otps.emailOtp },
    });
    assert.equal(lockedEmailOtp.status, 429);
    assert.equal(lockedEmailOtp.data.error, 'OTP_ATTEMPTS_EXCEEDED');

    // Reset attempt counter and confirm fresh verify succeeds & allows login immediately (Email OTP only)
    env.db
      .prepare('UPDATE participants SET email_otp_attempts = 0 WHERE normalized_email = ?')
      .run(email);
    assert.equal(
      (await client.request('/api/auth/verify-email', { method: 'POST', body: { email, code: otps.emailOtp } })).status,
      200
    );
    assert.equal(
      (await client.request('/api/auth/login', { method: 'POST', body: { email, password: 'StrongPassword!2026' } })).status,
      200
    );
  } finally {
    env.close();
  }
});
