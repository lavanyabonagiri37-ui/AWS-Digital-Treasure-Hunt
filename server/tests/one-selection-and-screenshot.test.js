import assert from 'node:assert/strict';
import fs from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isScanShortcut } from '../../client/src/utils/googleScanDetector.js';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';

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

  async request(reqPath, { method = 'GET', body, headers = {} } = {}) {
    const reqHeaders = { ...headers };
    if (this.cookies.size > 0) {
      reqHeaders.Cookie = Array.from(this.cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    }
    const res = await dispatchToExpress(this.app, { method, path: reqPath, headers: reqHeaders, body });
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
    close: () => {
      app.examEventsHub?.closeAll();
      db.close();
    },
  };
}

async function createStudent(app, idx) {
  const client = new CookieClient(app);
  const email = `onechoice${idx}@college.edu`;
  const participantCode = `ONE-${100 + idx}`;
  const password = 'StrongPassword!2026';

  const reg = await client.request('/api/auth/register', {
    method: 'POST',
    body: {
      fullName: `Student ${idx}`,
      email,
      mobileNumber: `98765003${String(idx).padStart(2, '0')}`,
      collegeName: 'AWS Cloud College',
      department: 'CSE',
      academicYear: '3rd Year',
      collegeRollNumber: `22ONE${100 + idx}`,
      participantCode,
      password,
    },
  });
  assert.equal(reg.status, 201);

  const otps = app._otpStore.get(email);
  const verifyEmail = await client.request('/api/auth/verify-email', {
    method: 'POST',
    body: { email, code: otps.emailOtp },
  });
  assert.equal(verifyEmail.status, 200);

  const verifyMobile = await client.request('/api/auth/verify-mobile', {
    method: 'POST',
    body: { email, code: otps.mobileOtp },
  });
  assert.equal(verifyMobile.status, 200);

  const login = await client.request('/api/auth/login', {
    method: 'POST',
    body: { email, password },
  });
  assert.equal(login.status, 200);

  return { client, participantCode };
}

test('Frontend regression check: QuizPage, ResultsPage, and AdminPracticePage handle immediate incorrect-answer termination and option locking cleanly', () => {
  const expectedMsg = 'EXAM TERMINATED – Your selected answer is incorrect. Your exam has been permanently closed.';
  for (const rel of ['client/src/pages/QuizPage.jsx', 'client/src/pages/AdminPracticePage.jsx']) {
    const content = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    assert.equal(
      /\bselectedDisplayIndex\s*,/.test(content),
      false,
      `${rel} must not use bare shorthand selectedDisplayIndex,`
    );
    assert.ok(content.includes('selectedDisplayIndex: displayIndex'), `${rel} should pass selectedDisplayIndex: displayIndex`);
    assert.ok(content.includes('disabled={locked}'), `${rel} should disable all options immediately on selection`);
  }

  const quizContent = fs.readFileSync(path.join(ROOT_DIR, 'client/src/pages/QuizPage.jsx'), 'utf8');
  assert.ok(quizContent.includes("navigate('/results', { replace: true })"), 'QuizPage should immediately redirect to /results on termination');

  const resultsContent = fs.readFileSync(path.join(ROOT_DIR, 'client/src/pages/ResultsPage.jsx'), 'utf8');
  assert.ok(resultsContent.includes(expectedMsg), 'ResultsPage must display exact incorrect-answer termination message');

  const practiceContent = fs.readFileSync(path.join(ROOT_DIR, 'client/src/pages/AdminPracticePage.jsx'), 'utf8');
  assert.ok(practiceContent.includes(expectedMsg), 'AdminPracticePage must display exact incorrect-answer termination message');
});

