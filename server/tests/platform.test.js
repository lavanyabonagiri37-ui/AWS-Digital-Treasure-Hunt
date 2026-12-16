import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';
import { AWS_CATEGORIES } from '../src/db/schema.js';

function dispatchToExpress(app, { method = 'GET', path, headers = {}, body }) {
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
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      }
      return origWrite(chunk, encoding, cb);
    };

    res.end = (chunk, encoding, cb) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      }
      const rawText = Buffer.concat(chunks).toString('utf8');
      const contentType = String(res.getHeader('content-type') || '');
      let data = rawText;
      if (contentType.includes('application/json') && rawText) {
        try {
          data = JSON.parse(rawText);
        } catch {
          // Leave as text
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

  async request(path, { method = 'GET', body, headers = {} } = {}) {
    const reqHeaders = { ...headers };
    if (this.cookies.size > 0) {
      reqHeaders.Cookie = Array.from(this.cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    }

    const res = await dispatchToExpress(this.app, {
      method,
      path,
      headers: reqHeaders,
      body,
    });

    for (const rawCookie of res.setCookies) {
      const [pair] = rawCookie.split(';');
      const eqIdx = pair.indexOf('=');
      if (eqIdx > 0) {
        const name = pair.slice(0, eqIdx).trim();
        const val = pair.slice(eqIdx + 1).trim();
        if (!val) {
          this.cookies.delete(name);
        } else {
          this.cookies.set(name, val);
        }
      }
    }

    return { status: res.status, data: res.data };
  }
}

async function startExamAsAdmin(app) {
  const adminClient = new CookieClient(app);
  const login = await adminClient.request('/api/admin/login', {
    method: 'POST',
    body: { username: config.adminSeed.username, password: config.adminSeed.password },
  });
  assert.equal(login.status, 200);
  const res = await adminClient.request('/api/admin/exam/start', { method: 'POST' });
  assert.equal(res.status, 200);
  return adminClient;
}

async function startTestServer({ startExam = true } = {}) {
  const db = createDatabase(':memory:');
  const otpStore = new Map();
  const app = createApp({
    db,
    onOtpDispatched: ({ channel, toEmail, code }) => {
      const prev = otpStore.get(toEmail) || {};
      if (channel === 'EMAIL') prev.emailOtp = code;
      if (channel === 'MOBILE') prev.mobileOtp = code;
      otpStore.set(toEmail, prev);
    },
  });
  app._otpStore = otpStore;
  if (startExam) {
    await startExamAsAdmin(app);
  }
  return {
    db,
    app,
    close: async () => {
      app.examEventsHub?.closeAll();
      db.close();
    },
  };
}

let testParticipantSeq = 1;
async function registerAndVerify(
  client,
  { fullName, email, collegeName, participantCode, password, mobileNumber, department, academicYear, collegeRollNumber }
) {
  const seq = testParticipantSeq++;
  const normalizedEmail = String(email).trim().toLowerCase();
  const reg = await client.request('/api/auth/register', {
    method: 'POST',
    body: {
      fullName,
      email,
      mobileNumber: mobileNumber || `987651${String(seq).padStart(4, '0')}`,
      collegeName,
      department: department || 'CSE',
      academicYear: academicYear || '3rd Year',
      collegeRollNumber: collegeRollNumber || `22PLT${String(seq).padStart(3, '0')}`,
      participantCode,
      password,
    },
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.devVerificationPreview, undefined);

  const otps = client.app._otpStore.get(normalizedEmail);
  assert.ok(otps?.emailOtp && otps?.mobileOtp, 'Expected email and mobile OTPs dispatched internally');

  const verifyEmail = await client.request('/api/auth/verify-email', {
    method: 'POST',
    body: { email, code: otps.emailOtp },
  });
  assert.equal(verifyEmail.status, 200);
  assert.equal(verifyEmail.data.emailVerified, true);

  const verifyMobile = await client.request('/api/auth/verify-mobile', {
    method: 'POST',
    body: { email, code: otps.mobileOtp },
  });
  assert.equal(verifyMobile.status, 200);
  assert.equal(verifyMobile.data.verified, true);
  assert.equal(verifyMobile.data.fullyVerified, true);
  return reg;
}

test('Authentication: registration, normalized email deduplication, verification, and login', async () => {
  const srv = await startTestServer();
  try {
    const client = new CookieClient(srv.app);

    const reg = await client.request('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'Aarav Sharma',
        email: 'Aarav.Sharma@College.EDU',
        mobileNumber: '+91 9876543210',
        collegeName: 'MIT Cloud Campus',
        department: 'CSE',
        academicYear: '3rd Year',
        collegeRollNumber: '22MIT101',
        participantCode: 'aws-101',
        password: 'StrongPassword!123',
      },
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.data.requiresVerification, true);
    assert.equal(reg.data.devVerificationPreview, undefined);

    // Duplicate normalized email rejected
    const dupEmail = await client.request('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'Aarav Clone',
        email: 'aarav.sharma@college.edu ',
        mobileNumber: '9876543211',
        collegeName: 'MIT Cloud Campus',
        department: 'CSE',
        academicYear: '3rd Year',
        collegeRollNumber: '22MIT999',
        participantCode: 'AWS-102',
        password: 'StrongPassword!123',
      },
    });
    assert.equal(dupEmail.status, 409);
    assert.equal(dupEmail.data.error, 'DUPLICATE_EMAIL');

    // Duplicate participant ID rejected (case-insensitive normalization)
    const dupId = await client.request('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'Other Student',
        email: 'other@college.edu',
        mobileNumber: '9876543212',
        collegeName: 'MIT Cloud Campus',
        department: 'CSE',
        academicYear: '3rd Year',
        collegeRollNumber: '22MIT888',
        participantCode: 'AWS-101',
        password: 'StrongPassword!123',
      },
    });
    assert.equal(dupId.status, 409);
    assert.equal(dupId.data.error, 'DUPLICATE_PARTICIPANT_ID');

    // Login rejected before email verification
    const unverifiedLogin = await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'aarav.sharma@college.edu', password: 'StrongPassword!123' },
    });
    assert.equal(unverifiedLogin.status, 403);
    assert.equal(unverifiedLogin.data.error, 'EMAIL_NOT_VERIFIED');

    // Verify using 6-digit email OTP
    const otps = srv.app._otpStore.get('aarav.sharma@college.edu');
    const verifyEmail = await client.request('/api/auth/verify-email', {
      method: 'POST',
      body: { email: 'aarav.sharma@college.edu', code: otps.emailOtp },
    });
    assert.equal(verifyEmail.status, 200);
    assert.equal(verifyEmail.data.verified, true);
    assert.equal(verifyEmail.data.fullyVerified, false);

    // Login still rejected before mobile verification
    const mobilePendingLogin = await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'aarav.sharma@college.edu', password: 'StrongPassword!123' },
    });
    assert.equal(mobilePendingLogin.status, 403);
    assert.equal(mobilePendingLogin.data.error, 'MOBILE_NOT_VERIFIED');

    // Verify using 6-digit mobile OTP
    const verifyMobile = await client.request('/api/auth/verify-mobile', {
      method: 'POST',
      body: { email: 'aarav.sharma@college.edu', code: otps.mobileOtp },
    });
    assert.equal(verifyMobile.status, 200);
    assert.equal(verifyMobile.data.verified, true);
    assert.equal(verifyMobile.data.fullyVerified, true);

    // Login succeeds after both email & mobile OTP verification
    const login = await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'aarav.sharma@college.edu', password: 'StrongPassword!123' },
    });
    assert.equal(login.status, 200);
    assert.equal(login.data.authenticated, true);
    assert.equal(login.data.participant.participantCode, 'AWS-101');
  } finally {
    await srv.close();
  }
});

