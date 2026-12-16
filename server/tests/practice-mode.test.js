import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';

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
          // leave as text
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
    const res = await dispatchToExpress(this.app, { method, path, headers: reqHeaders, body });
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
      if (channel === 'MOBILE') prev.mobileOtp = code;
      otpStore.set(toEmail, prev);
    },
  });
  app._otpStore = otpStore;
  return {
    db,
    app,
    close: () => {
      app.examEventsHub?.closeAll();
      db.close();
    },
  };
}

async function createLoggedInStudent(app) {
  const student = new CookieClient(app);
  const email = 'practice-blocked@college.edu';
  const reg = await student.request('/api/auth/register', {
    method: 'POST',
    body: {
      fullName: 'Official Student',
      email,
      mobileNumber: '9876500401',
      collegeName: 'Cloud College',
      department: 'IT',
      academicYear: '2nd Year',
      collegeRollNumber: '22STD901',
      participantCode: 'STD-901',
      password: 'StrongPassword!2026',
    },
  });
  assert.equal(reg.status, 201);

  const otps = app._otpStore.get(email);
  const verifyEmail = await student.request('/api/auth/verify-email', {
    method: 'POST',
    body: { email, code: otps.emailOtp },
  });
  assert.equal(verifyEmail.status, 200);

  const verifyMobile = await student.request('/api/auth/verify-mobile', {
    method: 'POST',
    body: { email, code: otps.mobileOtp },
  });
  assert.equal(verifyMobile.status, 200);

  const login = await student.request('/api/auth/login', {
    method: 'POST',
    body: { email, password: 'StrongPassword!2026' },
  });
  assert.equal(login.status, 200);
  return student;
}