test('One-time selection: correct first selection unlocks exactly 1 question, duplicate/concurrent/change requests rejected, and incorrect selection terminates immediately', async () => {
  const env = await setupEnv();
  try {
    // Student 1: Correct Q0 (concurrent duplicate tests) then incorrect Q1 -> immediate termination
    const s1 = await createStudent(env.app, 1);
    const start1 = await s1.client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-s1' },
    });
    assert.equal(start1.status, 201);
    const att1Id = start1.data.state.attemptId;

    const slot0 = env.db
      .prepare('SELECT question_id, option_order_json FROM participant_answers WHERE attempt_id = ? AND question_index = 0')
      .get(att1Id);
    const q0 = env.db.prepare('SELECT correct_option FROM quiz_questions WHERE id = ?').get(slot0.question_id);
    const correctIdx0 = JSON.parse(slot0.option_order_json).indexOf(q0.correct_option);
    const wrongIdx0 = (correctIdx0 + 1) % 4;

    // Concurrent simultaneous requests on Q0: only ONE succeeds, others are rejected cleanly
    const concurrentResults = await Promise.all([
      s1.client.request('/api/quiz/answer', {
        method: 'POST',
        headers: { 'X-Tab-Id': 'tab-s1' },
        body: { questionIndex: 0, selectedDisplayIndex: correctIdx0 },
      }),
      s1.client.request('/api/quiz/answer', {
        method: 'POST',
        headers: { 'X-Tab-Id': 'tab-s1' },
        body: { questionIndex: 0, selectedDisplayIndex: wrongIdx0 },
      }),
      s1.client.request('/api/quiz/answer', {
        method: 'POST',
        headers: { 'X-Tab-Id': 'tab-s1' },
        body: { questionIndex: 0, selectedDisplayIndex: (correctIdx0 + 2) % 4 },
      }),
    ]);

    const accepted = concurrentResults.filter((r) => r.status === 200 && r.data.accepted);
    const rejected = concurrentResults.filter((r) => r.status === 409);
    assert.equal(accepted.length, 1);
    assert.equal(rejected.length, 2);
    assert.equal(accepted[0].data.nextQuestionIndex, 1);
    assert.ok(accepted[0].data.explanation);

    // Confirm Q1 unlocked (and Q2 is NOT created yet)
    assert.ok(
      env.db.prepare('SELECT id FROM participant_answers WHERE attempt_id = ? AND question_index = 1').get(att1Id)
    );
    assert.equal(
      env.db.prepare('SELECT id FROM participant_answers WHERE attempt_id = ? AND question_index = 2').get(att1Id),
      undefined
    );

    // Direct API call cannot modify Q0 or skip to Q2
    const modifyQ0 = await s1.client.request('/api/quiz/answer', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-s1' },
      body: { questionIndex: 0, selectedDisplayIndex: wrongIdx0 },
    });
    assert.equal(modifyQ0.status, 409);
    assert.equal(modifyQ0.data.error, 'INVALID_QUESTION_INDEX');

    const skipQ2 = await s1.client.request('/api/quiz/answer', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-s1' },
      body: { questionIndex: 2, selectedDisplayIndex: 0 },
    });
    assert.equal(skipQ2.status, 409);
    assert.equal(skipQ2.data.error, 'INVALID_QUESTION_INDEX');

    // Now submit INCORRECT first selection on Q1 -> immediate TERMINATED with INCORRECT_ANSWER
    const slot1 = env.db
      .prepare('SELECT question_id, option_order_json FROM participant_answers WHERE attempt_id = ? AND question_index = 1')
      .get(att1Id);
    const q1 = env.db.prepare('SELECT correct_option FROM quiz_questions WHERE id = ?').get(slot1.question_id);
    const correctIdx1 = JSON.parse(slot1.option_order_json).indexOf(q1.correct_option);
    const wrongIdx1 = (correctIdx1 + 1) % 4;

    const wrongQ1 = await s1.client.request('/api/quiz/answer', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-s1' },
      body: { questionIndex: 1, selectedDisplayIndex: wrongIdx1 },
    });
    assert.equal(wrongQ1.status, 200);
    assert.equal(wrongQ1.data.isCorrect, false);
    assert.equal(wrongQ1.data.terminated, true);
    assert.equal(wrongQ1.data.status, 'TERMINATED');
    assert.equal(wrongQ1.data.terminationReason, 'INCORRECT_ANSWER');
    assert.equal(
      wrongQ1.data.message,
      'EXAM TERMINATED – Your selected answer is incorrect. Your exam has been permanently closed.'
    );

    // Refresh, heartbeat, or re-submit cannot resume or change Q1
    const afterRefresh = await s1.client.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-s1' },
    });
    assert.equal(afterRefresh.status, 200);
    assert.equal(afterRefresh.data.finished, true);
    assert.equal(afterRefresh.data.status, 'TERMINATED');
    assert.equal(afterRefresh.data.question, undefined);

    const hbAfter = await s1.client.request('/api/quiz/heartbeat', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-s1' },
    });
    assert.equal(hbAfter.status, 200);
    assert.equal(hbAfter.data.finished, true);
    assert.equal(hbAfter.data.status, 'TERMINATED');

    const retryQ1 = await s1.client.request('/api/quiz/answer', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-s1' },
      body: { questionIndex: 1, selectedDisplayIndex: correctIdx1 },
    });
    assert.equal(retryQ1.status, 409);
    assert.equal(retryQ1.data.error, 'ATTEMPT_CLOSED');

    const restartBlocked = await s1.client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-s1' },
    });
    assert.equal(restartBlocked.status, 409);

    // Recorded permanently in participant_answers, quiz_attempts, and security_events
    const savedAns1 = env.db
      .prepare('SELECT status, is_correct, selected_display_index FROM participant_answers WHERE attempt_id = ? AND question_index = 1')
      .get(att1Id);
    assert.equal(savedAns1.status, 'ANSWERED');
    assert.equal(savedAns1.is_correct, 0);
    assert.equal(savedAns1.selected_display_index, wrongIdx1);

    const results = await s1.client.request('/api/quiz/results');
    assert.equal(results.status, 200);
    assert.equal(results.data.attempt.status, 'TERMINATED');
    assert.equal(results.data.attempt.terminationReason, 'INCORRECT_ANSWER');
    assert.equal(results.data.attempt.correctCount, 1);
    assert.equal(results.data.attempt.incorrectCount, 1);

    const secRes = await env.admin.request('/api/admin/security-events?eventType=INCORRECT_ANSWER');
    assert.equal(secRes.status, 200);
    assert.equal(secRes.data.events.length, 1);
    assert.equal(secRes.data.events[0].participant_code, s1.participantCode);
  } finally {
    env.close();
  }
});

