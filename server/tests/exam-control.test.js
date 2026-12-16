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

class InMemoryCookieClient {
  constructor(app) {
    this.app = app;
    this.cookies = new Map();
  }

  cookieHeader() {
    if (this.cookies.size === 0) return '';
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  async request(path, { method = 'GET', body, headers = {} } = {}) {
    const reqHeaders = { ...headers };
    const cookie = this.cookieHeader();
    if (cookie) reqHeaders.Cookie = cookie;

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

  connectSse(path) {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.method = 'GET';
    req.url = path;
    req.headers = { accept: 'text/event-stream' };
    const cookie = this.cookieHeader();
    if (cookie) req.headers.cookie = cookie;
    req.connection = socket;
    req.socket = socket;

    const res = new ServerResponse(req);
    const events = [];
    const waiters = [];
    let buffer = '';

    const processChunk = (chunk, encoding) => {
      if (!chunk) return;
      const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk, encoding);
      buffer += str;
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const rawBlock = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (!rawBlock.trim() || rawBlock.startsWith(':')) continue;
        let eventName = 'message';
        let dataStr = '';
        for (const line of rawBlock.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
        }
        if (!dataStr) continue;
        const parsed = JSON.parse(dataStr);
        const ev = { event: eventName, data: parsed };
        events.push(ev);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i];
          if (w.predicate(ev)) {
            waiters.splice(i, 1);
            w.resolve(ev);
          }
        }
      }
    };

    res.write = (chunk, encoding, cb) => {
      processChunk(chunk, encoding);
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    };

    res.end = (chunk, encoding, cb) => {
      if (chunk) processChunk(chunk, encoding);
      res.writableEnded = true;
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return res;
    };

    this.app(req, res);
    queueMicrotask(() => req.push(null));

    return {
      events,
      waitFor(predicate, timeoutMs = 4000) {
        const existing = events.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
          }, timeoutMs);
          waiters.push({
            predicate,
            resolve: (ev) => {
              clearTimeout(timer);
              resolve(ev);
            },
          });
        });
      },
      close() {
        req.emit('close');
        res.emit('close');
      },
    };
  }
}

async function startInMemoryServer() {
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
    close: async () => {
      app.examEventsHub?.closeAll();
      db.close();
    },
  };
}

async function registerAndLoginStudent(app, idx) {
  const client = new InMemoryCookieClient(app);
  const email = `waiter${idx}@college.edu`;
  const participantCode = `WAIT-${100 + idx}`;
  const password = 'StrongPassword!2026';

  const reg = await client.request('/api/auth/register', {
    method: 'POST',
    body: {
      fullName: `Waiting Student ${idx}`,
      email,
      mobileNumber: `98765001${String(idx).padStart(2, '0')}`,
      collegeName: 'AWS Cloud University',
      department: 'CSE',
      academicYear: '3rd Year',
      collegeRollNumber: `22WAIT${100 + idx}`,
      participantCode,
      password,
    },
  });
  assert.equal(reg.status, 201);

  const otps = app._otpStore.get(email);
  assert.ok(otps?.emailOtp && otps?.mobileOtp);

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

  return { client, email, participantCode };
}

