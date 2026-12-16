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
  const admin = new CookieClient(app);
  const login = await admin.request('/api/admin/login', {
    method: 'POST',
    body: { username: config.adminSeed.username, password: config.adminSeed.password },
  });
  assert.equal(login.status, 200);
  const startExam = await admin.request('/api/admin/exam/start', { method: 'POST' });
  assert.equal(startExam.status, 200);
  return { db, app, admin, close: () => db.close() };
}

async function createLoggedInParticipant(app, idx) {
  const client = new CookieClient(app);
  const email = `secuser${idx}@college.edu`;
  const participantCode = `SEC-${100 + idx}`;
  const password = 'StrongPassword!2026';

  const reg = await client.request('/api/auth/register', {
    method: 'POST',
    body: {
      fullName: `Security Tester ${idx}`,
      email,
      mobileNumber: `98765005${String(idx).padStart(2, '0')}`,
      collegeName: 'AWS Security College',
      department: 'Cyber',
      academicYear: '4th Year',
      collegeRollNumber: `22SEC${100 + idx}`,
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

  return { client, email, participantCode, password };
}

test('Security E2E: every individual violation event type is logged and counted', async () => {
  const env = await setupEnv();
  try {
    // Allow enough violations to test all 12 event types on a single run (set maxViolations = 15)
    const setRes = await env.admin.request('/api/admin/settings', {
      method: 'PUT',
      body: { maxViolations: 15 },
    });
    assert.equal(setRes.status, 200);

    const { client, email, password } = await createLoggedInParticipant(env.app, 1);
    const startRes = await client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-main' },
    });
    assert.equal(startRes.status, 201);

    const clientEvents = [
      'WINDOW_BLUR',
      'COPY_ATTEMPT',
      'CUT_ATTEMPT',
      'PASTE_ATTEMPT',
      'CONTEXT_MENU',
      'SCREENSHOT_ATTEMPT',
      'PRINT_ATTEMPT',
      'DEVTOOLS_SHORTCUT',
      'NAVIGATION_ATTEMPT',
      'GOOGLE_SCAN_ATTEMPT',
    ];

    let expectedCount = 0;
    for (const eventType of clientEvents) {
      // Advance prior WINDOW_BLUR/GOOGLE_SCAN_ATTEMPT timestamp so events aren't deduplicated
      env.db.prepare('UPDATE security_events SET created_at = created_at - 1000').run();
      expectedCount += 1;
      const res = await client.request('/api/quiz/security-event', {
        method: 'POST',
        body: { eventType, details: { testedEvent: eventType } },
      });
      assert.equal(res.status, 200);
      assert.equal(res.data.deduplicated, false);
      assert.equal(res.data.violationCount, expectedCount);
      assert.equal(res.data.terminated, false);
    }

    // Also test CONCURRENT_TAB directly via second tab ID
    const concTab = await client.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-second' },
    });
    assert.equal(concTab.status, 409);
    assert.equal(concTab.data.error, 'CONCURRENT_TAB_LOCKED');
    expectedCount += 1;

    // Also test CONCURRENT_SESSION directly via second authenticated session
    const otherClient = new CookieClient(env.app);
    await otherClient.request('/api/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    const concSession = await otherClient.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-other-device' },
    });
    assert.equal(concSession.status, 409);
    assert.equal(concSession.data.error, 'CONCURRENT_SESSION_LOCKED');
    expectedCount += 1;

    // Finally test TAB_SWITCH which immediately terminates regardless of maxViolations=15
    env.db.prepare('UPDATE security_events SET created_at = created_at - 1000').run();
    expectedCount += 1;
    const tabSwitchRes = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'TAB_SWITCH', details: { testedEvent: 'TAB_SWITCH' } },
    });
    assert.equal(tabSwitchRes.status, 200);
    assert.equal(tabSwitchRes.data.violationCount, expectedCount);
    assert.equal(tabSwitchRes.data.terminated, true);

    const eventsRes = await env.admin.request('/api/admin/security-events');
    assert.equal(eventsRes.status, 200);
    const recordedTypes = new Set(eventsRes.data.events.map((e) => e.event_type));

    for (const eventType of [...clientEvents, 'TAB_SWITCH', 'CONCURRENT_TAB', 'CONCURRENT_SESSION']) {
      assert.ok(recordedTypes.has(eventType), `Missing recorded security event: ${eventType}`);
    }

    const attempt = env.db.prepare('SELECT violation_count FROM quiz_attempts WHERE is_valid_slot = 1').get();
    assert.equal(attempt.violation_count, expectedCount);
  } finally {
    env.close();
  }
});