test('Screenshot detection & logging: PrintScreen, Ctrl+P, capture shortcuts, dedup, admin counters/filter, termination, and practice isolation', async () => {
  const env = await setupEnv();
  try {
    // Verify client shortcut detection covers PrintScreen (key, code, keyCode=44), Ctrl+P, and Ctrl+Shift+S
    assert.equal(isScanShortcut({ key: 'PrintScreen' })?.eventType, 'SCREENSHOT_ATTEMPT');
    assert.equal(isScanShortcut({ key: '', code: 'PrintScreen' })?.eventType, 'SCREENSHOT_ATTEMPT');
    assert.equal(isScanShortcut({ key: 'Snapshot', keyCode: 44 })?.eventType, 'SCREENSHOT_ATTEMPT');
    assert.equal(isScanShortcut({ key: 'p', ctrlKey: true })?.signal, 'PRINT_SHORTCUT');
    assert.equal(isScanShortcut({ key: 'p', ctrlKey: true })?.eventType, 'SCREENSHOT_ATTEMPT');
    assert.equal(isScanShortcut({ key: 's', ctrlKey: true, shiftKey: true })?.eventType, 'SCREENSHOT_ATTEMPT');

    await env.admin.request('/api/admin/settings', {
      method: 'PUT',
      body: { maxViolations: 3 },
    });

    const s2 = await createStudent(env.app, 2);
    await s2.client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-shot' },
    });

    // 1. Rapid duplicate prevention: WINDOW_BLUR followed within 500ms by PrintScreen SCREENSHOT_ATTEMPT -> 1 strike total, upgraded to SCREENSHOT_ATTEMPT
    const blur1 = await s2.client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'WINDOW_BLUR' },
    });
    assert.equal(blur1.data.violationCount, 1);

    const printScreen = await s2.client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'SCREENSHOT_ATTEMPT', details: { signal: 'PRINTSCREEN_KEYUP' } },
    });
    assert.equal(printScreen.status, 200);
    assert.equal(printScreen.data.upgradedFromBlur, true);
    assert.equal(printScreen.data.violationCount, 1);
    assert.equal(printScreen.data.terminated, false);

    // Rapid second PrintScreen within 500ms -> deduplicated
    const dupPrintScreen = await s2.client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'SCREENSHOT_ATTEMPT', details: { signal: 'PRINTSCREEN_KEY' } },
    });
    assert.equal(dupPrintScreen.data.deduplicated, true);
    assert.equal(dupPrintScreen.data.violationCount, 1);

    // 2. Ctrl + P screenshot attempt (after >500ms) -> violationCount = 2
    env.db.prepare('UPDATE security_events SET created_at = created_at - 2000').run();
    const ctrlP = await s2.client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'SCREENSHOT_ATTEMPT', details: { signal: 'PRINT_SHORTCUT', key: 'Ctrl/Cmd+P' } },
    });
    assert.equal(ctrlP.status, 200);
    assert.equal(ctrlP.data.violationCount, 2);
    assert.equal(ctrlP.data.terminated, false);

    // 3. Supported browser capture (getDisplayMedia) -> reaches maxViolations=3 & terminates immediately
    env.db.prepare('UPDATE security_events SET created_at = created_at - 2000').run();
    const captureApi = await s2.client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'SCREENSHOT_ATTEMPT', details: { signal: 'DISPLAY_CAPTURE_API' } },
    });
    assert.equal(captureApi.status, 200);
    assert.equal(captureApi.data.violationCount, 3);
    assert.equal(captureApi.data.terminated, true);

    // 4. Verify Admin Overview counters & Screenshot Attempts filter with participant, session, timestamp, termination reason
    const [overviewRes, screenshotEventsRes] = await Promise.all([
      env.admin.request('/api/admin/overview'),
      env.admin.request('/api/admin/security-events?category=screenshot'),
    ]);

    assert.equal(overviewRes.status, 200);
    assert.equal(overviewRes.data.stats.screenshot_events, 3);
    assert.equal(overviewRes.data.stats.print_events, 1);
    assert.equal(overviewRes.data.stats.total_violations, 3);

    assert.equal(screenshotEventsRes.status, 200);
    assert.equal(screenshotEventsRes.data.events.length, 3);
    const ev0 = screenshotEventsRes.data.events[0];
    assert.equal(ev0.participant_code, s2.participantCode);
    assert.equal(ev0.exam_session_number, 1);
    assert.ok(ev0.created_at > 0);
    assert.ok(ev0.termination_reason.includes('SCREENSHOT_ATTEMPT'));

    // 5. Practice Mode remains completely isolated from security_events
    const eventsBeforePractice = env.db.prepare('SELECT COUNT(*) AS cnt FROM security_events').get().cnt;
    const pracStart = await env.admin.request('/api/admin/practice/start', { method: 'POST', body: {} });
    assert.equal(pracStart.status, 201);
    assert.equal(env.db.prepare('SELECT COUNT(*) AS cnt FROM security_events').get().cnt, eventsBeforePractice);
  } finally {
    env.close();
  }
});