test('Exam Control E2E: Waiting Room lock, unauthorized block, CANCEL stays waiting, synchronized SSE multi-student start, refresh persistence, end exam & violations', async () => {
  const srv = await startInMemoryServer();
  const sseStreams = [];
  try {
    // 1. Two students open the portal before the exam starts
    const s1 = await registerAndLoginStudent(srv.app, 1);
    const s2 = await registerAndLoginStudent(srv.app, 2);

    const inst1 = await s1.client.request('/api/quiz/instructions');
    assert.equal(inst1.status, 200);
    assert.equal(inst1.data.examStatus, 'WAITING');
    assert.equal(inst1.data.settings.examStatus, 'WAITING');

    // 2. Students CANNOT access questions or exam APIs before organizer starts the exam
    for (const student of [s1, s2]) {
      const startBlocked = await student.client.request('/api/quiz/start', {
        method: 'POST',
        headers: { 'X-Tab-Id': 'tab-bypass' },
      });
      assert.equal(startBlocked.status, 403);
      assert.equal(startBlocked.data.error, 'EXAM_NOT_STARTED');

      const currentBlocked = await student.client.request('/api/quiz/current', {
        headers: { 'X-Tab-Id': 'tab-bypass' },
      });
      assert.equal(currentBlocked.status, 403);
      assert.equal(currentBlocked.data.error, 'EXAM_NOT_STARTED');

      const answerBlocked = await student.client.request('/api/quiz/answer', {
        method: 'POST',
        headers: { 'X-Tab-Id': 'tab-bypass' },
        body: { questionIndex: 0, selectedDisplayIndex: 0 },
      });
      assert.equal(answerBlocked.status, 403);
      assert.equal(answerBlocked.data.error, 'EXAM_NOT_STARTED');

      const hbBlocked = await student.client.request('/api/quiz/heartbeat', {
        method: 'POST',
        headers: { 'X-Tab-Id': 'tab-bypass' },
      });
      assert.equal(hbBlocked.status, 403);
      assert.equal(hbBlocked.data.error, 'EXAM_NOT_STARTED');

      const secBlocked = await student.client.request('/api/quiz/security-event', {
        method: 'POST',
        body: { eventType: 'TAB_SWITCH' },
      });
      assert.equal(secBlocked.status, 403);
      assert.equal(secBlocked.data.error, 'EXAM_NOT_STARTED');

      const resBlocked = await student.client.request('/api/quiz/results');
      assert.equal(resBlocked.status, 403);
      assert.equal(resBlocked.data.error, 'EXAM_NOT_STARTED');
    }

    // 7. Unauthorized users (anonymous and logged-in students) CANNOT start or end the exam
    const anonClient = new InMemoryCookieClient(srv.app);
    const anonStart = await anonClient.request('/api/admin/exam/start', { method: 'POST' });
    assert.equal(anonStart.status, 401);

    const studentStartAdmin = await s1.client.request('/api/admin/exam/start', { method: 'POST' });
    assert.equal(studentStartAdmin.status, 401);

    const studentEndAdmin = await s1.client.request('/api/admin/exam/end', { method: 'POST' });
    assert.equal(studentEndAdmin.status, 401);

    // Connect both students to real-time Waiting Room SSE
    const sse1 = s1.client.connectSse('/api/quiz/events');
    const sse2 = s2.client.connectSse('/api/quiz/events');
    sseStreams.push(sse1, sse2);

    const initEv1 = await sse1.waitFor((e) => e.event === 'exam_state');
    const initEv2 = await sse2.waitFor((e) => e.event === 'exam_state');
    assert.equal(initEv1.data.examStatus, 'WAITING');
    assert.equal(initEv2.data.examStatus, 'WAITING');

    // Admin logs in
    const admin = new InMemoryCookieClient(srv.app);
    const adminLogin = await admin.request('/api/admin/login', {
      method: 'POST',
      body: { username: config.adminSeed.username, password: config.adminSeed.password },
    });
    assert.equal(adminLogin.status, 200);

    // 3. Before OK (e.g. if Admin opens dialog & clicks CANCEL), exam remains WAITING and counts are accurate
    const preOverview = await admin.request('/api/admin/overview');
    assert.equal(preOverview.status, 200);
    assert.equal(preOverview.data.settings.examStatus, 'WAITING');
    assert.equal(preOverview.data.examCounts.registeredCount, 2);
    assert.equal(preOverview.data.examCounts.eligibleCount, 2);
    assert.equal(preOverview.data.examCounts.waitingCount, 2);
    assert.equal(preOverview.data.examCounts.liveWaitingConnectedCount, 2);
    assert.equal(srv.db.prepare('SELECT COUNT(*) AS cnt FROM quiz_attempts').get().cnt, 0);

    // 4 & 5. Admin clicks OK, START EXAM -> status becomes RUNNING, both students receive identical SSE start signal & Q1 timer
    const startExamRes = await admin.request('/api/admin/exam/start', { method: 'POST' });
    assert.equal(startExamRes.status, 200);
    assert.equal(startExamRes.data.started, true);
    assert.equal(startExamRes.data.examStatus, 'RUNNING');
    assert.equal(startExamRes.data.provisionedCount, 2);

    const [startedEv1, startedEv2] = await Promise.all([
      sse1.waitFor((e) => e.event === 'exam_started'),
      sse2.waitFor((e) => e.event === 'exam_started'),
    ]);
    assert.equal(startedEv1.data.examStatus, 'RUNNING');
    assert.equal(startedEv2.data.examStatus, 'RUNNING');
    assert.equal(startedEv1.data.examStartedAt, startExamRes.data.examStartedAt);
    assert.equal(startedEv2.data.examStartedAt, startExamRes.data.examStartedAt);

    // Both students claim Question 1 and verify identical official server start & deadline timestamps
    const [q1Start1, q1Start2] = await Promise.all([
      s1.client.request('/api/quiz/start', { method: 'POST', headers: { 'X-Tab-Id': 'tab-s1' } }),
      s2.client.request('/api/quiz/start', { method: 'POST', headers: { 'X-Tab-Id': 'tab-s2' } }),
    ]);
    assert.equal(q1Start1.status, 201);
    assert.equal(q1Start2.status, 201);
    assert.equal(q1Start1.data.state.questionNumber, 1);
    assert.equal(q1Start2.data.state.questionNumber, 1);
    assert.equal(q1Start1.data.state.startedAtMs, startExamRes.data.examStartedAt);
    assert.equal(q1Start2.data.state.startedAtMs, startExamRes.data.examStartedAt);
    assert.equal(q1Start1.data.state.questionDeadlineAtMs, q1Start2.data.state.questionDeadlineAtMs);

    // 6. Refreshing browser does NOT restart exam or reset Question 1 timer, and duplicate admin start is rejected
    const refreshS1 = await s1.client.request('/api/quiz/current', { headers: { 'X-Tab-Id': 'tab-s1' } });
    assert.equal(refreshS1.status, 200);
    assert.equal(refreshS1.data.attemptId, q1Start1.data.state.attemptId);
    assert.equal(refreshS1.data.questionDeadlineAtMs, q1Start1.data.state.questionDeadlineAtMs);

    const reStartS1 = await s1.client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-s1' },
    });
    assert.equal(reStartS1.status, 200);
    assert.equal(reStartS1.data.resumed, true);
    assert.equal(reStartS1.data.state.attemptId, q1Start1.data.state.attemptId);
    assert.equal(reStartS1.data.state.questionDeadlineAtMs, q1Start1.data.state.questionDeadlineAtMs);

    const dupAdminStart = await admin.request('/api/admin/exam/start', { method: 'POST' });
    assert.equal(dupAdminStart.status, 409);
    assert.equal(dupAdminStart.data.error, 'EXAM_ALREADY_RUNNING');

    // Late-entry BLOCK policy test: switch to BLOCK and verify latecomer is rejected while active students continue
    await admin.request('/api/admin/settings', {
      method: 'PUT',
      body: { lateEntryPolicy: 'BLOCK' },
    });
    const lateStudent = await registerAndLoginStudent(srv.app, 3);
    const lateBlocked = await lateStudent.client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-late' },
    });
    assert.equal(lateBlocked.status, 403);
    assert.equal(lateBlocked.data.error, 'LATE_ENTRY_BLOCKED');

    // 8. Existing security violation and termination features continue working while exam is RUNNING
    for (let i = 1; i <= 3; i += 1) {
      srv.db.prepare('UPDATE security_events SET created_at = created_at - 2000').run();
      const vRes = await s2.client.request('/api/quiz/security-event', {
        method: 'POST',
        body: { eventType: i === 3 ? 'GOOGLE_SCAN_ATTEMPT' : 'COPY_ATTEMPT' },
      });
      assert.equal(vRes.status, 200);
      assert.equal(vRes.data.violationCount, i);
      assert.equal(vRes.data.terminated, i === 3);
    }

    // Admin participants view shows active (s1), completed/terminated (s2), waiting (lateStudent)
    const partsRes = await admin.request('/api/admin/participants');
    assert.equal(partsRes.status, 200);
    const stageByCode = Object.fromEntries(partsRes.data.participants.map((p) => [p.participant_code, p.exam_stage]));
    assert.equal(stageByCode[s1.participantCode], 'ACTIVE');
    assert.equal(stageByCode[s2.participantCode], 'COMPLETED');
    assert.equal(stageByCode[lateStudent.participantCode], 'WAITING');

    // End Exam finalizes remaining active student (s1) and logs END_EXAM audit entry
    const endExamRes = await admin.request('/api/admin/exam/end', {
      method: 'POST',
      body: { reason: 'Official time concluded' },
    });
    assert.equal(endExamRes.status, 200);
    assert.equal(endExamRes.data.ended, true);
    assert.equal(endExamRes.data.finalizedActiveCount, 1);

    const endedEv1 = await sse1.waitFor((e) => e.event === 'exam_ended');
    assert.equal(endedEv1.data.examStatus, 'ENDED');

    const s1AfterEnd = await s1.client.request('/api/quiz/current', { headers: { 'X-Tab-Id': 'tab-s1' } });
    assert.equal(s1AfterEnd.status, 200);
    assert.equal(s1AfterEnd.data.finished, true);
    assert.equal(s1AfterEnd.data.status, 'COMPLETED');

    const auditLogs = await admin.request('/api/admin/audit-logs');
    const actions = auditLogs.data.logs.map((l) => l.action);
    assert.ok(actions.includes('START_EXAM'));
    assert.ok(actions.includes('END_EXAM'));
  } finally {
    for (const s of sseStreams) s.close();
    await srv.close();
  }
});