test('Quiz progression, 10 categories, zero answer leakage, refresh persistence, and backend scoring', async () => {
  const srv = await startTestServer();
  try {
    const client = new CookieClient(srv.app);
    await registerAndVerify(client, {
      fullName: 'Priya Nair',
      email: 'priya@uni.edu',
      collegeName: 'Cloud Institute',
      participantCode: 'CLD-202',
      password: 'Password!2026',
    });

    await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'priya@uni.edu', password: 'Password!2026' },
    });

    const startRes = await client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-primary' },
    });
    assert.equal(startRes.status, 201);
    const initialState = startRes.data.state;
    assert.equal(initialState.totalQuestions, 10);
    assert.equal(initialState.questionNumber, 1);
    assert.equal(initialState.question.options.length, 4);

    // Ensure correct answer & explanation are NEVER leaked in active quiz payload
    const serialized = JSON.stringify(initialState);
    assert.equal(serialized.includes('correct_option'), false);
    assert.equal(serialized.includes('correctOption'), false);
    assert.equal(serialized.includes('explanation'), false);

    // Ensure 10 distinct categories were assigned in DB for this attempt
    const attemptRow = srv.db.prepare('SELECT * FROM quiz_attempts WHERE is_valid_slot = 1').get();
    const qIds = JSON.parse(attemptRow.question_order_json);
    assert.equal(qIds.length, 10);
    const assignedCategories = qIds.map(
      (id) => srv.db.prepare('SELECT category FROM quiz_questions WHERE id = ?').get(id).category
    );
    assert.equal(new Set(assignedCategories).size, AWS_CATEGORIES.length);

    // Simulate page refresh -> deadline & questionIndex must remain identical
    const refreshState = await client.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-primary' },
    });
    assert.equal(refreshState.status, 200);
    assert.equal(refreshState.data.questionIndex, 0);
    assert.equal(refreshState.data.questionDeadlineAtMs, initialState.questionDeadlineAtMs);

    // Solve Q0..Q9 correctly (one-time selection per question => 100/100 Cloud Master)
    for (let idx = 0; idx < 10; idx += 1) {
      const current = await client.request('/api/quiz/current', {
        headers: { 'X-Tab-Id': 'tab-primary' },
      });
      assert.equal(current.data.questionIndex, idx);

      const ansSlot = srv.db
        .prepare('SELECT question_id, option_order_json FROM participant_answers WHERE attempt_id = ? AND question_index = ?')
        .get(attemptRow.id, idx);
      const q = srv.db.prepare('SELECT correct_option FROM quiz_questions WHERE id = ?').get(ansSlot.question_id);
      const optionOrder = JSON.parse(ansSlot.option_order_json);
      const correctDisplayIndex = optionOrder.indexOf(q.correct_option);

      const submitRes = await client.request('/api/quiz/answer', {
        method: 'POST',
        headers: { 'X-Tab-Id': 'tab-primary' },
        body: { questionIndex: idx, selectedDisplayIndex: correctDisplayIndex },
      });
      assert.equal(submitRes.status, 200);
      assert.equal(submitRes.data.accepted, true);
      assert.equal(submitRes.data.isCorrect, true);
      assert.ok(submitRes.data.explanation);
      assert.equal(submitRes.data.finished, idx === 9);

      // Cannot re-submit or change the already answered question
      if (idx < 9) {
        const resubmit = await client.request('/api/quiz/answer', {
          method: 'POST',
          headers: { 'X-Tab-Id': 'tab-primary' },
          body: { questionIndex: idx, selectedDisplayIndex: (correctDisplayIndex + 1) % 4 },
        });
        assert.equal(resubmit.status, 409);
        assert.equal(resubmit.data.error, 'INVALID_QUESTION_INDEX');
      }
    }

    // Attempt second quiz start -> blocked (one valid attempt per participant)
    const secondStart = await client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-primary' },
    });
    assert.equal(secondStart.status, 409);
    assert.equal(secondStart.data.error, 'ATTEMPT_ALREADY_COMPLETED');

    // Fetch results -> 100/100 Cloud Master, answerReview hidden by default
    const results = await client.request('/api/quiz/results');
    assert.equal(results.status, 200);
    assert.equal(results.data.attempt.score, 100);
    assert.equal(results.data.attempt.correctCount, 10);
    assert.equal(results.data.attempt.incorrectCount, 0);
    assert.equal(results.data.attempt.unansweredCount, 0);
    assert.equal(results.data.attempt.achievementLevel, 'Cloud Master');
    assert.equal(results.data.allowAnswerReview, false);
    assert.equal(results.data.answerReview, null);
  } finally {
    await srv.close();
  }
});

