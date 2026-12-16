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

export function getQuizSettings(db) {
  return db.prepare('SELECT * FROM quiz_settings WHERE id = 1').get();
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
export function selectTenQuestions(db) {
  const activeQuestions = db.prepare('SELECT * FROM quiz_questions WHERE is_active = 1').all();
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

function createAnswerSlot(db, { attemptId, questionId, questionIndex, startedAt, durationSeconds }) {
  const optionOrder = secureShuffle(['A', 'B', 'C', 'D']);
  const deadlineAt = startedAt + durationSeconds * 1000;
  db.prepare(`
    INSERT INTO participant_answers (
      attempt_id, question_id, question_index, option_order_json,
      status, question_started_at, question_deadline_at
    ) VALUES (?, ?, ?, ?, 'PENDING', ?, ?)
  `).run(attemptId, questionId, questionIndex, JSON.stringify(optionOrder), startedAt, deadlineAt);
  return { optionOrder, startedAt, deadlineAt };
}

/**
 * Finalize an attempt and compute authoritative score from database records.
 */
export function finalizeAttempt(db, attemptId, { status = 'COMPLETED', terminationReason = null, completedAt = Date.now() } = {}) {
  const attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
  if (!attempt) return null;
  if (attempt.status !== 'IN_PROGRESS') return attempt;

  const questionOrder = JSON.parse(attempt.question_order_json);
  const totalQuestions = Math.max(1, questionOrder.length);

  const answers = db.prepare('SELECT * FROM participant_answers WHERE attempt_id = ?').all(attemptId);
  const correctCount = answers.filter((a) => a.status === 'ANSWERED' && a.is_correct === 1).length;
  const incorrectCount = answers.filter(
    (a) => (a.status === 'ANSWERED' && a.is_correct === 0) || (a.status !== 'ANSWERED' && a.wrong_attempts > 0)
  ).length;
  const unansweredCount = Math.max(0, totalQuestions - correctCount - incorrectCount);

  const totalPoints = answers.reduce((sum, a) => sum + (a.is_correct === 1 ? (a.points_earned || 10) : 0), 0);
  const score = Math.min(100, Math.round((totalPoints / (totalQuestions * 10)) * 100));
  const achievementLevel = computeAchievementLevel(score);
  const totalTimeMs = Math.max(0, completedAt - attempt.started_at);

  db.prepare(`
    UPDATE quiz_attempts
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
    WHERE id = ?
  `).run(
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

  return db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
}

/**
 * Advance expired questions on the server without granting extra time on disconnect or refresh.
 */
export function syncAttemptProgress(db, attemptId, now = Date.now()) {
  const settings = getQuizSettings(db);
  const durationSeconds = settings.question_duration_seconds || config.defaultQuestionDurationSeconds;
  const durationMs = durationSeconds * 1000;

  let attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
  if (!attempt || attempt.status !== 'IN_PROGRESS') {
    return attempt;
  }

  const questionOrder = JSON.parse(attempt.question_order_json);

  while (attempt.status === 'IN_PROGRESS' && attempt.current_question_index < questionOrder.length) {
    const idx = attempt.current_question_index;
    const answerRow = db.prepare(
      'SELECT * FROM participant_answers WHERE attempt_id = ? AND question_index = ?'
    ).get(attemptId, idx);

    if (!answerRow) {
      // Defensive recovery if slot wasn't created yet
      createAnswerSlot(db, {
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
      db.prepare('UPDATE quiz_attempts SET current_question_index = ?, updated_at = ? WHERE id = ?')
        .run(nextIdx, now, attemptId);
      if (nextIdx >= questionOrder.length) {
        return finalizeAttempt(db, attemptId, { status: 'COMPLETED', completedAt: now });
      }
      const nextExisting = db.prepare(
        'SELECT id FROM participant_answers WHERE attempt_id = ? AND question_index = ?'
      ).get(attemptId, nextIdx);
      if (!nextExisting) {
        createAnswerSlot(db, {
          attemptId,
          questionId: questionOrder[nextIdx],
          questionIndex: nextIdx,
          startedAt: now,
          durationSeconds,
        });
      }
      attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
      continue;
    }

    if (now <= answerRow.question_deadline_at) {
      // Current question is still active within its server-authoritative deadline
      break;
    }

    // Current question deadline has expired without a correct answer -> next question stays locked, attempt immediately TERMINATED
    const expiredAt = answerRow.question_deadline_at;
    const timeoutAt = Math.min(now, expiredAt);
    db.prepare(`
      UPDATE participant_answers
      SET status = 'TIMEOUT',
          is_correct = 0,
          points_earned = 0,
          answered_at = ?,
          time_spent_ms = ?
      WHERE id = ? AND status = 'PENDING'
    `).run(expiredAt, Math.max(0, expiredAt - answerRow.question_started_at), answerRow.id);

    const terminatedAttempt = finalizeAttempt(db, attemptId, {
      status: 'TERMINATED',
      terminationReason: 'QUESTION_TIMEOUT',
      completedAt: timeoutAt,
    });

    insertSecurityEvent(db, {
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

  return db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
}

/**
 * Enforce single-session and single-tab locking on an active attempt.
 */
function enforceAttemptLock(db, attempt, sessionId, tabId, { ipAddress, userAgent }) {
  const now = Date.now();
  const SESSION_ACTIVE_GRACE_MS = 15 * 60 * 1000;

  if (attempt.active_session_id && attempt.active_session_id !== sessionId) {
    // Check whether the locking session is still valid & unrevoked
    const otherSession = db.prepare(
      'SELECT id, revoked_at, expires_at, last_seen_at FROM sessions WHERE id = ?'
    ).get(attempt.active_session_id);

    const otherStillLive =
      otherSession &&
      otherSession.revoked_at === null &&
      otherSession.expires_at > now &&
      now - (attempt.last_heartbeat_at || otherSession.last_seen_at) < SESSION_ACTIVE_GRACE_MS;

    if (otherStillLive) {
      insertSecurityEvent(db, {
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
    insertSecurityEvent(db, {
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

  db.prepare(`
    UPDATE quiz_attempts
    SET active_session_id = ?,
        active_tab_id = COALESCE(?, active_tab_id),
        last_heartbeat_at = ?,
        updated_at = ?
    WHERE id = ?
  `).run(sessionId, tabId || null, now, now, attempt.id);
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
export function getExamParticipantCounts(db, connectedParticipantIds = new Set()) {
  const settings = getQuizSettings(db);
  const requireVerified = Boolean(settings?.require_email_verification);

  const rows = db.prepare(`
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
  `).all();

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
export function startExamEvent(db, adminId, { connectedParticipantIds = new Set() } = {}) {
  return withTransaction(db, () => {
    const now = Date.now();
    const settings = getQuizSettings(db);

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

    const activeQuestionCount = db
      .prepare('SELECT COUNT(*) AS cnt FROM quiz_questions WHERE is_active = 1')
      .get().cnt;
    if (activeQuestionCount === 0) {
      throw new AppError(
        503,
        'INSUFFICIENT_QUESTIONS',
        'No active questions are available yet. Add active questions before starting the exam.'
      );
    }

    db.prepare(`
      UPDATE quiz_settings
      SET exam_status = 'RUNNING',
          quiz_enabled = 1,
          exam_started_at = ?,
          exam_ended_at = NULL,
          exam_started_by_admin_id = ?,
          updated_at = ?,
          updated_by_admin_id = ?
      WHERE id = 1
    `).run(now, adminId, now, adminId);

    // Pre-provision Question 1 for all currently waiting/logged-in eligible participants with the exact official start timestamp
    const requireVerified = Boolean(settings.require_email_verification);
    const activeWindowThreshold = now - 10 * 60 * 1000;
    const activeSessionParticipantRows = db.prepare(`
      SELECT DISTINCT subject_id AS participant_id
      FROM sessions
      WHERE subject_type = 'PARTICIPANT'
        AND revoked_at IS NULL
        AND expires_at > ?
        AND last_seen_at >= ?
    `).all(now, activeWindowThreshold);

    const presentIds = new Set([
      ...Array.from(connectedParticipantIds),
      ...activeSessionParticipantRows.map((r) => r.participant_id),
    ]);

    const durationSeconds = settings.question_duration_seconds || config.defaultQuestionDurationSeconds;
    let provisionedCount = 0;

    for (const participantId of presentIds) {
      const participant = db
        .prepare('SELECT id, email_verified, mobile_verified FROM participants WHERE id = ?')
        .get(participantId);
      if (!participant) continue;
      if ((requireVerified && !participant.email_verified) || !participant.mobile_verified) continue;
      if (findConflictingOfficialAttemptParticipant(db, participantId)) continue;

      const existingInSession = db
        .prepare('SELECT id FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 AND exam_session_number = ?')
        .get(participantId, sessionNumber);
      if (existingInSession) continue;

      const priorCount = db
        .prepare('SELECT COUNT(*) AS cnt FROM quiz_attempts WHERE participant_id = ?')
        .get(participantId).cnt;

      const selectedQuestions = selectTenQuestions(db);
      const questionIds = selectedQuestions.map((q) => q.id);

      const insertRes = db.prepare(`
        INSERT INTO quiz_attempts (
          participant_id, attempt_number, exam_session_number, status, is_valid_slot,
          question_order_json, current_question_index,
          active_session_id, active_tab_id, last_heartbeat_at,
          started_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'IN_PROGRESS', 1, ?, 0, NULL, NULL, NULL, ?, ?, ?)
      `).run(
        participantId,
        priorCount + 1,
        sessionNumber,
        JSON.stringify(questionIds),
        now,
        now,
        now
      );

      const attemptId = Number(insertRes.lastInsertRowid);
      createAnswerSlot(db, {
        attemptId,
        questionId: questionIds[0],
        questionIndex: 0,
        startedAt: now,
        durationSeconds,
      });
      provisionedCount += 1;
    }

    const updatedSettings = getQuizSettings(db);
    const counts = getExamParticipantCounts(db, connectedParticipantIds);

    db.prepare(`
      INSERT INTO admin_audit_logs (admin_id, action, target_type, target_id, reason, metadata_json, created_at)
      VALUES (?, 'START_EXAM', 'quiz_settings', '1', ?, ?, ?)
    `).run(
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
export function endExamEvent(db, adminId, reason = 'Organizer ended the exam') {
  return withTransaction(db, () => {
    const now = Date.now();
    const settings = getQuizSettings(db);

    if (settings.exam_status !== 'RUNNING') {
      throw new AppError(
        409,
        settings.exam_status === 'ENDED' ? 'EXAM_ALREADY_ENDED' : 'EXAM_NOT_RUNNING',
        settings.exam_status === 'ENDED'
          ? 'The exam has already ended.'
          : 'Cannot end an exam that has not started yet.'
      );
    }

    db.prepare(`
      UPDATE quiz_settings
      SET exam_status = 'ENDED',
          exam_ended_at = ?,
          exam_ended_by_admin_id = ?,
          updated_at = ?,
          updated_by_admin_id = ?
      WHERE id = 1
    `).run(now, adminId, now, adminId);

    const activeAttempts = db
      .prepare("SELECT id FROM quiz_attempts WHERE is_valid_slot = 1 AND status = 'IN_PROGRESS'")
      .all();

    for (const row of activeAttempts) {
      finalizeAttempt(db, row.id, {
        status: 'COMPLETED',
        terminationReason: 'Exam ended by organizer.',
        completedAt: now,
      });
    }

    db.prepare(`
      INSERT INTO admin_audit_logs (admin_id, action, target_type, target_id, reason, metadata_json, created_at)
      VALUES (?, 'END_EXAM', 'quiz_settings', '1', ?, ?, ?)
    `).run(
      adminId,
      reason,
      JSON.stringify({
        examEndedAt: now,
        finalizedActiveCount: activeAttempts.length,
      }),
      now
    );

    return {
      settings: serializePublicSettings(getQuizSettings(db)),
      examEndedAt: now,
      finalizedActiveCount: activeAttempts.length,
    };
  });
}

/**
 * Prepare the next organizer-controlled exam session after an ended session (respecting max_exam_sessions).
 */
export function prepareNewExamSession(db, adminId, reason = 'Prepared next exam session') {
  return withTransaction(db, () => {
    const now = Date.now();
    const settings = getQuizSettings(db);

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
    db.prepare(`
      UPDATE quiz_settings
      SET exam_status = 'WAITING',
          exam_session_number = ?,
          exam_started_at = NULL,
          exam_ended_at = NULL,
          exam_started_by_admin_id = NULL,
          exam_ended_by_admin_id = NULL,
          updated_at = ?,
          updated_by_admin_id = ?
      WHERE id = 1
    `).run(nextSession, now, adminId);

    db.prepare(`
      INSERT INTO admin_audit_logs (admin_id, action, target_type, target_id, reason, metadata_json, created_at)
      VALUES (?, 'NEW_EXAM_SESSION', 'quiz_settings', '1', ?, ?, ?)
    `).run(
      adminId,
      reason,
      JSON.stringify({ previousSession: currentSession, examSessionNumber: nextSession }),
      now
    );

    return {
      settings: serializePublicSettings(getQuizSettings(db)),
      examSessionNumber: nextSession,
    };
  });
}

function findConflictingOfficialAttemptParticipant(db, participantId) {
  const me = db
    .prepare(
      'SELECT id, normalized_email, normalized_mobile, normalized_college_name, normalized_roll_number FROM participants WHERE id = ?'
    )
    .get(participantId);
  if (!me) return null;

  return db
    .prepare(`
      SELECT p.id AS conflicting_participant_id, p.participant_code
      FROM participants p
      JOIN quiz_attempts qa ON qa.participant_id = p.id AND qa.is_valid_slot = 1
      WHERE p.id != ?
        AND (
          p.normalized_email = ?
          OR (? IS NOT NULL AND p.normalized_mobile = ?)
          OR (? IS NOT NULL AND ? IS NOT NULL AND p.normalized_college_name = ? AND p.normalized_roll_number = ?)
        )
      LIMIT 1
    `)
    .get(
      me.id,
      me.normalized_email,
      me.normalized_mobile || null,
      me.normalized_mobile || null,
      me.normalized_college_name || null,
      me.normalized_roll_number || null,
      me.normalized_college_name || null,
      me.normalized_roll_number || null
    );
}

/**
 * Start a new attempt or resume an existing in-progress attempt (respecting configurable max_attempts).
 */
export function startOrResumeAttempt(db, participant, sessionId, tabId, meta = {}) {
  const result = withTransaction(db, () => {
    const now = Date.now();
    const settings = getQuizSettings(db);
    assertQuizAvailable(settings, now);

    const conflicting = findConflictingOfficialAttemptParticipant(db, participant.id);
    if (conflicting) {
      insertSecurityEvent(db, {
        participantId: participant.id,
        attemptId: null,
        examSessionNumber: settings.exam_session_number || 1,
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
    const inProgress = db.prepare(
      "SELECT * FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 AND status = 'IN_PROGRESS' ORDER BY id DESC LIMIT 1"
    ).get(participant.id);

    if (inProgress) {
      const wasPreprovisionedUnclaimed = inProgress.active_session_id === null;
      const lockErr = enforceAttemptLock(db, inProgress, sessionId, tabId, meta);
      if (lockErr) return { __committedError: lockErr };
      const synced = syncAttemptProgress(db, inProgress.id, now);
      return { attempt: synced, resumed: !wasPreprovisionedUnclaimed };
    }

    const sessionAttempts = db.prepare(
      'SELECT * FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 AND exam_session_number = ? ORDER BY id DESC'
    ).all(participant.id, sessionNumber);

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

    const priorCount = db.prepare(
      'SELECT COUNT(*) AS cnt FROM quiz_attempts WHERE participant_id = ?'
    ).get(participant.id).cnt;

    const selectedQuestions = selectTenQuestions(db);
    const questionIds = selectedQuestions.map((q) => q.id);
    const durationSeconds = settings.question_duration_seconds || config.defaultQuestionDurationSeconds;

    const insertRes = db.prepare(`
      INSERT INTO quiz_attempts (
        participant_id, attempt_number, exam_session_number, status, is_valid_slot,
        question_order_json, current_question_index,
        active_session_id, active_tab_id, last_heartbeat_at,
        started_at, created_at, updated_at
      ) VALUES (?, ?, ?, 'IN_PROGRESS', 1, ?, 0, ?, ?, ?, ?, ?, ?)
    `).run(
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
    createAnswerSlot(db, {
      attemptId,
      questionId: questionIds[0],
      questionIndex: 0,
      startedAt: now,
      durationSeconds,
    });

    const attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
    return { attempt, resumed: false };
  });
  return unwrapCommittedResult(result);
}

/**
 * Fetch the participant's current question payload (NEVER leaks correct_option or explanation).
 */
export function getCurrentQuizState(db, participant, sessionId, tabId, meta = {}) {
  const result = withTransaction(db, () => {
    const now = Date.now();
    const settings = getQuizSettings(db);
    if (settings.exam_status === 'WAITING') {
      throw new AppError(403, 'EXAM_NOT_STARTED', 'The organizer has not started the exam yet. Please wait.');
    }

    const existing = db.prepare(
      'SELECT * FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 ORDER BY id DESC LIMIT 1'
    ).get(participant.id);

    if (!existing) {
      if (settings.exam_status === 'ENDED') {
        throw new AppError(403, 'EXAM_ENDED', 'The exam has ended.');
      }
      return { hasAttempt: false, settings: serializePublicSettings(settings) };
    }

    if (existing.status === 'IN_PROGRESS' && settings.exam_status === 'ENDED') {
      const finalized = finalizeAttempt(db, existing.id, {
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
      const lockErr = enforceAttemptLock(db, existing, sessionId, tabId, meta);
      if (lockErr) return { __committedError: lockErr };
    }

    const attempt = syncAttemptProgress(db, existing.id, now);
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
    const answerRow = db.prepare(
      'SELECT * FROM participant_answers WHERE attempt_id = ? AND question_index = ?'
    ).get(attempt.id, idx);

    const question = db.prepare('SELECT * FROM quiz_questions WHERE id = ?').get(answerRow.question_id);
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

    // Progress timeline without leaking correctness
    const stepRows = db.prepare(
      'SELECT question_index, status FROM participant_answers WHERE attempt_id = ? ORDER BY question_index ASC'
    ).all(attempt.id);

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
export function submitQuizAnswer(db, participant, sessionId, tabId, { questionIndex, selectedDisplayIndex }, meta = {}) {
  const result = withTransaction(db, () => {
    const now = Date.now();
    const settings = getQuizSettings(db);
    assertQuizAvailable(settings, now);
    const attempt = db.prepare(
      'SELECT * FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 ORDER BY id DESC LIMIT 1'
    ).get(participant.id);

    if (!attempt) {
      throw new AppError(404, 'NO_ACTIVE_ATTEMPT', 'No active quiz attempt found.');
    }
    if (attempt.status !== 'IN_PROGRESS') {
      throw new AppError(409, 'ATTEMPT_CLOSED', `Quiz attempt is already ${attempt.status}.`);
    }

    const lockErr = enforceAttemptLock(db, attempt, sessionId, tabId, meta);
    if (lockErr) return { __committedError: lockErr };

    // Check the target answer row BEFORE advancing so late submissions are explicitly rejected
    const targetRow = db.prepare(
      'SELECT * FROM participant_answers WHERE attempt_id = ? AND question_index = ?'
    ).get(attempt.id, questionIndex);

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
      insertSecurityEvent(db, {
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

      // Terminate attempt cleanly on QUESTION_TIMEOUT so no next question opens
      const synced = syncAttemptProgress(db, attempt.id, now);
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

    const question = db
      .prepare('SELECT correct_option, explanation, option_a, option_b, option_c, option_d FROM quiz_questions WHERE id = ?')
      .get(targetRow.question_id);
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

      const updateRes = db.prepare(`
        UPDATE participant_answers
        SET selected_original_option = ?,
            selected_display_index = ?,
            is_correct = 0,
            wrong_attempts = 1,
            tried_options_json = ?,
            points_earned = 0,
            status = 'ANSWERED',
            answered_at = ?,
            time_spent_ms = ?
        WHERE id = ? AND status = 'PENDING'
      `).run(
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

      const terminatedAttempt = finalizeAttempt(db, attempt.id, {
        status: 'TERMINATED',
        terminationReason: 'INCORRECT_ANSWER',
        completedAt: now,
      });

      insertSecurityEvent(db, {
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

    const updateCorrectRes = db.prepare(`
      UPDATE participant_answers
      SET selected_original_option = ?,
          selected_display_index = ?,
          is_correct = 1,
          points_earned = ?,
          status = 'ANSWERED',
          answered_at = ?,
          time_spent_ms = ?
      WHERE id = ? AND status = 'PENDING'
    `).run(selectedOriginalOption, selectedDisplayIndex, pointsEarned, now, timeSpentMs, targetRow.id);

    if (updateCorrectRes.changes !== 1) {
      throw new AppError(409, 'ANSWER_ALREADY_LOCKED', 'This question has already been answered and cannot be changed.');
    }

    const questionOrder = JSON.parse(attempt.question_order_json);
    const nextIdx = attempt.current_question_index + 1;
    db.prepare('UPDATE quiz_attempts SET current_question_index = ?, updated_at = ? WHERE id = ?')
      .run(nextIdx, now, attempt.id);

    if (nextIdx >= questionOrder.length) {
      const finalized = finalizeAttempt(db, attempt.id, { status: 'COMPLETED', completedAt: now });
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
    createAnswerSlot(db, {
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
export function insertSecurityEvent(db, { participantId, attemptId, eventType, details = null, ipAddress = null, userAgent = null }) {
  const now = Date.now();
  const settings = getQuizSettings(db);
  const maxViolations = settings?.max_violations || config.defaultMaxViolations;
  const examSessionNumber = settings?.exam_session_number || 1;

  // Deduplicate simultaneous focus-loss signals within 350ms,
  // EXCEPT TAB_SWITCH is never suppressed by a prior WINDOW_BLUR because tab switching triggers immediate termination.
  if (attemptId && eventType === 'WINDOW_BLUR') {
    const recent = db.prepare(`
      SELECT id FROM security_events
      WHERE attempt_id = ?
        AND event_type IN ('TAB_SWITCH', 'WINDOW_BLUR', 'GOOGLE_SCAN_ATTEMPT', 'SCREENSHOT_ATTEMPT')
        AND created_at > ?
      LIMIT 1
    `).get(attemptId, now - 350);

    if (recent) {
      const attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
      return {
        deduplicated: true,
        violationCount: attempt?.violation_count || 0,
        maxViolations,
        terminated: attempt?.status === 'TERMINATED',
      };
    }
  }

  // Deduplicate rapid repeated SCREENSHOT_ATTEMPT (e.g. PrintScreen keydown + keyup) and upgrade simultaneous WINDOW_BLUR -> SCREENSHOT_ATTEMPT
  if (attemptId && eventType === 'SCREENSHOT_ATTEMPT') {
    const recentShot = db.prepare(`
      SELECT id FROM security_events
      WHERE attempt_id = ?
        AND event_type = 'SCREENSHOT_ATTEMPT'
        AND created_at > ?
      LIMIT 1
    `).get(attemptId, now - 500);

    if (recentShot) {
      const attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
      return {
        deduplicated: true,
        violationCount: attempt?.violation_count || 0,
        maxViolations,
        terminated: attempt?.status === 'TERMINATED',
      };
    }

    const recentBlur = db.prepare(`
      SELECT id, details_json FROM security_events
      WHERE attempt_id = ?
        AND event_type = 'WINDOW_BLUR'
        AND counts_as_violation = 1
        AND created_at > ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(attemptId, now - 500);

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

      db.prepare(`
        UPDATE security_events
        SET event_type = 'SCREENSHOT_ATTEMPT',
            severity = 'HIGH',
            details_json = ?
        WHERE id = ?
      `).run(JSON.stringify(mergedDetails), recentBlur.id);

      const attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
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
    const recentTab = db.prepare(`
      SELECT id FROM security_events
      WHERE attempt_id = ?
        AND event_type = 'TAB_SWITCH'
        AND created_at > ?
      LIMIT 1
    `).get(attemptId, now - 350);

    if (recentTab) {
      const attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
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

  // Deduplicate rapid repeated GOOGLE_SCAN_ATTEMPT signals and upgrade simultaneous WINDOW_BLUR -> GOOGLE_SCAN_ATTEMPT without double-striking
  if (attemptId && eventType === 'GOOGLE_SCAN_ATTEMPT') {
    const recentScan = db.prepare(`
      SELECT id FROM security_events
      WHERE attempt_id = ?
        AND event_type = 'GOOGLE_SCAN_ATTEMPT'
        AND created_at > ?
      LIMIT 1
    `).get(attemptId, now - 800);

    if (recentScan) {
      const attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
      return {
        deduplicated: true,
        violationCount: attempt?.violation_count || 0,
        maxViolations,
        terminated: attempt?.status === 'TERMINATED',
      };
    }

    const recentBlur = db.prepare(`
      SELECT id, details_json FROM security_events
      WHERE attempt_id = ?
        AND event_type = 'WINDOW_BLUR'
        AND counts_as_violation = 1
        AND created_at > ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(attemptId, now - 500);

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

      db.prepare(`
        UPDATE security_events
        SET event_type = 'GOOGLE_SCAN_ATTEMPT',
            severity = 'HIGH',
            details_json = ?
        WHERE id = ?
      `).run(JSON.stringify(mergedDetails), recentBlur.id);

      const attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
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

  db.prepare(`
    INSERT INTO security_events (
      participant_id, attempt_id, exam_session_number, event_type, severity,
      counts_as_violation, details_json, ip_address, user_agent, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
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

  const attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ?').get(attemptId);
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

    db.prepare(`
      UPDATE quiz_attempts
      SET violation_count = ?,
          is_flagged = ?,
          updated_at = ?
      WHERE id = ?
    `).run(newCount, isFlagged, now, attemptId);

    if (shouldTerminate) {
      finalizeAttempt(db, attemptId, {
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
    db.prepare('UPDATE quiz_attempts SET is_flagged = 1, updated_at = ? WHERE id = ?').run(now, attemptId);
  }

  return {
    deduplicated: false,
    violationCount: attempt.violation_count,
    maxViolations,
    terminated: false,
  };
}

export function recordParticipantSecurityEvent(db, participant, { eventType, details, ipAddress, userAgent }) {
  return withTransaction(db, () => {
    const settings = getQuizSettings(db);
    if (settings.exam_status === 'WAITING') {
      throw new AppError(403, 'EXAM_NOT_STARTED', 'The organizer has not started the exam yet. Please wait.');
    }

    const attempt = db.prepare(
      'SELECT id FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 ORDER BY id DESC LIMIT 1'
    ).get(participant.id);

    return insertSecurityEvent(db, {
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
export function getParticipantResults(db, participant) {
  const settings = getQuizSettings(db);
  if (settings.exam_status === 'WAITING') {
    throw new AppError(403, 'EXAM_NOT_STARTED', 'The organizer has not started the exam yet. Please wait.');
  }
  const attempt = db.prepare(
    'SELECT * FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 ORDER BY id DESC LIMIT 1'
  ).get(participant.id);

  if (!attempt) {
    throw new AppError(404, 'NO_ATTEMPT', 'No quiz attempt found for this participant.');
  }

  if (attempt.status === 'IN_PROGRESS') {
    const synced = withTransaction(db, () => syncAttemptProgress(db, attempt.id, Date.now()));
    if (synced.status === 'IN_PROGRESS') {
      throw new AppError(409, 'ATTEMPT_IN_PROGRESS', 'Quiz is still in progress. Results are unavailable until completion.');
    }
    return buildResultsPayload(db, participant, synced, settings);
  }

  return buildResultsPayload(db, participant, attempt, settings);
}

function buildResultsPayload(db, participant, attempt, settings) {
  const allowReview = Boolean(settings.allow_answer_review);
  let answerReview = null;

  if (allowReview) {
    const rows = db.prepare(`
      SELECT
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
      ORDER BY pa.question_index ASC
    `).all(attempt.id);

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
