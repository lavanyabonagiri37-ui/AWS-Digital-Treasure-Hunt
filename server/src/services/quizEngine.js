import { config } from '../config.js';
import { withTransaction } from '../db/database.js';
import { AWS_CATEGORIES, TREASURE_LEVELS } from '../db/schema.js';
import { secureShuffle } from '../utils/crypto.js';

const VIOLATION_EVENT_TYPES = new Set([
  'TAB_SWITCH',
  'WINDOW_BLUR',
  'CONCURRENT_TAB',
  'CONCURRENT_SESSION',
  'COPY_ATTEMPT',
  'CUT_ATTEMPT',
  'PASTE_ATTEMPT',
  'CONTEXT_MENU',
  'SCREENSHOT_ATTEMPT',
  'PRINT_ATTEMPT',
  'DEVTOOLS_SHORTCUT',
  'NAVIGATION_ATTEMPT',
  'GOOGLE_SCAN_ATTEMPT',
]);

const HIGH_SEVERITY_EVENTS = new Set([
  'TAB_SWITCH',
  'WINDOW_BLUR',
  'CONCURRENT_TAB',
  'CONCURRENT_SESSION',
  'DEVTOOLS_SHORTCUT',
  'SCREENSHOT_ATTEMPT',
  'PRINT_ATTEMPT',
  'GOOGLE_SCAN_ATTEMPT',
  'GOOGLE_SCANNER_BOT',
  'LATE_SUBMISSION',
]);

const GOOGLE_SCANNER_UA_PATTERNS = [
  { name: 'Googlebot', regex: /googlebot/i },
  { name: 'Google-InspectionTool', regex: /google-inspectiontool/i },
  { name: 'AdsBot-Google', regex: /adsbot-google/i },
  { name: 'GoogleOther', regex: /googleother/i },
  { name: 'Mediapartners-Google', regex: /mediapartners-google/i },
  { name: 'APIs-Google', regex: /apis-google/i },
  { name: 'Storebot-Google', regex: /storebot-google/i },
  { name: 'Google-Read-Aloud', regex: /google-read-aloud/i },
  { name: 'FeedFetcher-Google', regex: /feedfetcher-google/i },
  { name: 'Google-Safety', regex: /google-safety/i },
  { name: 'HeadlessChrome', regex: /headlesschrome/i },
  { name: 'AutomatedBrowser', regex: /(puppeteer|playwright|selenium|phantomjs)/i },
];

/**
 * Identify automated Google crawlers, inspection bots, or headless scanner user-agents.
 */
export function detectGoogleScannerUserAgent(userAgent) {
  if (!userAgent || typeof userAgent !== 'string') return null;
  for (const pattern of GOOGLE_SCANNER_UA_PATTERNS) {
    if (pattern.regex.test(userAgent)) {
      return pattern.name;
    }
  }
  return null;
}

export class AppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export async function getQuizSettings(db) {
  return db.get('SELECT * FROM quiz_settings WHERE id = 1');
}

export function computeAchievementLevel(score) {
  if (score >= 90) return 'Cloud Master';
  if (score >= 70) return 'Cloud Explorer';
  if (score >= 50) return 'Cloud Adventurer';
  return 'Cloud Beginner';
}

/**
 * Verify quiz availability window, organizer start state, and admin toggle.
 */
export function assertQuizAvailable(settings, now = Date.now()) {
  if (settings.exam_status === 'WAITING') {
    throw new AppError(403, 'EXAM_NOT_STARTED', 'The organizer has not started the exam yet. Please wait.');
  }
  if (settings.exam_status === 'ENDED') {
    throw new AppError(403, 'EXAM_ENDED', 'The exam has ended. Submissions are now closed.', {
      examEndedAt: settings.exam_ended_at,
    });
  }
  if (settings.exam_status !== 'RUNNING') {
    throw new AppError(403, 'EXAM_NOT_RUNNING', 'The exam is not currently active.');
  }
  if (!settings.quiz_enabled) {
    throw new AppError(403, 'QUIZ_DISABLED', 'The AWS Digital Treasure Hunt is currently closed by the administrator.');
  }
  if (settings.quiz_start_at && now < settings.quiz_start_at) {
    throw new AppError(403, 'QUIZ_NOT_STARTED', 'The treasure hunt has not started yet.', {
      quizStartAt: settings.quiz_start_at,
    });
  }
  if (settings.quiz_end_at && now > settings.quiz_end_at) {
    throw new AppError(403, 'QUIZ_ENDED', 'The treasure hunt window has ended.', {
      quizEndAt: settings.quiz_end_at,
    });
  }
}

/**
 * Select up to 10 randomized active admin-created questions (prioritizing 1 from each of the 10 AWS categories).
 */
export async function selectTenQuestions(db) {
  const activeQuestions = await db.all('SELECT * FROM quiz_questions WHERE is_active = 1');
  if (activeQuestions.length === 0) {
    throw new AppError(
      503,
      'INSUFFICIENT_QUESTIONS',
      'No active questions are available yet. Ask the administrator to create questions in the Question Bank.'
    );
  }

  const targetCount = Math.min(config.quizTotalQuestions, activeQuestions.length);

  const byCategory = new Map();
  for (const cat of AWS_CATEGORIES) {
    byCategory.set(cat, []);
  }
  for (const q of activeQuestions) {
    if (byCategory.has(q.category)) {
      byCategory.get(q.category).push(q);
    }
  }

  const chosen = [];
  const chosenIds = new Set();

  for (const cat of AWS_CATEGORIES) {
    if (chosen.length >= targetCount) break;
    const pool = secureShuffle(byCategory.get(cat) || []);
    if (pool.length > 0) {
      chosen.push(pool[0]);
      chosenIds.add(pool[0].id);
    }
  }

  if (chosen.length < targetCount) {
    const remaining = secureShuffle(activeQuestions.filter((q) => !chosenIds.has(q.id)));
    for (const q of remaining) {
      if (chosen.length >= targetCount) break;
      chosen.push(q);
      chosenIds.add(q.id);
    }
  }

  return secureShuffle(chosen);
}

async function createAnswerSlot(db, { attemptId, questionId, questionIndex, startedAt, durationSeconds }) {
  const optionOrder = secureShuffle(['A', 'B', 'C', 'D']);
  const deadlineAt = startedAt + durationSeconds * 1000;
  await db.run(
    `INSERT INTO participant_answers (
      attempt_id, question_id, question_index, option_order_json,
      status, question_started_at, question_deadline_at
    ) VALUES (?, ?, ?, ?, 'PENDING', ?, ?)`,
    attemptId,
    questionId,
    questionIndex,
    JSON.stringify(optionOrder),
    startedAt,
    deadlineAt
  );
  return { optionOrder, startedAt, deadlineAt };
}

/**
 * Finalize an attempt and compute authoritative score from database records.
 */
