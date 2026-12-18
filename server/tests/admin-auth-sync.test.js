import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { DEFAULT_ADMIN_PASSWORD, buildAdminSeedConfig } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';
import { syncConfiguredAdministrator } from '../src/db/seed.js';
import { hashPassword, verifyPassword } from '../src/utils/crypto.js';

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
      const setCookieHeader = res.getHeader('set-cookie');
      const setCookies = Array.isArray(setCookieHeader)
        ? setCookieHeader
        : setCookieHeader
          ? [String(setCookieHeader)]
          : [];
      origEnd(chunk, encoding, cb);
      resolve({ status: res.statusCode, data, setCookies });
    };

    app.handle(req, res, (err) => {
      if (err) reject(err);
    });

    if (rawBody) req.push(rawBody);
    req.push(null);
  });
}

test('buildAdminSeedConfig strips quotes/whitespace and tracks explicit Render overrides', () => {
  const cleanCfg = buildAdminSeedConfig({
    ADMIN_USERNAME: ' "LeadAdmin" ',
    ADMIN_EMAIL: " 'Lead@AWSClub.EDU' ",
    ADMIN_FULL_NAME: ' "Lead Organizer" ',
    ADMIN_PASSWORD: ' "RenderStrongPass!2026" ',
  });

  assert.equal(cleanCfg.username, 'leadadmin');
  assert.equal(cleanCfg.email, 'lead@awsclub.edu');
  assert.equal(cleanCfg.fullName, 'Lead Organizer');
  assert.equal(cleanCfg.password, 'RenderStrongPass!2026');
  assert.equal(cleanCfg.hasExplicitUsername, true);
  assert.equal(cleanCfg.hasExplicitEmail, true);
  assert.equal(cleanCfg.hasExplicitFullName, true);
  assert.equal(cleanCfg.hasExplicitPassword, true);

  const fallbackCfg = buildAdminSeedConfig({});
  assert.equal(fallbackCfg.username, 'cloudadmin');
  assert.equal(fallbackCfg.password, DEFAULT_ADMIN_PASSWORD);
  assert.equal(fallbackCfg.hasExplicitUsername, false);
  assert.equal(fallbackCfg.hasExplicitPassword, false);
});