test('Timer enforcement: late submissions rejected, expired questions auto-advance without extra time', async () => {
  const srv = await startTestServer();
  try {
    const client = new CookieClient(srv.app);
    await registerAndVerify(client, {
      fullName: 'Vikram Rao',
      email: 'vikram@uni.edu',
      collegeName: 'Cloud Tech',
      participantCode: 'CLD-303',
      password: 'Password!2026',
    });
    await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'vikram@uni.edu', password: 'Password!2026' },
    });

    await client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-timer' },
    });

    const attempt = srv.db.prepare('SELECT id FROM quiz_attempts WHERE is_valid_slot = 1').get();

    // Simulate 35 seconds passing on Q0 (deadline expired 5 seconds ago)
    const pastStart = Date.now() - 35_000;
    const pastDeadline = Date.now() - 5_000;
    srv.db
      .prepare('UPDATE participant_answers SET question_started_at = ?, question_deadline_at = ? WHERE attempt_id = ? AND question_index = 0')
      .run(pastStart, pastDeadline, attempt.id);

    // Late submission for Q0 MUST be rejected and since Q0 was not solved, Q1 remains locked and attempt finishes
    const lateSubmit = await client.request('/api/quiz/answer', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-timer' },
      body: { questionIndex: 0, selectedDisplayIndex: 0 },
    });
    assert.equal(lateSubmit.status, 409);
    assert.equal(lateSubmit.data.error, 'QUESTION_EXPIRED');

    // Q0 must now be TIMEOUT and Q1 must NOT have been created
    const q0 = srv.db
      .prepare('SELECT status FROM participant_answers WHERE attempt_id = ? AND question_index = 0')
      .get(attempt.id);
    assert.equal(q0.status, 'TIMEOUT');
    const q1 = srv.db
      .prepare('SELECT id FROM participant_answers WHERE attempt_id = ? AND question_index = 1')
      .get(attempt.id);
    assert.equal(q1, undefined);

    const current = await client.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-timer' },
    });
    assert.equal(current.status, 200);
    assert.equal(current.data.finished, true);
    assert.equal(current.data.status, 'TERMINATED');
    assert.equal(current.data.terminationReason, 'QUESTION_TIMEOUT');

    // Verify LATE_SUBMISSION security event was recorded
    const lateEvent = srv.db
      .prepare("SELECT * FROM security_events WHERE attempt_id = ? AND event_type = 'LATE_SUBMISSION'")
      .get(attempt.id);
    assert.ok(lateEvent);
  } finally {
    await srv.close();
  }
});