export async function finalizeAttempt(db, attemptId, { status = 'COMPLETED', terminationReason = null, completedAt = Date.now() } = {}) {
  const attempt = await db.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
  if (!attempt) return null;
  if (attempt.status !== 'IN_PROGRESS') return attempt;

  const questionOrder = JSON.parse(attempt.question_order_json);
  const totalQuestions = Math.max(1, questionOrder.length);

  const answers = await db.all('SELECT * FROM participant_answers WHERE attempt_id = ?', attemptId);
  const correctCount = answers.filter((a) => a.status === 'ANSWERED' && a.is_correct === 1).length;
  const incorrectCount = answers.filter(
    (a) => (a.status === 'ANSWERED' && a.is_correct === 0) || (a.status !== 'ANSWERED' && a.wrong_attempts > 0)
  ).length;
  const unansweredCount = Math.max(0, totalQuestions - correctCount - incorrectCount);

  const totalPoints = answers.reduce((sum, a) => sum + (a.is_correct === 1 ? (a.points_earned || 10) : 0), 0);
  const score = Math.min(100, Math.round((totalPoints / (totalQuestions * 10)) * 100));
  const achievementLevel = computeAchievementLevel(score);
  const totalTimeMs = Math.max(0, completedAt - attempt.started_at);

  await db.run(
    `UPDATE quiz_attempts
     SET status = ?,
         completed_at = ?,
         total_time_ms = ?,
         score = ?,
         correct_count = ?,
         incorrect_count = ?,
         unanswered_count = ?,
         termination_reason = ?,
         achievement_level = ?,
         updated_at = ?
     WHERE id = ?`,
    status,
    completedAt,
    totalTimeMs,
    score,
    correctCount,
    incorrectCount,
    unansweredCount,
    terminationReason,
    achievementLevel,
    Date.now(),
    attemptId
  );

  return db.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
}

/**
 * Advance or terminate expired questions on the server without granting extra time on disconnect or refresh.
 */
export async function syncAttemptProgress(db, attemptId, now = Date.now()) {
  const settings = await getQuizSettings(db);
  const durationSeconds = settings.question_duration_seconds || config.defaultQuestionDurationSeconds;

  let attempt = await db.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
  if (!attempt || attempt.status !== 'IN_PROGRESS') {
    return attempt;
  }

  const questionOrder = JSON.parse(attempt.question_order_json);

  while (attempt.status === 'IN_PROGRESS' && attempt.current_question_index < questionOrder.length) {
    const idx = attempt.current_question_index;
    const answerRow = await db.get(
      'SELECT * FROM participant_answers WHERE attempt_id = ? AND question_index = ?',
      attemptId,
      idx
    );

    if (!answerRow) {
      await createAnswerSlot(db, {
        attemptId,
        questionId: questionOrder[idx],
        questionIndex: idx,
        startedAt: now,
        durationSeconds,
      });
      break;
    }

    if (answerRow.status !== 'PENDING') {
      const nextIdx = idx + 1;
      await db.run(
        'UPDATE quiz_attempts SET current_question_index = ?, updated_at = ? WHERE id = ?',
        nextIdx,
        now,
        attemptId
      );
      if (nextIdx >= questionOrder.length) {
        return finalizeAttempt(db, attemptId, { status: 'COMPLETED', completedAt: now });
      }
      const nextExisting = await db.get(
        'SELECT id FROM participant_answers WHERE attempt_id = ? AND question_index = ?',
        attemptId,
        nextIdx
      );
      if (!nextExisting) {
        await createAnswerSlot(db, {
          attemptId,
          questionId: questionOrder[nextIdx],
          questionIndex: nextIdx,
          startedAt: now,
          durationSeconds,
        });
      }
      attempt = await db.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
      continue;
    }

    if (now <= answerRow.question_deadline_at) {
      break;
    }

    // Current question deadline has expired without a correct answer -> next question stays locked, attempt immediately TERMINATED
    const expiredAt = answerRow.question_deadline_at;
    const timeoutAt = Math.min(now, expiredAt);
    await db.run(
      `UPDATE participant_answers
       SET status = 'TIMEOUT',
           is_correct = 0,
           points_earned = 0,
           answered_at = ?,
           time_spent_ms = ?
       WHERE id = ? AND status = 'PENDING'`,
      expiredAt,
      Math.max(0, expiredAt - answerRow.question_started_at),
      answerRow.id
    );

    const terminatedAttempt = await finalizeAttempt(db, attemptId, {
      status: 'TERMINATED',
      terminationReason: 'QUESTION_TIMEOUT',
      completedAt: timeoutAt,
    });

    await insertSecurityEvent(db, {
      participantId: attempt.participant_id,
      attemptId,
      eventType: 'QUESTION_TIMEOUT',
      details: {
        reason: 'QUESTION_TIMEOUT',
        examSessionNumber: attempt.exam_session_number || settings?.exam_session_number || 1,
        questionIndex: idx,
        questionNumber: idx + 1,
        deadlineAt: expiredAt,
        terminatedAt: timeoutAt,
      },
    });

    return terminatedAttempt;
  }

  return db.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
}

/**
 * Enforce single-session and single-tab locking on an active attempt.
 */
async function enforceAttemptLock(db, attempt, sessionId, tabId, { ipAddress, userAgent }) {
  const now = Date.now();
  const SESSION_ACTIVE_GRACE_MS = 15 * 60 * 1000;

  if (attempt.active_session_id && attempt.active_session_id !== sessionId) {
    const otherSession = await db.get(
      'SELECT id, revoked_at, expires_at, last_seen_at FROM sessions WHERE id = ?',
      attempt.active_session_id
    );

    const otherStillLive =
      otherSession &&
      otherSession.revoked_at === null &&
      otherSession.expires_at > now &&
      now - (attempt.last_heartbeat_at || otherSession.last_seen_at) < SESSION_ACTIVE_GRACE_MS;

    if (otherStillLive) {
      await insertSecurityEvent(db, {
        participantId: attempt.participant_id,
        attemptId: attempt.id,
        eventType: 'CONCURRENT_SESSION',
        details: { attemptedSessionId: sessionId.slice(0, 10) },
        ipAddress,
        userAgent,
      });
      return new AppError(
        409,
        'CONCURRENT_SESSION_LOCKED',
        'This quiz attempt is currently locked to another active browser or device session.'
      );
    }
  }

  if (
    tabId &&
    attempt.active_tab_id &&
    attempt.active_tab_id !== tabId &&
    attempt.last_heartbeat_at &&
    now - attempt.last_heartbeat_at < 8000
  ) {
    await insertSecurityEvent(db, {
      participantId: attempt.participant_id,
      attemptId: attempt.id,
      eventType: 'CONCURRENT_TAB',
      details: { activeTabId: attempt.active_tab_id, attemptedTabId: tabId },
      ipAddress,
      userAgent,
    });
    return new AppError(
      409,
      'CONCURRENT_TAB_LOCKED',
      'Quiz is already open in another tab. Close the other tab or wait a few seconds before resuming here.'
    );
  }

  await db.run(
    `UPDATE quiz_attempts
     SET active_session_id = ?,
         active_tab_id = COALESCE(?, active_tab_id),
         last_heartbeat_at = ?,
         updated_at = ?
     WHERE id = ?`,
    sessionId,
    tabId || null,
    now,
    now,
    attempt.id
  );
  return null;
}