test('Administrator login: syncs stale migrated/default admin password in-place, handles case/whitespace, preserves participants, and avoids duplicate admins or secret logs', async () => {
  const db = createDatabase(':memory:');
  const app = createApp({ db });
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));

  try {
    await app.ready;
    const now = Date.now();

    // Seed a participant record + verified state to prove participant data is never touched
    await db.run(
      `INSERT INTO participants (
        full_name, email, normalized_email, mobile_number, normalized_mobile,
        college_name, normalized_college_name, department, academic_year,
        college_roll_number, normalized_roll_number, participant_code, password_hash,
        email_verified, mobile_verified, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`,
      'Preserved Student',
      'student@uni.edu',
      'student@uni.edu',
      '9876543210',
      '+919876543210',
      'AWS College',
      'aws college',
      'CSE',
      '3rd Year',
      '22CS101',
      '22CS101',
      'STU-101',
      hashPassword('StudentPass!1'),
      now,
      now
    );

    // 1. Simulate stale migrated DB row (mixed-case username/email and old default password)
    await db.run(
      `UPDATE administrators
       SET username = ?, email = ?, full_name = ?, password_hash = ?
       WHERE id = 1`,
      ' OldCloudAdmin ',
      'OLD@AWSCLUB.EDU',
      'Old Organizer',
      hashPassword('OldStalePassword!99')
    );

    // Login with updated Render username/password fails before sync
    const failedBeforeSync = await dispatchJson(app, {
      method: 'POST',
      path: '/api/admin/login',
      body: { username: 'newrenderadmin', password: 'NewRenderPassword!2026' },
    });
    assert.equal(failedBeforeSync.status, 401);
    assert.equal(failedBeforeSync.data.error, 'INVALID_ADMIN_CREDENTIALS');

    // Login with stale row containing uppercase/whitespace still works via LOWER(TRIM(...))
    const staleCaseLogin = await dispatchJson(app, {
      method: 'POST',
      path: '/api/admin/login',
      body: { username: 'oldcloudadmin', password: 'OldStalePassword!99' },
    });
    assert.equal(staleCaseLogin.status, 200);
    const oldSessionCookie = staleCaseLogin.setCookies[0].split(';')[0];

    // 2. Sync with updated Render environment credentials -> updates row #1 in-place (zero duplicates) & revokes old admin session
    const renderEnvAdmin = buildAdminSeedConfig({
      ADMIN_USERNAME: ' NewRenderAdmin ',
      ADMIN_EMAIL: 'Organizer@AWSClub.edu',
      ADMIN_FULL_NAME: 'Event Lead',
      ADMIN_PASSWORD: 'NewRenderPassword!2026',
    });

    const syncRes = await syncConfiguredAdministrator(db, {
      adminSeed: renderEnvAdmin,
      log: (msg) => logs.push(msg),
    });
    assert.equal(syncRes.action, 'updated');
    assert.equal(syncRes.adminId, 1);
    assert.deepEqual(syncRes.updatedFields, ['username', 'email', 'full_name', 'password']);

    // Old admin session is revoked after password update
    const oldSessionCheck = await dispatchJson(app, {
      method: 'GET',
      path: '/api/admin/me',
      headers: { cookie: oldSessionCookie },
    });
    assert.equal(oldSessionCheck.status, 401);

    // Only 1 administrator exists (no duplicate admin rows created)
    const adminRows = await db.all('SELECT id, username, email, full_name, password_hash FROM administrators');
    assert.equal(adminRows.length, 1);
    assert.equal(adminRows[0].username, 'newrenderadmin');
    assert.equal(adminRows[0].email, 'organizer@awsclub.edu');
    assert.equal(verifyPassword('NewRenderPassword!2026', adminRows[0].password_hash), true);

    // 3. Re-running sync when already up to date performs zero unnecessary updates
    const idempotentSync = await syncConfiguredAdministrator(db, {
      adminSeed: renderEnvAdmin,
      log: (msg) => logs.push(msg),
    });
    assert.equal(idempotentSync.action, 'unchanged');

    // 4. Safety check: if ADMIN_PASSWORD is missing in env (falls back to default), never overwrite custom password automatically
    const missingEnvPass = buildAdminSeedConfig({});
    const safeNoDowngrade = await syncConfiguredAdministrator(db, {
      adminSeed: missingEnvPass,
      log: (msg) => logs.push(msg),
    });
    assert.equal(safeNoDowngrade.action, 'unchanged');

    // 5. Login succeeds with both username (mixed case/spaces) and email
    const usernameLogin = await dispatchJson(app, {
      method: 'POST',
      path: '/api/admin/login',
      body: { username: '  NewRenderAdmin ', password: 'NewRenderPassword!2026' },
    });
    assert.equal(usernameLogin.status, 200);
    assert.equal(usernameLogin.data.authenticated, true);
    assert.equal(usernameLogin.data.admin.username, 'newrenderadmin');

    const emailLogin = await dispatchJson(app, {
      method: 'POST',
      path: '/api/admin/login',
      body: { username: 'ORGANIZER@AWSCLUB.EDU', password: 'NewRenderPassword!2026' },
    });
    assert.equal(emailLogin.status, 200);
    assert.equal(emailLogin.data.authenticated, true);

    const cookiePair = emailLogin.setCookies[0].split(';')[0];
    const meRes = await dispatchJson(app, {
      method: 'GET',
      path: '/api/admin/me',
      headers: { cookie: cookiePair },
    });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.data.admin.fullName, 'Event Lead');

    // 6. Wrong password still fails cleanly
    const wrongPassLogin = await dispatchJson(app, {
      method: 'POST',
      path: '/api/admin/login',
      body: { username: 'newrenderadmin', password: 'WrongPassword!123' },
    });
    assert.equal(wrongPassLogin.status, 401);
    assert.equal(wrongPassLogin.data.error, 'INVALID_ADMIN_CREDENTIALS');

    // 7. Participant records remain completely untouched
    const studentCount = await db.get('SELECT COUNT(*) AS cnt FROM participants');
    assert.equal(studentCount.cnt, 1);

    // 8. Logs never contain raw passwords or scrypt hashes
    const joinedLogs = logs.join('\n');
    assert.equal(joinedLogs.includes('NewRenderPassword!2026'), false);
    assert.equal(joinedLogs.includes('OldStalePassword!99'), false);
    assert.equal(joinedLogs.includes(adminRows[0].password_hash), false);
  } finally {
    console.log = origLog;
    app.examEventsHub?.closeAll();
    db.close();
  }
});