test('Security controls: concurrent tab/session locking and violation auto-termination', async () => {
  const srv = await startTestServer();
  try {
    const clientA = new CookieClient(srv.app);
    await registerAndVerify(clientA, {
      fullName: 'Neha Verma',
      email: 'neha@uni.edu',
      collegeName: 'Cloud College',
      participantCode: 'CLD-404',
      password: 'Password!2026',
    });
    await clientA.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'neha@uni.edu', password: 'Password!2026' },
    });
    await clientA.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-1' },
    });

    // 1. Concurrent tab in same browser blocked
    const secondTab = await clientA.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-2' },
    });
    assert.equal(secondTab.status, 409);
    assert.equal(secondTab.data.error, 'CONCURRENT_TAB_LOCKED');

    // 2. Concurrent login from another browser/device blocked from accessing attempt
    const clientB = new CookieClient(srv.app);
    await clientB.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'neha@uni.edu', password: 'Password!2026' },
    });
    const otherDevice = await clientB.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-other-device' },
    });
    assert.equal(otherDevice.status, 409);
    assert.equal(otherDevice.data.error, 'CONCURRENT_SESSION_LOCKED');

    // Distinct violations CONCURRENT_TAB (+1) + CONCURRENT_SESSION (+1) -> violation_count is 2
    const attemptBefore = srv.db.prepare('SELECT violation_count FROM quiz_attempts WHERE is_valid_slot = 1').get();
    assert.equal(attemptBefore.violation_count, 2);

    // 3rd violation (TAB_SWITCH) hits max_violations = 3 -> auto-terminates attempt immediately
    const v3 = await clientA.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'TAB_SWITCH', details: { reason: 'hidden' } },
    });
    assert.equal(v3.status, 200);
    assert.equal(v3.data.violationCount, 3);
    assert.equal(v3.data.terminated, true);

    const afterTerm = await clientA.request('/api/quiz/answer', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-1' },
      body: { questionIndex: 0, selectedDisplayIndex: 0 },
    });
    assert.equal(afterTerm.status, 409);
    assert.equal(afterTerm.data.error, 'ATTEMPT_CLOSED');

    // Also verify /api/quiz/current immediately reports finished: true (TERMINATED) so UI exits exam
    const currentAfterTerm = await clientA.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-1' },
    });
    assert.equal(currentAfterTerm.status, 200);
    assert.equal(currentAfterTerm.data.finished, true);
    assert.equal(currentAfterTerm.data.status, 'TERMINATED');
  } finally {
    await srv.close();
  }
});