function unwrapCommittedResult(result) {
  if (result && result.__committedError instanceof AppError) {
    throw result.__committedError;
  }
  return result;
}

/**
 * Compute registered, eligible, waiting, active, and completed participant counts.
 */
export async function getExamParticipantCounts(db, connectedParticipantIds = new Set()) {
  const settings = await getQuizSettings(db);
  const requireVerified = Boolean(settings?.require_email_verification);

  const rows = await db.all(`
    SELECT
      p.id,
      p.email_verified,
      p.mobile_verified,
      qa.status AS attempt_status
    FROM participants p
    LEFT JOIN quiz_attempts qa
      ON qa.id = (
        SELECT qa2.id
        FROM quiz_attempts qa2
        WHERE qa2.participant_id = p.id
          AND qa2.is_valid_slot = 1
        ORDER BY qa2.id DESC
        LIMIT 1
      )
  `);

  let registeredCount = rows.length;
  let verifiedCount = 0;
  let eligibleCount = 0;
  let waitingCount = 0;
  let activeCount = 0;
  let completedCount = 0;

  for (const r of rows) {
    const isFullyVerified = Boolean(r.email_verified) && Boolean(r.mobile_verified);
    if (isFullyVerified) verifiedCount += 1;
    const isVerifiedOk = (!requireVerified || Boolean(r.email_verified)) && Boolean(r.mobile_verified);
    if (r.attempt_status === 'IN_PROGRESS') {
      activeCount += 1;
      if (isVerifiedOk) eligibleCount += 1;
    } else if (['COMPLETED', 'TERMINATED', 'DISQUALIFIED'].includes(r.attempt_status)) {
      completedCount += 1;
    } else if (isVerifiedOk) {
      eligibleCount += 1;
      waitingCount += 1;
    }
  }

  return {
    registeredCount,
    verifiedCount,
    eligibleCount,
    waitingCount,
    liveWaitingConnectedCount: connectedParticipantIds.size,
    activeCount,
    completedCount,
  };
}

/**
 * Organizer starts the exam for all eligible participants at a single authoritative server timestamp.
 */
export async function startExamEvent(db, adminId, { connectedParticipantIds = new Set() } = {}) {
  return withTransaction(db, async (tx) => {
    const now = Date.now();
    const settings = await getQuizSettings(tx);

    if (settings.exam_status === 'RUNNING') {
      throw new AppError(409, 'EXAM_ALREADY_RUNNING', 'The exam is already running.');
    }
    if (settings.exam_status === 'ENDED') {
      throw new AppError(409, 'EXAM_ALREADY_ENDED', 'This exam session has already ended. Start a new session first.');
    }

    const sessionNumber = settings.exam_session_number || 1;
    const maxExamSessions = settings.max_exam_sessions ?? 0;
    if (maxExamSessions > 0 && sessionNumber > maxExamSessions) {
      throw new AppError(
        409,
        'MAX_EXAM_SESSIONS_REACHED',
        `Maximum configured exam sessions (${maxExamSessions}) reached.`
      );
    }

    const activeQuestionCount = (await tx.get(
      'SELECT COUNT(*) AS cnt FROM quiz_questions WHERE is_active = 1'
    )).cnt;
    if (activeQuestionCount === 0) {
      throw new AppError(
        503,
        'INSUFFICIENT_QUESTIONS',
        'No active questions are available yet. Add active questions before starting the exam.'
      );
    }

    await tx.run(
      `UPDATE quiz_settings
       SET exam_status = 'RUNNING',
           quiz_enabled = 1,
           exam_started_at = ?,
           exam_ended_at = NULL,
           exam_started_by_admin_id = ?,
           updated_at = ?,
           updated_by_admin_id = ?
       WHERE id = 1`,
      now,
      adminId,
      now,
      adminId
    );

    const requireVerified = Boolean(settings.require_email_verification);
    const activeWindowThreshold = now - 10 * 60 * 1000;
    const activeSessionParticipantRows = await tx.all(
      `SELECT DISTINCT subject_id AS participant_id
       FROM sessions
       WHERE subject_type = 'PARTICIPANT'
         AND revoked_at IS NULL
         AND expires_at > ?
         AND last_seen_at >= ?`,
      now,
      activeWindowThreshold
    );

    const presentIds = new Set([
      ...Array.from(connectedParticipantIds),
      ...activeSessionParticipantRows.map((r) => r.participant_id),
    ]);

    const durationSeconds = settings.question_duration_seconds || config.defaultQuestionDurationSeconds;
    let provisionedCount = 0;

    for (const participantId of presentIds) {
      const participant = await tx.get(
        'SELECT id, email_verified, mobile_verified FROM participants WHERE id = ?',
        participantId
      );
      if (!participant) continue;
      if ((requireVerified && !participant.email_verified) || !participant.mobile_verified) continue;
      if (await findConflictingOfficialAttemptParticipant(tx, participantId)) continue;

      const existingInSession = await tx.get(
        'SELECT id FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 AND exam_session_number = ?',
        participantId,
        sessionNumber
      );
      if (existingInSession) continue;

      const priorCount = (await tx.get(
        'SELECT COUNT(*) AS cnt FROM quiz_attempts WHERE participant_id = ?',
        participantId
      )).cnt;

      const selectedQuestions = await selectTenQuestions(tx);
      const questionIds = selectedQuestions.map((q) => q.id);

      const insertRes = await tx.run(
        `INSERT INTO quiz_attempts (
          participant_id, attempt_number, exam_session_number, status, is_valid_slot,
          question_order_json, current_question_index,
          active_session_id, active_tab_id, last_heartbeat_at,
          started_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'IN_PROGRESS', 1, ?, 0, NULL, NULL, NULL, ?, ?, ?) RETURNING id`,
        participantId,
        priorCount + 1,
        sessionNumber,
        JSON.stringify(questionIds),
        now,
        now,
        now
      );

      const attemptId = Number(insertRes.lastInsertRowid);
      await createAnswerSlot(tx, {
        attemptId,
        questionId: questionIds[0],
        questionIndex: 0,
        startedAt: now,
        durationSeconds,
      });
      provisionedCount += 1;
    }

    const updatedSettings = await getQuizSettings(tx);
    const counts = await getExamParticipantCounts(tx, connectedParticipantIds);

    await tx.run(
      `INSERT INTO admin_audit_logs (admin_id, action, target_type, target_id, reason, metadata_json, created_at)
       VALUES (?, 'START_EXAM', 'quiz_settings', '1', ?, ?, ?)`,
      adminId,
      'Organizer started the exam',
      JSON.stringify({
        examStartedAt: now,
        provisionedCount,
        eligibleCount: counts.eligibleCount,
        registeredCount: counts.registeredCount,
      }),
      now
    );

    return {
      settings: serializePublicSettings(updatedSettings),
      examStartedAt: now,
      provisionedCount,
      counts,
    };
  });
}

