import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import {
  detectSidePanelScan,
  isScanShortcut,
  isSuspiciousTextExtraction,
  matchScanDomElement,
} from '../../client/src/utils/googleScanDetector.js';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';
import { detectGoogleScannerUserAgent } from '../src/services/quizEngine.js';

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
  const email = `scanuser${idx}@college.edu`;
  const participantCode = `SCN-${100 + idx}`;
  const password = 'StrongPassword!2026';

  const reg = await client.request('/api/auth/register', {
    method: 'POST',
    body: {
      fullName: `Scan Tester ${idx}`,
      email,
      mobileNumber: `98765002${String(idx).padStart(2, '0')}`,
      collegeName: 'AWS Cloud College',
      department: 'CSE',
      academicYear: '3rd Year',
      collegeRollNumber: `22SCN${100 + idx}`,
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

test('Google Scan Detector: identifies Lens DOM overlays, Side Panel shrink (ignoring zoom/resize), shortcuts, and avoids accessibility/extension false positives', () => {
  // 1. Google Lens / extension DOM matching & false-positive prevention
  assert.equal(
    matchScanDomElement({ tagName: 'DIV', id: 'root', className: 'app' }),
    null
  );
  // Benign in-app UI inside #root should not false-positive
  assert.equal(
    matchScanDomElement({ tagName: 'DIV', className: 'screen-scan-info', isOutsideRoot: false }),
    null
  );
  // Benign small password manager / accessibility chrome-extension iframe should not false-positive
  assert.equal(
    matchScanDomElement({
      tagName: 'IFRAME',
      src: 'chrome-extension://nngceckbapebfimnlniiiahkandclblb/notification.html',
      isOutsideRoot: true,
      width: 24,
      height: 24,
      pointerEvents: 'auto',
      coversViewport: false,
    }),
    null
  );
  // Passive accessibility aria-live / screen-reader layer (pointer-events: none / aria-hidden) should not false-positive
  assert.equal(
    matchScanDomElement({
      tagName: 'DIV',
      id: 'a11y-overlay',
      isOutsideRoot: true,
      position: 'fixed',
      zIndex: 99999,
      coversViewport: true,
      pointerEvents: 'none',
      ariaHidden: 'true',
    }),
    null
  );

  const lensFrame = matchScanDomElement({
    tagName: 'IFRAME',
    src: 'https://lens.google.com/upload?ep=ccm',
    isOutsideRoot: true,
  });
  assert.equal(lensFrame?.signal, 'EXTENSION_OR_GOOGLE_IFRAME');

  const circleOverlay = matchScanDomElement({
    tagName: 'DIV',
    className: 'circle-to-search-overlay',
    isOutsideRoot: true,
  });
  assert.equal(circleOverlay?.signal, 'SCANNER_DOM_SIGNATURE');

  const fullScreenOverlay = matchScanDomElement({
    tagName: 'DIV',
    id: 'unknown-capture',
    isOutsideRoot: true,
    position: 'fixed',
    zIndex: 2147483647,
    coversViewport: true,
    pointerEvents: 'auto',
    visibility: 'visible',
    display: 'block',
  });
  assert.equal(fullScreenOverlay?.signal, 'INJECTED_FULLSCREEN_OVERLAY');

  // 2. Chrome/Edge Side Panel detection vs zoom & normal window resize false-positive prevention
  const sidePanel = detectSidePanelScan(
    { innerWidth: 1440, innerHeight: 820, outerWidth: 1456, devicePixelRatio: 1 },
    { innerWidth: 1060, innerHeight: 820, outerWidth: 1456, devicePixelRatio: 1 }
  );
  assert.equal(sidePanel?.signal, 'CHROME_SIDE_PANEL_SCAN');
  assert.equal(sidePanel?.innerWidthShrink, 380);

  // Normal browser window drag-resize shrinks outerWidth & innerWidth together -> null
  const normalResize = detectSidePanelScan(
    { innerWidth: 1440, innerHeight: 820, outerWidth: 1456, devicePixelRatio: 1 },
    { innerWidth: 900, innerHeight: 820, outerWidth: 916, devicePixelRatio: 1 }
  );
  assert.equal(normalResize, null);

  // Browser zoom changes devicePixelRatio -> null
  const zoomChange = detectSidePanelScan(
    { innerWidth: 1440, innerHeight: 820, outerWidth: 1456, devicePixelRatio: 1 },
    { innerWidth: 1152, innerHeight: 656, outerWidth: 1456, devicePixelRatio: 1.25 }
  );
  assert.equal(zoomChange, null);

  // 3. Scan & Screenshot shortcuts (Chrome & Edge)
  assert.equal(
    isScanShortcut({ key: 'S', ctrlKey: true, shiftKey: true, metaKey: false })?.eventType,
    'SCREENSHOT_ATTEMPT'
  );
  assert.equal(
    isScanShortcut({ key: 'p', ctrlKey: true, shiftKey: false, metaKey: false })?.eventType,
    'SCREENSHOT_ATTEMPT'
  );
  assert.equal(
    isScanShortcut({ key: 'PrintScreen' })?.eventType,
    'SCREENSHOT_ATTEMPT'
  );
  assert.equal(
    isScanShortcut({ key: 'g', altKey: true, shiftKey: true })?.eventType,
    'GOOGLE_SCAN_ATTEMPT'
  );
  assert.equal(isScanShortcut({ key: 'a', ctrlKey: false, shiftKey: false }), null);

  // 4. Text extraction threshold (ignores short single-word assistive highlights)
  assert.equal(isSuspiciousTextExtraction('   abc   '), false);
  assert.equal(isSuspiciousTextExtraction('CloudFront'), false);
  assert.equal(isSuspiciousTextExtraction('Which AWS service stores objects?'), true);

  // 5. Server Google scanner UA matching (genuine Chrome & Edge UAs return null)
  assert.equal(detectGoogleScannerUserAgent('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), 'Googlebot');
  assert.equal(detectGoogleScannerUserAgent('Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/128.0.0.0 Safari/537.36'), 'HeadlessChrome');
  assert.equal(detectGoogleScannerUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'), null);
  assert.equal(detectGoogleScannerUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'), null);
});

test('Google Scan E2E: GOOGLE_SCANNER_BOT never terminates even at max_violations=1, while GOOGLE_SCAN_ATTEMPT counts toward max_violations and persists', async () => {
  const env = await setupEnv();
  try {
    await env.admin.request('/api/admin/settings', {
      method: 'PUT',
      body: { maxViolations: 2 },
    });

    const { client, participantCode } = await createLoggedInParticipant(env.app, 1);

    await client.request('/api/quiz/start', {
      method: 'POST',
      headers: {
        'X-Tab-Id': 'tab-scan-1',
        'User-Agent': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Google-InspectionTool/1.0)',
      },
    });

    // Bot UA logged GOOGLE_SCANNER_BOT without incrementing violations or terminating attempt
    const afterBotState = await client.request('/api/quiz/current', {
      headers: { 'X-Tab-Id': 'tab-scan-1' },
    });
    assert.equal(afterBotState.status, 200);
    assert.equal(afterBotState.data.finished, false);
    assert.equal(afterBotState.data.violationCount, 0);

    // Strike 1: OS overlay blur immediately followed by Side Panel scan signal (<500ms) -> upgraded, 1 strike total
    const blurRes = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: { eventType: 'WINDOW_BLUR', details: { reason: 'window_lost_focus' } },
    });
    assert.equal(blurRes.status, 200);
    assert.equal(blurRes.data.violationCount, 1);
    assert.equal(blurRes.data.terminated, false);

    const scanRes = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: {
        eventType: 'GOOGLE_SCAN_ATTEMPT',
        details: { signal: 'CHROME_SIDE_PANEL_SCAN', innerWidthShrink: 360 },
      },
    });
    assert.equal(scanRes.status, 200);
    assert.equal(scanRes.data.upgradedFromBlur, true);
    assert.equal(scanRes.data.violationCount, 1);
    assert.equal(scanRes.data.terminated, false);

    // Advance timestamp past 800ms dedup window, then Strike 2 via GOOGLE_SCAN_ATTEMPT -> reaches maxViolations=2 & terminates
    env.db.prepare('UPDATE security_events SET created_at = created_at - 2000').run();
    const strike2 = await client.request('/api/quiz/security-event', {
      method: 'POST',
      body: {
        eventType: 'GOOGLE_SCAN_ATTEMPT',
        details: { signal: 'SCANNER_DOM_SIGNATURE', matchedPattern: 'google-lens' },
      },
    });
    assert.equal(strike2.status, 200);
    assert.equal(strike2.data.violationCount, 2);
    assert.equal(strike2.data.maxViolations, 2);
    assert.equal(strike2.data.terminated, true);

    const [overviewRes, scanEventsRes] = await Promise.all([
      env.admin.request('/api/admin/overview'),
      env.admin.request('/api/admin/security-events?category=google_scan'),
    ]);

    assert.equal(overviewRes.status, 200);
    assert.equal(overviewRes.data.stats.google_scan_events, 3);
    assert.equal(overviewRes.data.stats.terminated_attempts, 1);

    assert.equal(scanEventsRes.status, 200);
    assert.equal(scanEventsRes.data.events.length, 3);
    const types = new Set(scanEventsRes.data.events.map((e) => e.event_type));
    assert.ok(types.has('GOOGLE_SCAN_ATTEMPT'));
    assert.ok(types.has('GOOGLE_SCANNER_BOT'));

    const upgradedRow = scanEventsRes.data.events.find(
      (e) => e.event_type === 'GOOGLE_SCAN_ATTEMPT' && e.details_json?.includes('CHROME_SIDE_PANEL_SCAN')
    );
    assert.equal(upgradedRow.participant_code, participantCode);
    const details = JSON.parse(upgradedRow.details_json);
    assert.equal(details.signal, 'CHROME_SIDE_PANEL_SCAN');
    assert.equal(details.upgradedFrom, 'WINDOW_BLUR');
  } finally {
    env.close();
  }
});