test('Security limit crossed via copy/screenshot/context-menu logs immediately terminates & exits exam', async () => {
  const srv = await startTestServer();
  try {
    const client = new CookieClient(srv.app);
    await registerAndVerify(client, {
      fullName: 'Policy Tester',
      email: 'policy@uni.edu',
      collegeName: 'Cloud Uni',
      participantCode: 'CLD-405',
      password: 'Password!2026',
    });
    await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'policy@uni.edu', password: 'Password!2026' },
    });
    await client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-sec' },
    });

    const e1 = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'COPY_ATTEMPT' },
    });
    assert.equal(e1.data.violationCount, 1);
    assert.equal(e1.data.terminated, false);

    srv.db.prepare('UPDATE security_events SET created_at = created_at - 5000').run();
    const e2 = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'CONTEXT_MENU' },
    });
    assert.equal(e2.data.violationCount, 2);
    assert.equal(e2.data.terminated, false);

    srv.db.prepare('UPDATE security_events SET created_at = created_at - 5000').run();
    const e3 = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'SCREENSHOT_ATTEMPT' },
    });
    assert.equal(e3.data.violationCount, 3);
    assert.equal(e3.data.terminated, true);

    const stateAfter = await client.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-sec' },
    });
    assert.equal(stateAfter.data.finished, true);
    assert.equal(stateAfter.data.status, 'TERMINATED');
  } finally {
    await srv.close();
  }
});

test('Administrator dashboard: RBAC protection, question CRUD, settings, attempt reset, and CSV export', async () => {
  const srv = await startTestServer();
  try {
    const participantClient = new CookieClient(srv.app);
    await registerAndVerify(participantClient, {
      fullName: '=SUM(A1)',
      email: 'csvtest@uni.edu',
      collegeName: 'Cloud Uni',
      participantCode: 'CLD-505',
      password: 'Password!2026',
    });
    await participantClient.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'csvtest@uni.edu', password: 'Password!2026' },
    });

    // Participant cookie MUST NOT grant access to admin endpoints
    const forbiddenAdmin = await participantClient.request('/api/admin/overview');
    assert.equal(forbiddenAdmin.status, 401);

    // Admin login
    const adminClient = new CookieClient(srv.app);
    const adminLogin = await adminClient.request('/api/admin/login', {
      method: 'POST',
      body: {
        username: config.adminSeed.username,
        password: config.adminSeed.password,
      },
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.data.authenticated, true);

    // Create custom question via Admin API
    const createQ = await adminClient.request('/api/admin/questions', {
      method: 'POST',
      body: {
        category: 'Amazon S3',
        difficulty: 'beginner',
        missionTitle: 'Custom S3 Relic',
        clueText: 'Clue: S3 Versioning protects against accidental overwrites.',
        questionText: 'Which Amazon S3 feature preserves multiple variants of an object in the same bucket?',
        optionA: 'S3 Versioning',
        optionB: 'S3 Select',
        optionC: 'S3 Inventory',
        optionD: 'S3 Requester Pays',
        correctOption: 'A',
        explanation: 'S3 Versioning keeps all versions of an object so accidental deletes or overwrites can be recovered.',
        isActive: true,
      },
    });
    assert.equal(createQ.status, 201);
    assert.equal(createQ.data.question.mission_title, 'Custom S3 Relic');

    // Participant completes attempt
    await participantClient.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-p' },
    });
    const attempt = srv.db.prepare('SELECT id FROM quiz_attempts WHERE is_valid_slot = 1').get();
    await adminClient.request(`/api/admin/attempts/${attempt.id}/disqualify`, {
      method: 'POST',
      body: { reason: 'Suspicious external screen capture reported' },
    });

    // Verify CSV export neutralizes formula injection in full_name ("=SUM(A1)" -> "'=SUM(A1)")
    const csvRes = await adminClient.request('/api/admin/export/csv');
    assert.equal(csvRes.status, 200);
    assert.ok(csvRes.data.includes('"\'=SUM(A1)"'));
    assert.ok(csvRes.data.includes('DISQUALIFIED'));

    // Reset attempt with audit record so participant can retake
    const resetRes = await adminClient.request(`/api/admin/attempts/${attempt.id}/reset`, {
      method: 'POST',
      body: { reason: 'Verified technical issue, allowing fresh attempt' },
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.data.reset, true);

    const retakeStart = await participantClient.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-p2' },
    });
    assert.equal(retakeStart.status, 201);

    // Check audit logs recorded DISQUALIFY_ATTEMPT, EXPORT_CSV, RESET_ATTEMPT, CREATE_QUESTION
    const audits = await adminClient.request('/api/admin/audit-logs');
    assert.equal(audits.status, 200);
    const actions = audits.data.logs.map((l) => l.action);
    assert.ok(actions.includes('DISQUALIFY_ATTEMPT'));
    assert.ok(actions.includes('EXPORT_CSV'));
    assert.ok(actions.includes('RESET_ATTEMPT'));
    assert.ok(actions.includes('CREATE_QUESTION'));
  } finally {
    await srv.close();
  }
});