/**
 * Organizer ends the running exam and finalizes any remaining in-progress attempts.
 */
export async function endExamEvent(db, adminId, reason = 'Organizer ended the exam') {
  return withTransaction(db, async (tx) => {
    const now = Date.now();
    const settings = await getQuizSettings(tx);

    if (settings.exam_status !== 'RUNNING') {
      throw new AppError(
        409,
        settings.exam_status === 'ENDED' ? 'EXAM_ALREADY_ENDED' : 'EXAM_NOT_RUNNING',
        settings.exam_status === 'ENDED'
          ? 'The exam has already ended.'
          : 'Cannot end an exam that has not started yet.'
      );
    }

    await tx.run(
      `UPDATE quiz_settings
       SET exam_status = 'ENDED',
           exam_ended_at = ?,
           exam_ended_by_admin_id = ?,
           updated_at = ?,
           updated_by_admin_id = ?
       WHERE id = 1`,
      now,
      adminId,
      now,
      adminId
    );

    const activeAttempts = await tx.all(
      "SELECT id FROM quiz_attempts WHERE is_valid_slot = 1 AND status = 'IN_PROGRESS'"
    );

    for (const row of activeAttempts) {
      await finalizeAttempt(tx, row.id, {
        status: 'COMPLETED',
        terminationReason: 'Exam ended by organizer.',
        completedAt: now,
      });
    }

    await tx.run(
      `INSERT INTO admin_audit_logs (admin_id, action, target_type, target_id, reason, metadata_json, created_at)
       VALUES (?, 'END_EXAM', 'quiz_settings', '1', ?, ?, ?)`,
      adminId,
      reason,
      JSON.stringify({
        examEndedAt: now,
        finalizedActiveCount: activeAttempts.length,
      }),
      now
    );

    return {
      settings: serializePublicSettings(await getQuizSettings(tx)),
      examEndedAt: now,
      finalizedActiveCount: activeAttempts.length,
    };
  });
}

/**
 * Prepare the next organizer-controlled exam session after an ended session (respecting max_exam_sessions).
 */
export async function prepareNewExamSession(db, adminId, reason = 'Prepared next exam session') {
  return withTransaction(db, async (tx) => {
    const now = Date.now();
    const settings = await getQuizSettings(tx);

    if (settings.exam_status === 'RUNNING') {
      throw new AppError(409, 'EXAM_ALREADY_RUNNING', 'End the currently running exam before preparing a new session.');
    }
    if (settings.exam_status === 'WAITING') {
      throw new AppError(409, 'EXAM_ALREADY_WAITING', 'The current exam session is already waiting to start.');
    }

    const currentSession = settings.exam_session_number || 1;
    const maxSessions = settings.max_exam_sessions ?? 0;
    if (maxSessions > 0 && currentSession >= maxSessions) {
      throw new AppError(
        409,
        'MAX_EXAM_SESSIONS_REACHED',
        `Maximum permitted exam sessions (${maxSessions}) has already been reached.`
      );
    }

    const nextSession = currentSession + 1;
    await tx.run(
      `UPDATE quiz_settings
       SET exam_status = 'WAITING',
           exam_session_number = ?,
           exam_started_at = NULL,
           exam_ended_at = NULL,
           exam_started_by_admin_id = NULL,
           exam_ended_by_admin_id = NULL,
           updated_at = ?,
           updated_by_admin_id = ?
       WHERE id = 1`,
      nextSession,
      now,
      adminId
    );

    await tx.run(
      `INSERT INTO admin_audit_logs (admin_id, action, target_type, target_id, reason, metadata_json, created_at)
       VALUES (?, 'NEW_EXAM_SESSION', 'quiz_settings', '1', ?, ?, ?)`,
      adminId,
      reason,
      JSON.stringify({ previousSession: currentSession, examSessionNumber: nextSession }),
      now
    );

    return {
      settings: serializePublicSettings(await getQuizSettings(tx)),
      examSessionNumber: nextSession,
    };
  });
}

async function findConflictingOfficialAttemptParticipant(db, participantId) {
  const me = await db.get(
    'SELECT id, normalized_email, normalized_mobile, normalized_college_name, normalized_roll_number FROM participants WHERE id = ?',
    participantId
  );
  if (!me) return null;

  const orClauses = ['p.normalized_email = ?'];
  const params = [me.id, me.normalized_email];

  if (me.normalized_mobile) {
    orClauses.push('p.normalized_mobile = ?');
    params.push(me.normalized_mobile);
  }
  if (me.normalized_college_name && me.normalized_roll_number) {
    orClauses.push('(p.normalized_college_name = ? AND p.normalized_roll_number = ?)');
    params.push(me.normalized_college_name, me.normalized_roll_number);
  }

  return db.get(
    `SELECT p.id AS conflicting_participant_id, p.participant_code
     FROM participants p
     JOIN quiz_attempts qa ON qa.participant_id = p.id AND qa.is_valid_slot = 1
     WHERE p.id != ?
       AND (${orClauses.join(' OR ')})
     LIMIT 1`,
    ...params
  );
}

/**
 * Start a new attempt or resume an existing in-progress attempt (respecting configurable max_attempts).
 */