test('Practice Mode: blocks anonymous and student access, allows unlimited admin practice in WAITING & ENDED states, and isolates from official records', async () => {
  const env = await setupEnv();
  try {
    const anon = new CookieClient(env.app);
    const student = await createLoggedInStudent(env.app);

    // 1. Unauthorized anonymous and student access MUST be rejected on all practice APIs
    for (const caller of [anon, student]) {
      assert.equal((await caller.request('/api/admin/practice/start', { method: 'POST' })).status, 401);
      assert.equal((await caller.request('/api/admin/practice/current')).status, 401);
      assert.equal(
        (await caller.request('/api/admin/practice/answer', {
          method: 'POST',
          body: { questionIndex: 0, selectedDisplayIndex: 0 },
        })).status,
        401
      );
      assert.equal((await caller.request('/api/admin/practice/results')).status, 401);
      assert.equal((await caller.request('/api/admin/practice/history')).status, 401);
    }

    // 2. Admin logs in while official exam status is WAITING
    const admin = new CookieClient(env.app);
    const adminLogin = await admin.request('/api/admin/login', {
      method: 'POST',
      body: { username: config.adminSeed.username, password: config.adminSeed.password },
    });
    assert.equal(adminLogin.status, 200);

    const preSettings = await admin.request('/api/admin/settings');
    assert.equal(preSettings.data.settings.examStatus, 'WAITING');

    // Start Practice Attempt #1 while exam is WAITING
    const p1Start = await admin.request('/api/admin/practice/start', { method: 'POST', body: {} });
    assert.equal(p1Start.status, 201);
    assert.equal(p1Start.data.state.totalQuestions, 10);
    assert.equal(p1Start.data.state.questionNumber, 1);
    assert.equal(p1Start.data.state.questionDurationSeconds, 30);

    // Zero answer leakage before solving
    const serialized = JSON.stringify(p1Start.data.state);
    assert.equal(serialized.includes('correct_option'), false);
    assert.equal(serialized.includes('correctOption'), false);
    assert.equal(serialized.includes('explanation'), false);

    // Official exam must remain WAITING and student still blocked from official quiz
    assert.equal((await student.request('/api/quiz/start', { method: 'POST' })).status, 403);
    assert.equal((await admin.request('/api/admin/settings')).data.settings.examStatus, 'WAITING');

    // Restart mid-attempt -> abandons Attempt #1 and creates Attempt #2
    const p2Start = await admin.request('/api/admin/practice/start', {
      method: 'POST',
      body: { restart: true },
    });
    assert.equal(p2Start.status, 201);
    assert.equal(p2Start.data.state.attemptNumber, 2);
    const attempt2Id = p2Start.data.state.practiceAttemptId;

    // Wrong answer on Q0 deducts points, correct answer unlocks Q1 & returns explanation
    // Solve all 10 questions cleanly in Practice Attempt #2 (100/100)
    for (let idx = 0; idx < 10; idx += 1) {
      const slot = env.db
        .prepare('SELECT question_id, option_order_json FROM practice_answers WHERE practice_attempt_id = ? AND question_index = ?')
        .get(attempt2Id, idx);
      const q = env.db.prepare('SELECT correct_option FROM quiz_questions WHERE id = ?').get(slot.question_id);
      const correctIdx = JSON.parse(slot.option_order_json).indexOf(q.correct_option);

      const ansRes = await admin.request('/api/admin/practice/answer', {
        method: 'POST',
        body: { practiceAttemptId: attempt2Id, questionIndex: idx, selectedDisplayIndex: correctIdx },
      });
      assert.equal(ansRes.status, 200);
      assert.equal(ansRes.data.isCorrect, true);
      assert.ok(ansRes.data.explanation);
      assert.equal(ansRes.data.pointsEarned, 10);
      assert.equal(ansRes.data.finished, idx === 9);
    }

    const p2Results = await admin.request(`/api/admin/practice/results?attemptId=${attempt2Id}`);
    assert.equal(p2Results.status, 200);
    assert.equal(p2Results.data.attempt.score, 100);
    assert.equal(p2Results.data.attempt.achievementLevel, 'Cloud Master');
    assert.equal(p2Results.data.answerReview.length, 10);
    assert.ok(p2Results.data.answerReview[0].explanation);

    // Practice Attempt #3: incorrect first answer immediately terminates practice attempt with INCORRECT_ANSWER
    const pWrongStart = await admin.request('/api/admin/practice/start', {
      method: 'POST',
      body: { restart: true },
    });
    assert.equal(pWrongStart.status, 201);
    const pWrongId = pWrongStart.data.state.practiceAttemptId;
    const slotW = env.db
      .prepare('SELECT question_id, option_order_json FROM practice_answers WHERE practice_attempt_id = ? AND question_index = 0')
      .get(pWrongId);
    const qW = env.db.prepare('SELECT correct_option FROM quiz_questions WHERE id = ?').get(slotW.question_id);
    const wrongIdxW = (JSON.parse(slotW.option_order_json).indexOf(qW.correct_option) + 1) % 4;

    const pWrongAns = await admin.request('/api/admin/practice/answer', {
      method: 'POST',
      body: { practiceAttemptId: pWrongId, questionIndex: 0, selectedDisplayIndex: wrongIdxW },
    });
    assert.equal(pWrongAns.status, 200);
    assert.equal(pWrongAns.data.terminated, true);
    assert.equal(pWrongAns.data.status, 'TERMINATED');
    assert.equal(pWrongAns.data.terminationReason, 'INCORRECT_ANSWER');
    assert.equal(
      pWrongAns.data.message,
      'EXAM TERMINATED – Your selected answer is incorrect. Your exam has been permanently closed.'
    );

    // Duplicate answer change on terminated practice run is rejected
    const pDupAns = await admin.request('/api/admin/practice/answer', {
      method: 'POST',
      body: { practiceAttemptId: pWrongId, questionIndex: 0, selectedDisplayIndex: (wrongIdxW + 1) % 4 },
    });
    assert.equal(pDupAns.status, 409);

    // Verify Practice Runs #1..#3 created ZERO official records
    assert.equal(env.db.prepare('SELECT COUNT(*) AS cnt FROM quiz_attempts').get().cnt, 0);
    assert.equal(env.db.prepare('SELECT COUNT(*) AS cnt FROM participant_answers').get().cnt, 0);
    assert.equal(env.db.prepare('SELECT COUNT(*) AS cnt FROM security_events').get().cnt, 0);
    assert.equal(env.db.prepare('SELECT COUNT(*) AS cnt FROM admin_audit_logs').get().cnt, 0);

    // 3. Transition official exam to RUNNING then ENDED, and verify Practice Mode still works when ENDED
    assert.equal((await admin.request('/api/admin/exam/start', { method: 'POST' })).status, 200);
    assert.equal((await admin.request('/api/admin/exam/end', { method: 'POST' })).status, 200);

    const officialAttemptsBeforeP4 = env.db.prepare('SELECT COUNT(*) AS cnt FROM quiz_attempts').get().cnt;
    const officialAnswersBeforeP4 = env.db.prepare('SELECT COUNT(*) AS cnt FROM participant_answers').get().cnt;
    const securityEventsBeforeP4 = env.db.prepare('SELECT COUNT(*) AS cnt FROM security_events').get().cnt;

    // Start Practice Attempt #4 while official exam is ENDED & test 30s timeout advancing to next question
    const p4Start = await admin.request('/api/admin/practice/start', {
      method: 'POST',
      body: { restart: true },
    });
    assert.equal(p4Start.status, 201);
    assert.equal(p4Start.data.state.attemptNumber, 4);

    // Expire Q0 deadline in DB -> immediate TERMINATED with QUESTION_TIMEOUT, Q1 stays locked
    const past = Date.now() - 35_000;
    env.db
      .prepare('UPDATE practice_answers SET question_started_at = ?, question_deadline_at = ? WHERE practice_attempt_id = ? AND question_index = 0')
      .run(past, past + 30_000, p4Start.data.state.practiceAttemptId);

    const afterTimeout = await admin.request('/api/admin/practice/current');
    assert.equal(afterTimeout.status, 200);
    assert.equal(afterTimeout.data.finished, true);
    assert.equal(afterTimeout.data.status, 'TERMINATED');
    assert.equal(afterTimeout.data.terminationReason, 'QUESTION_TIMEOUT');

    const p4Results = await admin.request(`/api/admin/practice/results?practiceAttemptId=${p4Start.data.state.practiceAttemptId}`);
    assert.equal(p4Results.status, 200);
    assert.equal(p4Results.data.attempt.status, 'TERMINATED');
    assert.equal(p4Results.data.attempt.terminationReason, 'QUESTION_TIMEOUT');
    assert.equal(p4Results.data.answerReview.length, 1);
    assert.equal(p4Results.data.answerReview[0].status, 'TIMEOUT');

    const historyRes = await admin.request('/api/admin/practice/history');
    assert.equal(historyRes.status, 200);
    assert.equal(historyRes.data.history.length, 4);

    // 4. Verify Practice Run #4 did not create/alter any official attempts, answers, scores, or security violations
    assert.equal(env.db.prepare('SELECT COUNT(*) AS cnt FROM quiz_attempts').get().cnt, officialAttemptsBeforeP4);
    assert.equal(env.db.prepare('SELECT COUNT(*) AS cnt FROM participant_answers').get().cnt, officialAnswersBeforeP4);
    assert.equal(env.db.prepare('SELECT COUNT(*) AS cnt FROM security_events').get().cnt, securityEventsBeforeP4);

    const [overviewRes, attemptsRes, csvRes] = await Promise.all([
      admin.request('/api/admin/overview'),
      admin.request('/api/admin/attempts'),
      admin.request('/api/admin/export/csv'),
    ]);
    assert.equal(overviewRes.data.stats.total_security_events, 0);
    assert.equal(attemptsRes.data.attempts.every((a) => a.score === 0 && a.violation_count === 0), true);
    assert.equal(csvRes.data.includes('Cloud Master'), false);
    assert.equal(csvRes.data.includes('"100"'), false);
  } finally {
    env.close();
  }
});