test('Strict sequence, configurable maxAttempts and maxExamSessions', async () => {
  const srv = await startInMemoryServer();
  try {
    const admin = new InMemoryCookieClient(srv.app);
    await admin.request('/api/admin/login', {
      method: 'POST',
      body: { username: config.adminSeed.username, password: config.adminSeed.password },
    });

    // Configure 2 attempts per participant and max 2 exam sessions
    const setRes = await admin.request('/api/admin/settings', {
      method: 'PUT',
      body: { maxAttempts: 2, maxExamSessions: 2 },
    });
    assert.equal(setRes.status, 200);
    assert.equal(setRes.data.settings.maxAttempts, 2);
    assert.equal(setRes.data.settings.maxExamSessions, 2);

    const s1 = await registerAndLoginStudent(srv.app, 10);
    await admin.request('/api/admin/exam/start', { method: 'POST' });

    const qStart = await s1.client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-seq' },
    });
    assert.equal(qStart.status, 201);
    assert.equal(qStart.data.state.questionIndex, 0);

    // Strict sequence: cannot skip to questionIndex 1 or 5 before solving questionIndex 0
    for (const skipIdx of [1, 5]) {
      const skipRes = await s1.client.request('/api/quiz/answer', {
        method: 'POST',
        headers: { 'X-Tab-Id': 'tab-seq' },
        body: { questionIndex: skipIdx, selectedDisplayIndex: 0 },
      });
      assert.equal(skipRes.status, 409);
      assert.equal(skipRes.data.error, 'INVALID_QUESTION_INDEX');
    }

    // Solve all 10 questions sequentially in Attempt #1
    const att1Id = qStart.data.state.attemptId;
    for (let idx = 0; idx < 10; idx += 1) {
      const slot = srv.db
        .prepare('SELECT question_id, option_order_json FROM participant_answers WHERE attempt_id = ? AND question_index = ?')
        .get(att1Id, idx);
      const q = srv.db.prepare('SELECT correct_option FROM quiz_questions WHERE id = ?').get(slot.question_id);
      const correctIdx = JSON.parse(slot.option_order_json).indexOf(q.correct_option);
      const res = await s1.client.request('/api/quiz/answer', {
        method: 'POST',
        headers: { 'X-Tab-Id': 'tab-seq' },
        body: { questionIndex: idx, selectedDisplayIndex: correctIdx },
      });
      assert.equal(res.data.accepted, true);
      assert.equal(res.data.finished, idx === 9);
    }

    // Attempt #2 is permitted since maxAttempts = 2
    const att2Start = await s1.client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-seq' },
    });
    assert.equal(att2Start.status, 201);
    assert.equal(att2Start.data.state.attemptId !== att1Id, true);

    // Finish Attempt #2 via timeout/completion, then Attempt #3 is blocked
    const att2Id = att2Start.data.state.attemptId;
    for (let idx = 0; idx < 10; idx += 1) {
      const slot = srv.db
        .prepare('SELECT question_id, option_order_json FROM participant_answers WHERE attempt_id = ? AND question_index = ?')
        .get(att2Id, idx);
      const q = srv.db.prepare('SELECT correct_option FROM quiz_questions WHERE id = ?').get(slot.question_id);
      const correctIdx = JSON.parse(slot.option_order_json).indexOf(q.correct_option);
      await s1.client.request('/api/quiz/answer', {
        method: 'POST',
        headers: { 'X-Tab-Id': 'tab-seq' },
        body: { questionIndex: idx, selectedDisplayIndex: correctIdx },
      });
    }

    const att3Blocked = await s1.client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-seq' },
    });
    assert.equal(att3Blocked.status, 409);
    assert.equal(att3Blocked.data.error, 'ATTEMPT_ALREADY_COMPLETED');

    // End Session #1 -> Prepare Session #2 -> Start Session #2 -> End Session #2 -> Session #3 blocked
    assert.equal((await admin.request('/api/admin/exam/end', { method: 'POST' })).status, 200);
    const prep2 = await admin.request('/api/admin/exam/new-session', { method: 'POST' });
    assert.equal(prep2.status, 200);
    assert.equal(prep2.data.examSessionNumber, 2);
    assert.equal(prep2.data.examStatus, 'WAITING');

    assert.equal((await admin.request('/api/admin/exam/start', { method: 'POST' })).status, 200);
    // Student can participate in Session #2
    const sess2Start = await s1.client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-seq' },
    });
    assert.equal(sess2Start.status, 201);

    assert.equal((await admin.request('/api/admin/exam/end', { method: 'POST' })).status, 200);
    const prep3Blocked = await admin.request('/api/admin/exam/new-session', { method: 'POST' });
    assert.equal(prep3Blocked.status, 409);
    assert.equal(prep3Blocked.data.error, 'MAX_EXAM_SESSIONS_REACHED');
  } finally {
    await srv.close();
  }
});