test('Edge cases: multi-question offline disconnect auto-completes without extra time & admin availability toggles', async () => {
  const srv = await startTestServer();
  try {
    const adminClient = new CookieClient(srv.app);
    await adminClient.request('/api/admin/login', {
      method: 'POST',
      body: { username: config.adminSeed.username, password: config.adminSeed.password },
    });

    // Disable registration and verify new signup is blocked
    await adminClient.request('/api/admin/settings', {
      method: 'PUT',
      body: { registrationOpen: false },
    });
    const pClient = new CookieClient(srv.app);
    const blockedReg = await pClient.request('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'Late User',
        email: 'lateuser@uni.edu',
        mobileNumber: '9876509909',
        collegeName: 'Cloud Uni',
        department: 'CSE',
        academicYear: '3rd Year',
        collegeRollNumber: '22CLD909',
        participantCode: 'CLD-909',
        password: 'Password!2026',
      },
    });
    assert.equal(blockedReg.status, 403);
    assert.equal(blockedReg.data.error, 'REGISTRATION_CLOSED');

    // Re-open registration and enable answer review for completed participants
    await adminClient.request('/api/admin/settings', {
      method: 'PUT',
      body: { registrationOpen: true, allowAnswerReview: true },
    });

    await registerAndVerify(pClient, {
      fullName: 'Disconnect Tester',
      email: 'disconnect@uni.edu',
      collegeName: 'Cloud Uni',
      participantCode: 'CLD-910',
      password: 'Password!2026',
    });
    await pClient.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'disconnect@uni.edu', password: 'Password!2026' },
    });
    await pClient.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-dc' },
    });

    const attempt = srv.db.prepare('SELECT id FROM quiz_attempts WHERE is_valid_slot = 1').get();
    // Simulate participant disconnecting for 320 seconds (> 5 minutes total quiz duration)
    const oldStart = Date.now() - 320_000;
    srv.db
      .prepare('UPDATE quiz_attempts SET started_at = ? WHERE id = ?')
      .run(oldStart, attempt.id);
    srv.db
      .prepare('UPDATE participant_answers SET question_started_at = ?, question_deadline_at = ? WHERE attempt_id = ? AND question_index = 0')
      .run(oldStart, oldStart + 30_000, attempt.id);

    const afterReconnect = await pClient.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-dc' },
    });
    assert.equal(afterReconnect.status, 200);
    assert.equal(afterReconnect.data.finished, true);
    assert.equal(afterReconnect.data.status, 'TERMINATED');
    assert.equal(afterReconnect.data.terminationReason, 'QUESTION_TIMEOUT');

    const results = await pClient.request('/api/quiz/results');
    assert.equal(results.status, 200);
    assert.equal(results.data.attempt.score, 0);
    assert.equal(results.data.attempt.unansweredCount, 10);
    assert.equal(results.data.attempt.achievementLevel, 'Cloud Beginner');
    assert.equal(results.data.allowAnswerReview, true);
    assert.equal(results.data.answerReview.length, 1);
  } finally {
    await srv.close();
  }
});