test('Immediate Exam Termination on Timeout: Official Exam + Admin Practice Mode + Admin Logs + UI message', async () => {
  const env = await setupEnv();
  try {
    const TIMEOUT_MSG =
      'EXAM TERMINATED – Time expired. You failed to answer the question within 30 seconds. Your exam has been permanently closed.';

    // Verify ResultsPage.jsx & AdminPracticePage.jsx render exact timeout message
    const resultsPageSrc = fs.readFileSync(path.join(ROOT_DIR, 'client/src/pages/ResultsPage.jsx'), 'utf8');
    const practicePageSrc = fs.readFileSync(path.join(ROOT_DIR, 'client/src/pages/AdminPracticePage.jsx'), 'utf8');
    assert.equal(resultsPageSrc.includes(TIMEOUT_MSG), true);
    assert.equal(practicePageSrc.includes(TIMEOUT_MSG), true);

    // 1. Official Exam: start attempt on Q0 and let 30s deadline expire without answering
    const s = await createStudent(env.app, 9);
    const startRes = await s.client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-timeout-official' },
    });
    assert.equal(startRes.status, 201);
    const attemptId = startRes.data.state.attemptId;

    // Simulate server clock passing 30s deadline (client timer tampering cannot override server DB deadline)
    const past = Date.now() - 35_000;
    env.db
      .prepare(
        'UPDATE participant_answers SET question_started_at = ?, question_deadline_at = ? WHERE attempt_id = ? AND question_index = 0'
      )
      .run(past, past + 30_000, attemptId);

    // Late answer attempt -> immediately rejected with QUESTION_EXPIRED & exact timeout message, and terminates attempt
    const lateAnswer = await s.client.request('/api/quiz/answer', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-timeout-official' },
      body: {
        questionIndex: 0,
        selectedDisplayIndex: 0,
      },
    });
    assert.equal(lateAnswer.status, 409);
    assert.equal(lateAnswer.data.error, 'QUESTION_EXPIRED');
    assert.equal(lateAnswer.data.message, TIMEOUT_MSG);

    // Verify DB persisted TERMINATED, QUESTION_TIMEOUT, completed_at, and Q0 TIMEOUT with Q1 still locked (never created)
    const attemptRow = env.db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
    assert.equal(attemptRow.status, 'TERMINATED');
    assert.equal(attemptRow.termination_reason, 'QUESTION_TIMEOUT');
    assert.ok(attemptRow.completed_at > 0);
    assert.equal(attemptRow.current_question_index, 0);

    const answerRows = env.db
      .prepare('SELECT * FROM participant_answers WHERE attempt_id = ? ORDER BY question_index ASC')
      .all(attemptId);
    assert.equal(answerRows.length, 1);
    assert.equal(answerRows[0].question_index, 0);
    assert.equal(answerRows[0].status, 'TIMEOUT');

    // Refresh (/current), heartbeat, restart (/start), and skip-question (/answer Q1) never restore or advance
    const currentAfterTimeout = await s.client.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-timeout-official' },
    });
    assert.equal(currentAfterTimeout.status, 200);
    assert.equal(currentAfterTimeout.data.finished, true);
    assert.equal(currentAfterTimeout.data.status, 'TERMINATED');
    assert.equal(currentAfterTimeout.data.terminationReason, 'QUESTION_TIMEOUT');
    assert.equal(currentAfterTimeout.data.question, undefined);

    const hbAfterTimeout = await s.client.request('/api/quiz/heartbeat', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-timeout-official' },
    });
    assert.equal(hbAfterTimeout.status, 200);
    assert.equal(hbAfterTimeout.data.finished, true);
    assert.equal(hbAfterTimeout.data.terminationReason, 'QUESTION_TIMEOUT');

    const skipQ1 = await s.client.request('/api/quiz/answer', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-timeout-official' },
      body: { questionIndex: 1, selectedDisplayIndex: 0 },
    });
    assert.equal(skipQ1.status, 409);
    assert.equal(skipQ1.data.error, 'ATTEMPT_CLOSED');

    const resumeAttempt = await s.client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-timeout-official' },
    });
    assert.equal(resumeAttempt.status, 409);
    assert.equal(resumeAttempt.data.error, 'ATTEMPT_ALREADY_COMPLETED');

    // Verify Admin Attempt Logs & Security Events record QUESTION_TIMEOUT with participant ID, session number, question number, and timestamp
    const [adminAttemptsRes, adminEventsRes] = await Promise.all([
      env.admin.request('/api/admin/attempts'),
      env.admin.request('/api/admin/security-events'),
    ]);
    assert.equal(adminAttemptsRes.status, 200);
    const officialLog = adminAttemptsRes.data.attempts.find((a) => a.id === attemptId);
    assert.ok(officialLog);
    assert.equal(officialLog.status, 'TERMINATED');
    assert.equal(officialLog.termination_reason, 'QUESTION_TIMEOUT');
    assert.equal(officialLog.participant_code, s.participantCode);
    assert.equal(officialLog.exam_session_number, 1);
    assert.ok(officialLog.completed_at > 0);

    assert.equal(adminEventsRes.status, 200);
    const timeoutEvent = adminEventsRes.data.events.find((e) => e.event_type === 'QUESTION_TIMEOUT');
    assert.ok(timeoutEvent);
    assert.equal(timeoutEvent.participant_code, s.participantCode);
    assert.equal(timeoutEvent.exam_session_number, 1);
    assert.ok(timeoutEvent.created_at > 0);
    const evDetails = JSON.parse(timeoutEvent.details_json);
    assert.equal(evDetails.questionNumber, 1);
    assert.equal(evDetails.reason, 'QUESTION_TIMEOUT');

    // 2. Admin Practice Mode: expire Q0 deadline -> immediately TERMINATED with QUESTION_TIMEOUT, Q1 locked, isolated from official DB
    const officialAttemptsCountBefore = env.db.prepare('SELECT COUNT(*) AS cnt FROM quiz_attempts').get().cnt;
    const securityEventsCountBefore = env.db.prepare('SELECT COUNT(*) AS cnt FROM security_events').get().cnt;

    const pStart = await env.admin.request('/api/admin/practice/start', {
      method: 'POST',
      body: { restart: true },
    });
    assert.equal(pStart.status, 201);
    const pAttemptId = pStart.data.state.practiceAttemptId;

    env.db
      .prepare(
        'UPDATE practice_answers SET question_started_at = ?, question_deadline_at = ? WHERE practice_attempt_id = ? AND question_index = 0'
      )
      .run(past, past + 30_000, pAttemptId);

    const pLateAnswer = await env.admin.request('/api/admin/practice/answer', {
      method: 'POST',
      body: { practiceAttemptId: pAttemptId, questionIndex: 0, selectedDisplayIndex: 0 },
    });
    assert.equal(pLateAnswer.status, 409);
    assert.equal(pLateAnswer.data.error, 'QUESTION_EXPIRED');
    assert.equal(pLateAnswer.data.message, TIMEOUT_MSG);

    // Practice attempt cannot resume or restore terminated run; results confirm TERMINATED + QUESTION_TIMEOUT
    const pAfterTimeout = await env.admin.request('/api/admin/practice/current');
    assert.equal(pAfterTimeout.status, 200);
    assert.equal(pAfterTimeout.data.hasActivePractice, false);
    assert.equal(pAfterTimeout.data.question, undefined);

    const pResults = await env.admin.request(`/api/admin/practice/results?practiceAttemptId=${pAttemptId}`);
    assert.equal(pResults.status, 200);
    assert.equal(pResults.data.attempt.status, 'TERMINATED');
    assert.equal(pResults.data.attempt.terminationReason, 'QUESTION_TIMEOUT');
    assert.equal(pResults.data.answerReview.length, 1);
    assert.equal(pResults.data.answerReview[0].status, 'TIMEOUT');

    const pResumeBlocked = await env.admin.request('/api/admin/practice/answer', {
      method: 'POST',
      body: { practiceAttemptId: pAttemptId, questionIndex: 1, selectedDisplayIndex: 0 },
    });
    assert.equal(pResumeBlocked.status, 409);
    assert.equal(pResumeBlocked.data.error, 'PRACTICE_CLOSED');

    // Verify official records untouched by practice timeout
    assert.equal(env.db.prepare('SELECT COUNT(*) AS cnt FROM quiz_attempts').get().cnt, officialAttemptsCountBefore);
    assert.equal(env.db.prepare('SELECT COUNT(*) AS cnt FROM security_events').get().cnt, securityEventsCountBefore);
  } finally {
    env.close();
  }
});