export async function startOrResumeAttempt(db, participant, sessionId, tabId, meta = {}) {
  const result = await withTransaction(db, async (tx) => {
    const now = Date.now();
    const settings = await getQuizSettings(tx);
    assertQuizAvailable(settings, now);

    const conflicting = await findConflictingOfficialAttemptParticipant(tx, participant.id);
    if (conflicting) {
      await insertSecurityEvent(tx, {
        participantId: participant.id,
        attemptId: null,
        eventType: 'DUPLICATE_ACCOUNT_ATTEMPT_BLOCKED',
        details: {
          conflictingParticipantId: conflicting.conflicting_participant_id,
          conflictingParticipantCode: conflicting.participant_code,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      return {
        __committedError: new AppError(
          403,
          'DUPLICATE_PARTICIPANT_ATTEMPT',
          'Duplicate identity detected. Additional official exam attempts are not permitted.'
        ),
      };
    }

    const sessionNumber = settings.exam_session_number || 1;
    const inProgress = await tx.get(
      "SELECT * FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 AND status = 'IN_PROGRESS' ORDER BY id DESC LIMIT 1",
      participant.id
    );

    if (inProgress) {
      const wasPreprovisionedUnclaimed = inProgress.active_session_id === null;
      const lockErr = await enforceAttemptLock(tx, inProgress, sessionId, tabId, meta);
      if (lockErr) return { __committedError: lockErr };
      const synced = await syncAttemptProgress(tx, inProgress.id, now);
      return { attempt: synced, resumed: !wasPreprovisionedUnclaimed };
    }

    const sessionAttempts = await tx.all(
      'SELECT * FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 AND exam_session_number = ? ORDER BY id DESC',
      participant.id,
      sessionNumber
    );

    const latestAttempt = sessionAttempts[0];
    if (latestAttempt && (latestAttempt.status === 'TERMINATED' || latestAttempt.status === 'DISQUALIFIED')) {
      throw new AppError(
        409,
        'ATTEMPT_ALREADY_COMPLETED',
        `Your attempt was ${latestAttempt.status.toLowerCase()} and cannot be retaken unless reset by an administrator.`
      );
    }

    const maxAttempts = settings.max_attempts ?? 1;
    if (maxAttempts > 0 && sessionAttempts.length >= maxAttempts) {
      throw new AppError(
        409,
        'ATTEMPT_ALREADY_COMPLETED',
        maxAttempts === 1
          ? `You have already used your single valid attempt (status: ${latestAttempt?.status || 'COMPLETED'}).`
          : `You have used all ${maxAttempts} permitted attempts in Exam Session #${sessionNumber}.`
      );
    }

    if (
      sessionAttempts.length === 0 &&
      settings.late_entry_policy === 'BLOCK' &&
      settings.exam_started_at &&
      now > settings.exam_started_at
    ) {
      throw new AppError(
        403,
        'LATE_ENTRY_BLOCKED',
        'Late entry is disabled. You did not join the Waiting Room before the organizer started the exam.'
      );
    }

    const priorCount = (await tx.get(
      'SELECT COUNT(*) AS cnt FROM quiz_attempts WHERE participant_id = ?',
      participant.id
    )).cnt;

    const selectedQuestions = await selectTenQuestions(tx);
    const questionIds = selectedQuestions.map((q) => q.id);
    const durationSeconds = settings.question_duration_seconds || config.defaultQuestionDurationSeconds;

    const insertRes = await tx.run(
      `INSERT INTO quiz_attempts (
        participant_id, attempt_number, exam_session_number, status, is_valid_slot,
        question_order_json, current_question_index,
        active_session_id, active_tab_id, last_heartbeat_at,
        started_at, created_at, updated_at
      ) VALUES (?, ?, ?, 'IN_PROGRESS', 1, ?, 0, ?, ?, ?, ?, ?, ?) RETURNING id`,
      participant.id,
      priorCount + 1,
      sessionNumber,
      JSON.stringify(questionIds),
      sessionId,
      tabId || null,
      now,
      now,
      now,
      now
    );

    const attemptId = Number(insertRes.lastInsertRowid);
    await createAnswerSlot(tx, {
      attemptId,
      questionId: questionIds[0],
      questionIndex: 0,
      startedAt: now,
      durationSeconds,
    });

    const attempt = await tx.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
    return { attempt, resumed: false };
  });
  return unwrapCommittedResult(result);
}

/**
 * Fetch the participant's current question payload (NEVER leaks correct_option or explanation).
 */
export async function getCurrentQuizState(db, participant, sessionId, tabId, meta = {}) {
  const result = await withTransaction(db, async (tx) => {
    const now = Date.now();
    const settings = await getQuizSettings(tx);
    if (settings.exam_status === 'WAITING') {
      throw new AppError(403, 'EXAM_NOT_STARTED', 'The organizer has not started the exam yet. Please wait.');
    }

    const existing = await tx.get(
      'SELECT * FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 ORDER BY id DESC LIMIT 1',
      participant.id
    );

    if (!existing) {
      if (settings.exam_status === 'ENDED') {
        throw new AppError(403, 'EXAM_ENDED', 'The exam has ended.');
      }
      return { hasAttempt: false, settings: serializePublicSettings(settings) };
    }

    if (existing.status === 'IN_PROGRESS' && settings.exam_status === 'ENDED') {
      const finalized = await finalizeAttempt(tx, existing.id, {
        status: 'COMPLETED',
        terminationReason: 'Exam ended by organizer.',
        completedAt: settings.exam_ended_at || now,
      });
      return {
        hasAttempt: true,
        finished: true,
        status: finalized.status,
        attemptId: finalized.id,
      };
    }

    if (existing.status === 'IN_PROGRESS') {
      const lockErr = await enforceAttemptLock(tx, existing, sessionId, tabId, meta);
      if (lockErr) return { __committedError: lockErr };
    }

    const attempt = await syncAttemptProgress(tx, existing.id, now);
    if (attempt.status !== 'IN_PROGRESS') {
      return {
        hasAttempt: true,
        finished: true,
        status: attempt.status,
        terminationReason: attempt.termination_reason || null,
        attemptId: attempt.id,
      };
    }

    const idx = attempt.current_question_index;
    const answerRow = await tx.get(
      'SELECT * FROM participant_answers WHERE attempt_id = ? AND question_index = ?',
      attempt.id,
      idx
    );

    const question = await tx.get('SELECT * FROM quiz_questions WHERE id = ?', answerRow.question_id);
    const optionOrder = JSON.parse(answerRow.option_order_json);

    const optionMap = {
      A: question.option_a,
      B: question.option_b,
      C: question.option_c,
      D: question.option_d,
    };

    const options = optionOrder.map((origKey, displayIdx) => ({
      displayIndex: displayIdx,
      label: ['A', 'B', 'C', 'D'][displayIdx],
      text: optionMap[origKey],
    }));

    const stepRows = await tx.all(
      'SELECT question_index, status FROM participant_answers WHERE attempt_id = ? ORDER BY question_index ASC',
      attempt.id
    );

    const questionOrder = JSON.parse(attempt.question_order_json);
    const totalQuestions = questionOrder.length;

    const steps = Array.from({ length: totalQuestions }, (_, i) => {
      const found = stepRows.find((r) => r.question_index === i);
      return {
        index: i,
        level: TREASURE_LEVELS[i] || { level: i + 1, name: `Stage ${i + 1}`, subtitle: 'Cloud Challenge' },
        status: found ? found.status : 'LOCKED',
      };
    });

    const levelInfo = TREASURE_LEVELS[idx] || TREASURE_LEVELS[0];
    const triedDisplayIndices = JSON.parse(answerRow.tried_options_json || '[]');

    return {
      hasAttempt: true,
      finished: false,
      attemptId: attempt.id,
      status: attempt.status,
      serverNowMs: now,
      startedAtMs: attempt.started_at,
      questionIndex: idx,
      questionNumber: idx + 1,
      totalQuestions,
      questionStartedAtMs: answerRow.question_started_at,
      questionDeadlineAtMs: answerRow.question_deadline_at,
      questionDurationSeconds: settings.question_duration_seconds,
      violationCount: attempt.violation_count,
      maxViolations: settings.max_violations,
      isFlagged: Boolean(attempt.is_flagged),
      wrongAttempts: answerRow.wrong_attempts || 0,
      triedDisplayIndices,
      level: levelInfo,
      question: {
        category: question.category,
        difficulty: question.difficulty,
        missionTitle: question.mission_title,
        cluePrompt: question.clue_text,
        questionText: question.question_text,
        options,
      },
      steps,
    };
  });
  return unwrapCommittedResult(result);
}

/**
 * Submit and lock an answer for the active question.
 */
export async function submitQuizAnswer(db, participant, sessionId, tabId, { questionIndex, selectedDisplayIndex }, meta = {}) {
  const result = await withTransaction(db, async (tx) => {
    const now = Date.now();
    const settings = await getQuizSettings(tx);
    assertQuizAvailable(settings, now);
    const attempt = await tx.get(
      'SELECT * FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 ORDER BY id DESC LIMIT 1',
      participant.id
    );

    if (!attempt) {
      throw new AppError(404, 'NO_ACTIVE_ATTEMPT', 'No active quiz attempt found.');
    }
    if (attempt.status !== 'IN_PROGRESS') {
      throw new AppError(409, 'ATTEMPT_CLOSED', `Quiz attempt is already ${attempt.status}.`);
    }

    const lockErr = await enforceAttemptLock(tx, attempt, sessionId, tabId, meta);
    if (lockErr) return { __committedError: lockErr };

    const targetRow = await tx.get(
      'SELECT * FROM participant_answers WHERE attempt_id = ? AND question_index = ?',
      attempt.id,
      questionIndex
    );

    if (!targetRow || questionIndex !== attempt.current_question_index) {
      throw new AppError(
        409,
        'INVALID_QUESTION_INDEX',
        'You can only submit an answer for the current active question.'
      );
    }

    if (targetRow.status !== 'PENDING') {
      throw new AppError(
        409,
        'ANSWER_ALREADY_LOCKED',
        'This question has already been answered or timed out and cannot be changed.'
      );
    }

    if (now > targetRow.question_deadline_at) {
      await insertSecurityEvent(tx, {
        participantId: participant.id,
        attemptId: attempt.id,
        eventType: 'LATE_SUBMISSION',
        details: {
          questionIndex,
          deadlineAt: targetRow.question_deadline_at,
          submittedAt: now,
          delayMs: now - targetRow.question_deadline_at,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      const synced = await syncAttemptProgress(tx, attempt.id, now);
      return {
        __committedError: new AppError(
          409,
          'QUESTION_EXPIRED',
          'EXAM TERMINATED – Time expired. You failed to answer the question within 30 seconds. Your exam has been permanently closed.',
          {
            finished: true,
            status: synced.status,
            terminationReason: synced.termination_reason,
            currentQuestionIndex: synced.current_question_index,
          }
        ),
      };
    }

    const optionOrder = JSON.parse(targetRow.option_order_json);
    const selectedOriginalOption = optionOrder[selectedDisplayIndex];
    if (!selectedOriginalOption) {
      throw new AppError(400, 'INVALID_OPTION', 'Selected option is invalid.');
    }

    const question = await tx.get(
      'SELECT correct_option, explanation, option_a, option_b, option_c, option_d FROM quiz_questions WHERE id = ?',
      targetRow.question_id
    );
    const isCorrect = selectedOriginalOption === question.correct_option ? 1 : 0;
    const timeSpentMs = Math.max(0, now - targetRow.question_started_at);
    const optionMap = {
      A: question.option_a,
      B: question.option_b,
      C: question.option_c,
      D: question.option_d,
    };

    if (!isCorrect) {
      const tried = JSON.parse(targetRow.tried_options_json || '[]');
      if (!tried.includes(selectedDisplayIndex)) {
        tried.push(selectedDisplayIndex);
      }

      const updateRes = await tx.run(
        `UPDATE participant_answers
         SET selected_original_option = ?,
             selected_display_index = ?,
             is_correct = 0,
             wrong_attempts = 1,
             tried_options_json = ?,
             points_earned = 0,
             status = 'ANSWERED',
             answered_at = ?,
             time_spent_ms = ?
         WHERE id = ? AND status = 'PENDING'`,
        selectedOriginalOption,
        selectedDisplayIndex,
        JSON.stringify(tried),
        now,
        timeSpentMs,
        targetRow.id
      );

      if (updateRes.changes !== 1) {
        throw new AppError(409, 'ANSWER_ALREADY_LOCKED', 'This question has already been answered and cannot be changed.');
      }

      const terminatedAttempt = await finalizeAttempt(tx, attempt.id, {
        status: 'TERMINATED',
        terminationReason: 'INCORRECT_ANSWER',
        completedAt: now,
      });

      await insertSecurityEvent(tx, {
        participantId: participant.id,
        attemptId: attempt.id,
        eventType: 'INCORRECT_ANSWER',
        details: {
          reason: 'INCORRECT_ANSWER',
          questionIndex,
          selectedOriginalOption,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      return {
        accepted: true,
        isCorrect: false,
        terminated: true,
        unlockedNext: false,
        finished: true,
        status: terminatedAttempt.status,
        terminationReason: 'INCORRECT_ANSWER',
        message: 'EXAM TERMINATED – Your selected answer is incorrect. Your exam has been permanently closed.',
      };
    }

    const pointsEarned = 10;

    const updateCorrectRes = await tx.run(
      `UPDATE participant_answers
       SET selected_original_option = ?,
           selected_display_index = ?,
           is_correct = 1,
           points_earned = ?,
           status = 'ANSWERED',
           answered_at = ?,
           time_spent_ms = ?
       WHERE id = ? AND status = 'PENDING'`,
      selectedOriginalOption,
      selectedDisplayIndex,
      pointsEarned,
      now,
      timeSpentMs,
      targetRow.id
    );

    if (updateCorrectRes.changes !== 1) {
      throw new AppError(409, 'ANSWER_ALREADY_LOCKED', 'This question has already been answered and cannot be changed.');
    }

    const questionOrder = JSON.parse(attempt.question_order_json);
    const nextIdx = attempt.current_question_index + 1;
    await tx.run(
      'UPDATE quiz_attempts SET current_question_index = ?, updated_at = ? WHERE id = ?',
      nextIdx,
      now,
      attempt.id
    );

    if (nextIdx >= questionOrder.length) {
      const finalized = await finalizeAttempt(tx, attempt.id, { status: 'COMPLETED', completedAt: now });
      return {
        accepted: true,
        isCorrect: true,
        unlockedNext: false,
        finished: true,
        status: finalized.status,
        pointsEarned,
        correctOptionText: optionMap[question.correct_option],
        explanation: question.explanation,
      };
    }

    const durationSeconds = settings.question_duration_seconds || config.defaultQuestionDurationSeconds;
    await createAnswerSlot(tx, {
      attemptId: attempt.id,
      questionId: questionOrder[nextIdx],
      questionIndex: nextIdx,
      startedAt: now,
      durationSeconds,
    });

    return {
      accepted: true,
      isCorrect: true,
      unlockedNext: true,
      finished: false,
      nextQuestionIndex: nextIdx,
      pointsEarned,
      correctOptionText: optionMap[question.correct_option],
      explanation: question.explanation,
    };
  });
  return unwrapCommittedResult(result);
}

/**
 * Record a security event (called inside or outside an existing transaction).
 */
export async function insertSecurityEvent(db, { participantId, attemptId, eventType, details = null, ipAddress = null, userAgent = null }) {
  const now = Date.now();
  const settings = await getQuizSettings(db);
  const maxViolations = settings?.max_violations || config.defaultMaxViolations;
  const examSessionNumber = settings?.exam_session_number || 1;

  if (attemptId && eventType === 'WINDOW_BLUR') {
    const recent = await db.get(
      `SELECT id FROM security_events
       WHERE attempt_id = ?
         AND event_type IN ('TAB_SWITCH', 'WINDOW_BLUR', 'GOOGLE_SCAN_ATTEMPT', 'SCREENSHOT_ATTEMPT')
         AND created_at > ?
       LIMIT 1`,
      attemptId,
      now - 350
    );

    if (recent) {
      const attempt = await db.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
      return {
        deduplicated: true,
        violationCount: attempt?.violation_count || 0,
        maxViolations,
        terminated: attempt?.status === 'TERMINATED',
      };
    }
  }

  if (attemptId && eventType === 'SCREENSHOT_ATTEMPT') {
    const recentShot = await db.get(
      `SELECT id FROM security_events
       WHERE attempt_id = ?
         AND event_type = 'SCREENSHOT_ATTEMPT'
         AND created_at > ?
       LIMIT 1`,
      attemptId,
      now - 500
    );

    if (recentShot) {
      const attempt = await db.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
      return {
        deduplicated: true,
        violationCount: attempt?.violation_count || 0,
        maxViolations,
        terminated: attempt?.status === 'TERMINATED',
      };
    }

    const recentBlur = await db.get(
      `SELECT id, details_json FROM security_events
       WHERE attempt_id = ?
         AND event_type = 'WINDOW_BLUR'
         AND counts_as_violation = 1
         AND created_at > ?
       ORDER BY created_at DESC
       LIMIT 1`,
      attemptId,
      now - 500
    );

    if (recentBlur) {
      let mergedDetails = details ? { ...details } : {};
      if (recentBlur.details_json) {
        try {
          mergedDetails = { ...JSON.parse(recentBlur.details_json), ...mergedDetails, upgradedFrom: 'WINDOW_BLUR' };
        } catch {
          mergedDetails.upgradedFrom = 'WINDOW_BLUR';
        }
      } else {
        mergedDetails.upgradedFrom = 'WINDOW_BLUR';
      }

      await db.run(
        `UPDATE security_events
         SET event_type = 'SCREENSHOT_ATTEMPT',
             severity = 'HIGH',
             details_json = ?
         WHERE id = ?`,
        JSON.stringify(mergedDetails),
        recentBlur.id
      );

      const attempt = await db.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
      return {
        deduplicated: false,
        upgradedFromBlur: true,
        violationCount: attempt?.violation_count || 0,
        maxViolations,
        terminated: attempt?.status === 'TERMINATED',
      };
    }
  }

  if (attemptId && eventType === 'TAB_SWITCH') {
    const recentTab = await db.get(
      `SELECT id FROM security_events
       WHERE attempt_id = ?
         AND event_type = 'TAB_SWITCH'
         AND created_at > ?
       LIMIT 1`,
      attemptId,
      now - 350
    );

    if (recentTab) {
      const attempt = await db.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
      if (attempt?.status === 'TERMINATED') {
        return {
          deduplicated: true,
          violationCount: attempt.violation_count || 0,
          maxViolations,
          terminated: true,
        };
      }
    }
  }

  if (attemptId && eventType === 'GOOGLE_SCAN_ATTEMPT') {
    const recentScan = await db.get(
      `SELECT id FROM security_events
       WHERE attempt_id = ?
         AND event_type = 'GOOGLE_SCAN_ATTEMPT'
         AND created_at > ?
       LIMIT 1`,
      attemptId,
      now - 800
    );

    if (recentScan) {
      const attempt = await db.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
      return {
        deduplicated: true,
        violationCount: attempt?.violation_count || 0,
        maxViolations,
        terminated: attempt?.status === 'TERMINATED',
      };
    }

    const recentBlur = await db.get(
      `SELECT id, details_json FROM security_events
       WHERE attempt_id = ?
         AND event_type = 'WINDOW_BLUR'
         AND counts_as_violation = 1
         AND created_at > ?
       ORDER BY created_at DESC
       LIMIT 1`,
      attemptId,
      now - 500
    );

    if (recentBlur) {
      let mergedDetails = details ? { ...details } : {};
      if (recentBlur.details_json) {
        try {
          mergedDetails = { ...JSON.parse(recentBlur.details_json), ...mergedDetails, upgradedFrom: 'WINDOW_BLUR' };
        } catch {
          mergedDetails.upgradedFrom = 'WINDOW_BLUR';
        }
      } else {
        mergedDetails.upgradedFrom = 'WINDOW_BLUR';
      }

      await db.run(
        `UPDATE security_events
         SET event_type = 'GOOGLE_SCAN_ATTEMPT',
             severity = 'HIGH',
             details_json = ?
         WHERE id = ?`,
        JSON.stringify(mergedDetails),
        recentBlur.id
      );

      const attempt = await db.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
      return {
        deduplicated: false,
        upgradedFromBlur: true,
        violationCount: attempt?.violation_count || 0,
        maxViolations,
        terminated: attempt?.status === 'TERMINATED',
      };
    }
  }

  const countsAsViolation = VIOLATION_EVENT_TYPES.has(eventType) ? 1 : 0;
  const severity = countsAsViolation || eventType === 'INCORRECT_ANSWER' || eventType === 'QUESTION_TIMEOUT'
    ? 'HIGH'
    : HIGH_SEVERITY_EVENTS.has(eventType)
      ? 'MEDIUM'
      : 'LOW';

  await db.run(
    `INSERT INTO security_events (
      participant_id, attempt_id, exam_session_number, event_type, severity,
      counts_as_violation, details_json, ip_address, user_agent, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    participantId || null,
    attemptId || null,
    examSessionNumber,
    eventType,
    severity,
    countsAsViolation,
    details ? JSON.stringify(details) : null,
    ipAddress,
    userAgent,
    now
  );

  if (!attemptId) {
    return { deduplicated: false, violationCount: 0, maxViolations, terminated: false };
  }

  const attempt = await db.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
  if (!attempt || attempt.status !== 'IN_PROGRESS') {
    return {
      deduplicated: false,
      violationCount: attempt?.violation_count || 0,
      maxViolations,
      terminated: attempt?.status === 'TERMINATED',
    };
  }

  if (countsAsViolation) {
    const newCount = attempt.violation_count + 1;
    const isTabSwitch = eventType === 'TAB_SWITCH';
    const shouldTerminate = isTabSwitch || newCount >= maxViolations;
    const isFlagged = shouldTerminate || newCount >= Math.max(1, maxViolations - 1) ? 1 : attempt.is_flagged;

    await db.run(
      `UPDATE quiz_attempts
       SET violation_count = ?,
           is_flagged = ?,
           updated_at = ?
       WHERE id = ?`,
      newCount,
      isFlagged,
      now,
      attemptId
    );

    if (shouldTerminate) {
      await finalizeAttempt(db, attemptId, {
        status: 'TERMINATED',
        terminationReason: isTabSwitch
          ? 'Exam immediately terminated due to tab switch violation.'
          : `Exceeded maximum security violation limit (${newCount}/${maxViolations}) via ${eventType}.`,
        completedAt: now,
      });
      return {
        deduplicated: false,
        violationCount: newCount,
        maxViolations,
        terminated: true,
      };
    }

    return {
      deduplicated: false,
      violationCount: newCount,
      maxViolations,
      terminated: false,
    };
  }

  if (HIGH_SEVERITY_EVENTS.has(eventType)) {
    await db.run('UPDATE quiz_attempts SET is_flagged = 1, updated_at = ? WHERE id = ?', now, attemptId);
  }

  return {
    deduplicated: false,
    violationCount: attempt.violation_count,
    maxViolations,
    terminated: false,
  };
}

export async function recordParticipantSecurityEvent(db, participant, { eventType, details, ipAddress, userAgent }) {
  return withTransaction(db, async (tx) => {
    const settings = await getQuizSettings(tx);
    if (settings.exam_status === 'WAITING') {
      throw new AppError(403, 'EXAM_NOT_STARTED', 'The organizer has not started the exam yet. Please wait.');
    }

    const attempt = await tx.get(
      'SELECT id FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 ORDER BY id DESC LIMIT 1',
      participant.id
    );

    return insertSecurityEvent(tx, {
      participantId: participant.id,
      attemptId: attempt?.id || null,
      eventType,
      details,
      ipAddress,
      userAgent,
    });
  });
}

/**
 * Fetch final quiz results for a participant. Only reveals answer breakdown if completed AND allowed by admin.
 */
export async function getParticipantResults(db, participant) {
  const settings = await getQuizSettings(db);
  if (settings.exam_status === 'WAITING') {
    throw new AppError(403, 'EXAM_NOT_STARTED', 'The organizer has not started the exam yet. Please wait.');
  }
  const attempt = await db.get(
    'SELECT * FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 ORDER BY id DESC LIMIT 1',
    participant.id
  );

  if (!attempt) {
    throw new AppError(404, 'NO_ATTEMPT', 'No quiz attempt found for this participant.');
  }

  if (attempt.status === 'IN_PROGRESS') {
    const synced = await withTransaction(db, (tx) => syncAttemptProgress(tx, attempt.id, Date.now()));
    if (synced.status === 'IN_PROGRESS') {
      throw new AppError(409, 'ATTEMPT_IN_PROGRESS', 'Quiz is still in progress. Results are unavailable until completion.');
    }
    return buildResultsPayload(db, participant, synced, settings);
  }

  return buildResultsPayload(db, participant, attempt, settings);
}

async function buildResultsPayload(db, participant, attempt, settings) {
  const allowReview = Boolean(settings.allow_answer_review);
  let answerReview = null;

  if (allowReview) {
    const rows = await db.all(
      `SELECT
        pa.question_index,
        pa.option_order_json,
        pa.selected_original_option,
        pa.is_correct,
        pa.status,
        pa.time_spent_ms,
        qq.category,
        qq.mission_title,
        qq.question_text,
        qq.option_a,
        qq.option_b,
        qq.option_c,
        qq.option_d,
        qq.correct_option,
        qq.explanation
      FROM participant_answers pa
      JOIN quiz_questions qq ON qq.id = pa.question_id
      WHERE pa.attempt_id = ?
      ORDER BY pa.question_index ASC`,
      attempt.id
    );

    answerReview = rows.map((r) => {
      const optionMap = { A: r.option_a, B: r.option_b, C: r.option_c, D: r.option_d };
      return {
        questionNumber: r.question_index + 1,
        category: r.category,
        missionTitle: r.mission_title,
        questionText: r.question_text,
        selectedOptionText: r.selected_original_option ? optionMap[r.selected_original_option] : null,
        correctOptionText: optionMap[r.correct_option],
        isCorrect: Boolean(r.is_correct),
        status: r.status,
        timeSpentMs: r.time_spent_ms,
        explanation: r.explanation,
      };
    });
  }

  return {
    participant: {
      fullName: participant.fullName,
      participantCode: participant.participantCode,
      collegeName: participant.collegeName,
      email: participant.email,
    },
    attempt: {
      id: attempt.id,
      status: attempt.status,
      score: attempt.score,
      maxScore: 100,
      correctCount: attempt.correct_count,
      incorrectCount: attempt.incorrect_count,
      unansweredCount: attempt.unanswered_count,
      totalTimeMs: attempt.total_time_ms,
      violationCount: attempt.violation_count,
      maxViolations: settings.max_violations,
      isFlagged: Boolean(attempt.is_flagged),
      terminationReason: attempt.termination_reason,
      achievementLevel: attempt.achievement_level || computeAchievementLevel(attempt.score),
      startedAt: attempt.started_at,
      completedAt: attempt.completed_at,
    },
    allowAnswerReview: allowReview,
    answerReview,
  };
}

export function serializePublicSettings(settings) {
  return {
    eventTitle: settings.event_title,
    registrationOpen: Boolean(settings.registration_open),
    quizEnabled: Boolean(settings.quiz_enabled),
    examStatus: settings.exam_status || 'WAITING',
    examStartedAt: settings.exam_started_at ?? null,
    examEndedAt: settings.exam_ended_at ?? null,
    lateEntryPolicy: settings.late_entry_policy || 'ALLOW',
    maxAttempts: settings.max_attempts ?? 1,
    maxExamSessions: settings.max_exam_sessions ?? 0,
    examSessionNumber: settings.exam_session_number ?? 1,
    quizStartAt: settings.quiz_start_at,
    quizEndAt: settings.quiz_end_at,
    maxViolations: settings.max_violations,
    questionDurationSeconds: settings.question_duration_seconds,
    allowAnswerReview: Boolean(settings.allow_answer_review),
    requireEmailVerification: Boolean(settings.require_email_verification),
  };
}