test('Security E2E: max_violations = 1 terminates immediately on the first violation', async () => {
  const env = await setupEnv();
  try {
    await env.admin.request('/api/admin/settings', {
      method: 'PUT',
      body: { maxViolations: 1 },
    });

    const { client } = await createLoggedInParticipant(env.app, 2);
    await client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-strict' },
    });

    const firstViolation = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'TAB_SWITCH' },
    });
    assert.equal(firstViolation.status, 200);
    assert.equal(firstViolation.data.violationCount, 1);
    assert.equal(firstViolation.data.maxViolations, 1);
    assert.equal(firstViolation.data.terminated, true);

    const submitAfter = await client.request('/api/quiz/answer', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-strict' },
      body: { questionIndex: 0, selectedDisplayIndex: 0 },
    });
    assert.equal(submitAfter.status, 409);
    assert.equal(submitAfter.data.error, 'ATTEMPT_CLOSED');
  } finally {
    env.close();
  }
});

test('Security E2E: max_violations = 3 terminates only on 3rd violation, blocks re-entry, preserves admin view & audit logs', async () => {
  const env = await setupEnv();
  try {
    await env.admin.request('/api/admin/settings', {
      method: 'PUT',
      body: { maxViolations: 3 },
    });

    const { client, email, password, participantCode } = await createLoggedInParticipant(env.app, 3);
    await client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-three' },
    });

    // Violation 1 -> NOT terminated
    const v1 = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'COPY_ATTEMPT' },
    });
    assert.equal(v1.data.violationCount, 1);
    assert.equal(v1.data.terminated, false);

    // Violation 2 -> NOT terminated
    const v2 = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'SCREENSHOT_ATTEMPT' },
    });
    assert.equal(v2.data.violationCount, 2);
    assert.equal(v2.data.terminated, false);

    // Quiz still active after 2 violations
    const stillActive = await client.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-three' },
    });
    assert.equal(stillActive.data.finished, false);
    assert.equal(stillActive.data.violationCount, 2);

    // Violation 3 -> TERMINATED immediately
    const v3 = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'TAB_SWITCH' },
    });
    assert.equal(v3.data.violationCount, 3);
    assert.equal(v3.data.terminated, true);

    // 5a. Refreshing cannot re-enter quiz (returns finished: true, no question payload)
    const afterRefresh = await client.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-three' },
    });
    assert.equal(afterRefresh.status, 200);
    assert.equal(afterRefresh.data.finished, true);
    assert.equal(afterRefresh.data.status, 'TERMINATED');
    assert.equal(afterRefresh.data.question, undefined);

    // 5b. Starting again is blocked
    const restartBlocked = await client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-three' },
    });
    assert.equal(restartBlocked.status, 409);
    assert.equal(restartBlocked.data.error, 'ATTEMPT_ALREADY_COMPLETED');

    // 5c. Logout -> login -> opening another tab still cannot re-enter terminated attempt
    await client.request('/api/auth/logout', { method: 'POST' });
    const relogin = await client.request('/api/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    assert.equal(relogin.status, 200);
    assert.equal(relogin.data.attemptSummary.status, 'TERMINATED');

    const newTabStart = await client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-brand-new' },
    });
    assert.equal(newTabStart.status, 409);
    assert.equal(newTabStart.data.error, 'ATTEMPT_ALREADY_COMPLETED');

    const newTabCurrent = await client.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-brand-new' },
    });
    assert.equal(newTabCurrent.status, 200);
    assert.equal(newTabCurrent.data.finished, true);
    assert.equal(newTabCurrent.data.status, 'TERMINATED');

    // 6. Verify Admin Dashboard endpoints show exact violation count & TERMINATED status
    const [adminAttempts, adminParticipants, adminOverview, adminEvents] = await Promise.all([
      env.admin.request('/api/admin/attempts'),
      env.admin.request('/api/admin/participants'),
      env.admin.request('/api/admin/overview'),
      env.admin.request('/api/admin/security-events'),
    ]);

    const attRow = adminAttempts.data.attempts.find((a) => a.participant_code === participantCode);
    assert.ok(attRow);
    assert.equal(attRow.status, 'TERMINATED');
    assert.equal(attRow.violation_count, 3);
    assert.equal(attRow.is_flagged, 1);

    const partRow = adminParticipants.data.participants.find((p) => p.participant_code === participantCode);
    assert.ok(partRow);
    assert.equal(partRow.attempt_status, 'TERMINATED');
    assert.equal(partRow.violation_count, 3);

    assert.equal(adminOverview.data.stats.terminated_attempts, 1);
    assert.equal(adminOverview.data.stats.flagged_attempts, 1);
    assert.equal(adminEvents.data.events.filter((e) => e.participant_code === participantCode).length, 3);

    // 7. Resetting attempt preserves archived history & admin audit logs
    const resetRes = await env.admin.request(`/api/admin/attempts/${attRow.id}/reset`, {
      method: 'POST',
      body: { reason: 'E2E audit history preservation verification' },
    });
    assert.equal(resetRes.status, 200);

    const allAttemptsAfterReset = await env.admin.request('/api/admin/attempts');
    const archivedRow = allAttemptsAfterReset.data.attempts.find((a) => a.id === attRow.id);
    assert.ok(archivedRow);
    assert.equal(archivedRow.is_valid_slot, 0);
    assert.equal(archivedRow.status, 'TERMINATED');
    assert.equal(archivedRow.violation_count, 3);

    const auditLogs = await env.admin.request('/api/admin/audit-logs');
    assert.equal(auditLogs.status, 200);
    const resetAudit = auditLogs.data.logs.find((l) => l.action === 'RESET_ATTEMPT');
    assert.ok(resetAudit);
    assert.equal(resetAudit.reason, 'E2E audit history preservation verification');

    const settingsAudit = auditLogs.data.logs.find((l) => l.action === 'UPDATE_SETTINGS');
    assert.ok(settingsAudit);
  } finally {
    env.close();
  }
});

test('Security E2E: first TAB_SWITCH immediately terminates attempt even with max_violations=3 and prior WINDOW_BLUR', async () => {
  const env = await setupEnv();
  try {
    await env.admin.request('/api/admin/settings', {
      method: 'PUT',
      body: { maxViolations: 3 },
    });

    const { client } = await createLoggedInParticipant(env.app, 4);
    await client.request('/api/quiz/start', {
      method: 'POST',
      headers: { 'X-Tab-Id': 'tab-instant' },
    });

    // Even if WINDOW_BLUR fires milliseconds earlier, TAB_SWITCH must NOT be suppressed and must terminate immediately
    const blurRes = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'WINDOW_BLUR' },
    });
    assert.equal(blurRes.data.terminated, false);

    const tabRes = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'TAB_SWITCH' },
    });
    assert.equal(tabRes.status, 200);
    assert.equal(tabRes.data.deduplicated, false);
    assert.equal(tabRes.data.terminated, true);

    const state = await client.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-instant' },
    });
    assert.equal(state.data.finished, true);
    assert.equal(state.data.status, 'TERMINATED');
  } finally {
    env.close();
  }
});