test('Admin-created custom questions: clearing sample bank and running custom 2-question gated hunt', async () => {
  const srv = await startTestServer({ startExam: false });
  try {
    const adminClient = new CookieClient(srv.app);
    await adminClient.request('/api/admin/login', {
      method: 'POST',
      body: { username: config.adminSeed.username, password: config.adminSeed.password },
    });

    // Clear all seeded questions
    const clearRes = await adminClient.request('/api/admin/questions', { method: 'DELETE' });
    assert.equal(clearRes.status, 200);

    // Admin creates 2 custom questions
    for (const title of ['Admin Gate 1', 'Admin Gate 2']) {
      const created = await adminClient.request('/api/admin/questions', {
        method: 'POST',
        body: {
          category: 'AWS Lambda',
          difficulty: 'beginner',
          missionTitle: title,
          clueText: `Clue for ${title}`,
          questionText: `Which AWS service powers ${title}?`,
          optionA: 'AWS Lambda',
          optionB: 'Amazon Glacier',
          optionC: 'AWS Snowball',
          optionD: 'Amazon WorkSpaces',
          correctOption: 'A',
          explanation: 'AWS Lambda executes serverless functions.',
          isActive: true,
        },
      });
      assert.equal(created.status, 201);
    }

    const startExam = await adminClient.request('/api/admin/exam/start', { method: 'POST' });
    assert.equal(startExam.status, 200);

    const pClient = new CookieClient(srv.app);
    await registerAndVerify(pClient, {
      fullName: 'Custom Author Tester',
      email: 'custom@uni.edu',
      collegeName: 'Cloud Uni',
      participantCode: 'CLD-999',
      password: 'Password!2026',
    });
    await pClient.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'custom@uni.edu', password: 'Password!2026' },
    });

    const start = await pClient.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-custom' },
    });
    assert.equal(start.status, 201);
    assert.equal(start.data.state.totalQuestions, 2);

    const attempt = srv.db.prepare('SELECT id FROM quiz_attempts WHERE is_valid_slot = 1').get();
    for (let idx = 0; idx < 2; idx += 1) {
      const slot = srv.db
        .prepare('SELECT option_order_json FROM participant_answers WHERE attempt_id = ? AND question_index = ?')
        .get(attempt.id, idx);
      const correctIdx = JSON.parse(slot.option_order_json).indexOf('A');
      const res = await pClient.request('/api/quiz/answer', {
        method: 'POST',
        headers: { 'X-Tab-Id': 'tab-custom' },
        body: { questionIndex: idx, selectedDisplayIndex: correctIdx },
      });
      assert.equal(res.data.accepted, true);
      assert.equal(res.data.finished, idx === 1);
    }

    const finalRes = await pClient.request('/api/quiz/results');
    assert.equal(finalRes.status, 200);
    assert.equal(finalRes.data.attempt.score, 100);
    assert.equal(finalRes.data.attempt.achievementLevel, 'Cloud Master');

    // Separate Archive vs Delete verification
    const qList = await adminClient.request('/api/admin/questions');
    const usedQId = qList.data.questions[0].id;

    // Attempting to permanently DELETE a used question must return 409 (must not silently archive)
    const delUsed = await adminClient.request(`/api/admin/questions/${usedQId}`, { method: 'DELETE' });
    assert.equal(delUsed.status, 409);
    assert.equal(delUsed.data.error, 'QUESTION_IN_USE');

    // Archive and restore explicitly via /archive endpoint
    const archRes = await adminClient.request(`/api/admin/questions/${usedQId}/archive`, {
      method: 'POST',
      body: { isActive: false },
    });
    assert.equal(archRes.status, 200);
    assert.equal(archRes.data.question.is_active, 0);

    const restoreRes = await adminClient.request(`/api/admin/questions/${usedQId}/archive`, {
      method: 'POST',
      body: { isActive: true },
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.data.question.is_active, 1);

    // Archive All does not delete rows
    const archAll = await adminClient.request('/api/admin/questions/archive-all', { method: 'POST' });
    assert.equal(archAll.status, 200);
    assert.equal(archAll.data.archivedCount, 2);
    const afterArchAll = await adminClient.request('/api/admin/questions');
    assert.equal(afterArchAll.data.questions.length, 2);
  } finally {
    await srv.close();
  }
});
