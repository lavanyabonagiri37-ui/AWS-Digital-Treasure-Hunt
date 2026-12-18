import express from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { withTransaction } from '../db/database.js';
import { AWS_CATEGORIES } from '../db/schema.js';
import {
  ADMIN_COOKIE,
  clearAuthCookie,
  createSession,
  requireAdminAuth,
  revokeSessionByRawToken,
  setAuthCookie,
} from '../middleware/auth.js';
import {
  endExamEvent,
  finalizeAttempt,
  getExamParticipantCounts,
  getQuizSettings,
  prepareNewExamSession,
  serializePublicSettings,
  startExamEvent,
} from '../services/quizEngine.js';
import {
  getCurrentPracticeState,
  getPracticeHistory,
  getPracticeResults,
  startPracticeAttempt,
  submitPracticeAnswer,
} from '../services/practiceEngine.js';
import {
  canonicalizeEmailAlias,
  maskMobileNumber,
  verifyPassword,
} from '../utils/crypto.js';
import { createRateLimiter } from '../utils/rateLimit.js';

const adminLoginSchema = z.object({
  username: z.string().trim().min(1, 'Username is required'),
  password: z.string().min(1, 'Password is required'),
});

const questionSchema = z.object({
  category: z.enum(AWS_CATEGORIES),
  difficulty: z.enum(['beginner', 'intermediate']).default('beginner'),
  missionTitle: z.string().trim().min(3).max(120),
  clueText: z.string().trim().min(5).max(300),
  questionText: z.string().trim().min(10).max(800),
  optionA: z.string().trim().min(1).max(400),
  optionB: z.string().trim().min(1).max(400),
  optionC: z.string().trim().min(1).max(400),
  optionD: z.string().trim().min(1).max(400),
  correctOption: z.enum(['A', 'B', 'C', 'D']),
  explanation: z.string().trim().min(5).max(600),
  isActive: z.boolean().default(true),
});

const settingsSchema = z.object({
  eventTitle: z.string().trim().min(3).max(120).optional(),
  registrationOpen: z.boolean().optional(),
  quizEnabled: z.boolean().optional(),
  lateEntryPolicy: z.enum(['ALLOW', 'BLOCK']).optional(),
  maxAttempts: z.number().int().min(0).max(50).optional(),
  maxExamSessions: z.number().int().min(0).max(50).optional(),
  quizStartAt: z.number().int().nullable().optional(),
  quizEndAt: z.number().int().nullable().optional(),
  maxViolations: z.number().int().min(1).max(20).optional(),
  questionDurationSeconds: z.number().int().min(10).max(120).optional(),
  allowAnswerReview: z.boolean().optional(),
  requireEmailVerification: z.boolean().optional(),
});

const reasonSchema = z.object({
  reason: z.string().trim().min(3, 'An audit reason is required (min 3 characters)').max(300),
});

const practiceStartSchema = z.object({
  restart: z.boolean().optional(),
});

const practiceAnswerSchema = z.object({
  practiceAttemptId: z.number().int().positive().optional(),
  questionIndex: z.number().int().min(0).max(9),
  selectedDisplayIndex: z.number().int().min(0).max(3),
});

/**
 * Neutralize spreadsheet formula injection when exporting user-supplied strings to CSV.
 */
function sanitizeCsvCell(value) {
  const str = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function createAdminRouter(db, examEventsHub = null) {
  const router = express.Router();
  const requireAdmin = requireAdminAuth(db);
  const adminAuthLimiter = createRateLimiter({ windowMs: 60_000, max: 20, keyPrefix: 'admin-auth' });

  async function logAdminAudit(executor, adminId, action, targetType, targetId, reason, metadata = null) {
    await executor.run(
      `INSERT INTO admin_audit_logs (admin_id, action, target_type, target_id, reason, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      adminId,
      action,
      targetType,
      targetId !== null && targetId !== undefined ? String(targetId) : null,
      reason || null,
      metadata ? JSON.stringify(metadata) : null,
      Date.now()
    );
  }

  router.post('/login', adminAuthLimiter, async (req, res, next) => {
    try {
      const parsed = adminLoginSchema.parse(req.body);
      const lookup = parsed.username.trim().toLowerCase();
      const admin = await db.get(
        'SELECT * FROM administrators WHERE LOWER(TRIM(username)) = ? OR LOWER(TRIM(email)) = ?',
        lookup,
        lookup
      );

      if (!admin || !verifyPassword(parsed.password, admin.password_hash)) {
        return res.status(401).json({
          error: 'INVALID_ADMIN_CREDENTIALS',
          message: 'Invalid administrator credentials.',
        });
      }

      await db.run('UPDATE administrators SET last_login_at = ? WHERE id = ?', Date.now(), admin.id);

      const { rawToken } = await createSession(db, {
        subjectType: 'ADMIN',
        subjectId: admin.id,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
        ttlMs: config.adminSessionTtlMs,
      });

      setAuthCookie(res, ADMIN_COOKIE, rawToken, config.adminSessionTtlMs);

      return res.json({
        authenticated: true,
        admin: {
          id: admin.id,
          username: admin.username,
          email: admin.email,
          fullName: admin.full_name,
          role: admin.role,
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/logout', async (req, res, next) => {
    try {
      const rawToken = req.cookies?.[ADMIN_COOKIE];
      await revokeSessionByRawToken(db, rawToken);
      clearAuthCookie(res, ADMIN_COOKIE);
      return res.json({ loggedOut: true });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/me', requireAdmin, (req, res) => {
    return res.json({ authenticated: true, admin: req.admin });
  });

  router.get('/events', requireAdmin, async (req, res, next) => {
    try {
      if (!examEventsHub) {
        return res.status(503).json({ error: 'EVENTS_UNAVAILABLE', message: 'Real-time event stream unavailable.' });
      }
      const settings = await getQuizSettings(db);
      return examEventsHub.registerAdminClient(req, res, {
        examStatus: settings.exam_status || 'WAITING',
        examStartedAt: settings.exam_started_at ?? null,
        examEndedAt: settings.exam_ended_at ?? null,
        serverNowMs: Date.now(),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/exam/start', requireAdmin, async (req, res, next) => {
    try {
      const connectedParticipantIds = examEventsHub
        ? examEventsHub.getConnectedParticipantIds()
        : new Set();

      const result = await startExamEvent(db, req.admin.id, { connectedParticipantIds });

      examEventsHub?.broadcastExamStarted({
        examStatus: 'RUNNING',
        examStartedAt: result.examStartedAt,
        lateEntryPolicy: result.settings.lateEntryPolicy,
      });

      return res.json({
        started: true,
        examStatus: 'RUNNING',
        ...result,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/exam/end', requireAdmin, async (req, res, next) => {
    try {
      const rawReason = typeof req.body?.reason === 'string' && req.body.reason.trim().length >= 3
        ? req.body.reason.trim().slice(0, 300)
        : 'Organizer ended the exam';
      const result = await endExamEvent(db, req.admin.id, rawReason);

      examEventsHub?.broadcastExamEnded({
        examStatus: 'ENDED',
        examEndedAt: result.examEndedAt,
      });

      return res.json({
        ended: true,
        examStatus: 'ENDED',
        ...result,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/exam/new-session', requireAdmin, async (req, res, next) => {
    try {
      const rawReason = typeof req.body?.reason === 'string' && req.body.reason.trim().length >= 3
        ? req.body.reason.trim().slice(0, 300)
        : 'Organizer prepared next exam session';
      const result = await prepareNewExamSession(db, req.admin.id, rawReason);

      examEventsHub?.broadcastExamState({
        examStatus: 'WAITING',
        examSessionNumber: result.examSessionNumber,
      });

      return res.json({
        prepared: true,
        examStatus: 'WAITING',
        ...result,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/overview', requireAdmin, async (req, res, next) => {
    try {
      const stats = await db.get(`
        SELECT
          (SELECT COUNT(*) FROM participants) AS total_participants,
          (SELECT COUNT(*) FROM participants WHERE email_verified = 1 AND mobile_verified = 1) AS verified_participants,
          (SELECT COUNT(*) FROM duplicate_registration_attempts) AS duplicate_registration_blocks,
          (SELECT COUNT(*) FROM quiz_attempts WHERE is_valid_slot = 1) AS total_valid_attempts,
          (SELECT COUNT(*) FROM quiz_attempts WHERE is_valid_slot = 1 AND status = 'IN_PROGRESS') AS active_attempts,
          (SELECT COUNT(*) FROM quiz_attempts WHERE is_valid_slot = 1 AND status = 'COMPLETED') AS completed_attempts,
          (SELECT COUNT(*) FROM quiz_attempts WHERE is_valid_slot = 1 AND status = 'TERMINATED') AS terminated_attempts,
          (SELECT COUNT(*) FROM quiz_attempts WHERE is_valid_slot = 1 AND status = 'DISQUALIFIED') AS disqualified_attempts,
          (SELECT COUNT(*) FROM quiz_attempts WHERE is_valid_slot = 1 AND is_flagged = 1) AS flagged_attempts,
          (SELECT ROUND(CAST(AVG(score) AS NUMERIC), 1) FROM quiz_attempts WHERE is_valid_slot = 1 AND status IN ('COMPLETED', 'TERMINATED')) AS avg_score,
          (SELECT ROUND(CAST(AVG(total_time_ms) AS NUMERIC), 0) FROM quiz_attempts WHERE is_valid_slot = 1 AND status = 'COMPLETED') AS avg_time_ms,
          (SELECT COUNT(*) FROM security_events) AS total_security_events,
          (SELECT COUNT(*) FROM security_events WHERE counts_as_violation = 1) AS total_violations,
          (SELECT COUNT(*) FROM security_events WHERE event_type = 'SCREENSHOT_ATTEMPT') AS screenshot_events,
          (SELECT COUNT(*) FROM security_events WHERE event_type = 'PRINT_ATTEMPT' OR (event_type = 'SCREENSHOT_ATTEMPT' AND details_json LIKE '%PRINT_SHORTCUT%')) AS print_events,
          (SELECT COUNT(*) FROM security_events WHERE event_type = 'TAB_SWITCH') AS tab_switch_events,
          (SELECT COUNT(*) FROM security_events WHERE event_type IN ('GOOGLE_SCAN_ATTEMPT', 'GOOGLE_SCANNER_BOT')) AS google_scan_events,
          (SELECT COUNT(*) FROM quiz_questions WHERE is_active = 1) AS active_questions
      `);

      const categoryBreakdown = await db.all(`
        SELECT
          qq.category,
          COUNT(pa.id) AS total_answered,
          SUM(CASE WHEN pa.is_correct = 1 THEN 1 ELSE 0 END) AS correct_count
        FROM quiz_questions qq
        LEFT JOIN participant_answers pa ON pa.question_id = qq.id AND pa.status IN ('ANSWERED', 'TIMEOUT')
        GROUP BY qq.category
        ORDER BY qq.category ASC
      `);

      const settings = await getQuizSettings(db);
      const connectedIds = examEventsHub ? examEventsHub.getConnectedParticipantIds() : new Set();
      const examCounts = await getExamParticipantCounts(db, connectedIds);

      return res.json({
        stats,
        examCounts,
        categoryBreakdown,
        settings: serializePublicSettings(settings),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/participants', requireAdmin, async (req, res, next) => {
    try {
      const settings = await getQuizSettings(db);
      const requireVerified = Boolean(settings?.require_email_verification);
      const connectedIds = examEventsHub ? examEventsHub.getConnectedParticipantIds() : new Set();

      const rows = await db.all(`
        SELECT
          p.id,
          p.full_name,
          p.normalized_email AS email,
          p.mobile_number,
          p.college_name,
          p.department,
          p.academic_year,
          p.college_roll_number,
          p.participant_code,
          p.email_verified,
          p.mobile_verified,
          p.verified_at,
          p.mobile_verified_at,
          p.created_at,
          qa.id AS attempt_id,
          qa.status AS attempt_status,
          qa.current_question_index,
          qa.score,
          qa.correct_count,
          qa.incorrect_count,
          qa.unanswered_count,
          qa.total_time_ms,
          qa.violation_count,
          qa.is_flagged,
          qa.achievement_level,
          qa.started_at,
          qa.completed_at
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
        ORDER BY p.created_at DESC
      `);

      const enriched = rows.map((r) => {
        let exam_stage = 'WAITING';
        if (r.attempt_status === 'IN_PROGRESS') {
          exam_stage = 'ACTIVE';
        } else if (['COMPLETED', 'TERMINATED', 'DISQUALIFIED'].includes(r.attempt_status)) {
          exam_stage = 'COMPLETED';
        } else if ((requireVerified && !r.email_verified) || !r.mobile_verified) {
          exam_stage = 'UNVERIFIED';
        }
        return {
          ...r,
          masked_mobile: r.mobile_number ? maskMobileNumber(r.mobile_number) : null,
          mobile_number: undefined,
          is_live_waiting: connectedIds.has(r.id) && exam_stage === 'WAITING',
          exam_stage,
        };
      });

      return res.json({ participants: enriched });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/attempts', requireAdmin, async (req, res, next) => {
    try {
      const statusFilter = req.query.status ? String(req.query.status) : null;
      const onlyFlagged = req.query.flagged === 'true';

      let query = `
        SELECT
          qa.*,
          p.full_name,
          p.normalized_email AS email,
          p.college_name,
          p.participant_code
        FROM quiz_attempts qa
        JOIN participants p ON p.id = qa.participant_id
        WHERE 1 = 1
      `;
      const params = [];

      if (statusFilter) {
        query += ' AND qa.status = ?';
        params.push(statusFilter);
      }
      if (onlyFlagged) {
        query += ' AND (qa.is_flagged = 1 OR qa.violation_count > 0)';
      }

      query += ' ORDER BY qa.updated_at DESC';
      const attempts = await db.all(query, ...params);
      return res.json({ attempts });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/attempts/:id/disqualify', requireAdmin, async (req, res, next) => {
    try {
      const attemptId = Number(req.params.id);
      const { reason } = reasonSchema.parse(req.body);

      const updated = await withTransaction(db, async (tx) => {
        const attempt = await tx.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
        if (!attempt) {
          return null;
        }
        if (attempt.status === 'IN_PROGRESS') {
          await finalizeAttempt(tx, attemptId, {
            status: 'DISQUALIFIED',
            terminationReason: `Admin Disqualification: ${reason}`,
            completedAt: Date.now(),
          });
        } else {
          await tx.run(
            `UPDATE quiz_attempts
             SET status = 'DISQUALIFIED',
                 is_flagged = 1,
                 termination_reason = ?,
                 updated_at = ?
             WHERE id = ?`,
            `Admin Disqualification: ${reason}`,
            Date.now(),
            attemptId
          );
        }

        await logAdminAudit(tx, req.admin.id, 'DISQUALIFY_ATTEMPT', 'quiz_attempt', attemptId, reason, {
          participantId: attempt.participant_id,
          previousStatus: attempt.status,
        });

        return tx.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
      });

      if (!updated) {
        return res.status(404).json({ error: 'ATTEMPT_NOT_FOUND', message: 'Attempt not found.' });
      }
      return res.json({ attempt: updated });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/attempts/:id/reset', requireAdmin, async (req, res, next) => {
    try {
      const attemptId = Number(req.params.id);
      const { reason } = reasonSchema.parse(req.body);

      const resetResult = await withTransaction(db, async (tx) => {
        const attempt = await tx.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
        if (!attempt) return null;

        const now = Date.now();
        await tx.run(
          `UPDATE quiz_attempts
           SET is_valid_slot = 0,
               termination_reason = COALESCE(termination_reason || ' | ', '') || ?,
               updated_at = ?
           WHERE id = ?`,
          `Reset by admin: ${reason}`,
          now,
          attemptId
        );

        await logAdminAudit(tx, req.admin.id, 'RESET_ATTEMPT', 'quiz_attempt', attemptId, reason, {
          participantId: attempt.participant_id,
          previousStatus: attempt.status,
          previousScore: attempt.score,
        });

        return tx.get('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
      });

      if (!resetResult) {
        return res.status(404).json({ error: 'ATTEMPT_NOT_FOUND', message: 'Attempt not found.' });
      }
      return res.json({ reset: true, archivedAttempt: resetResult });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/security-events', requireAdmin, async (req, res, next) => {
    try {
      const limit = Math.min(Number(req.query.limit || 200), 500);
      const eventType = req.query.eventType ? String(req.query.eventType) : null;
      const category = req.query.category ? String(req.query.category) : null;

      let sql = `
        SELECT
          se.*,
          COALESCE(se.exam_session_number, qa.exam_session_number, 1) AS exam_session_number,
          p.full_name,
          p.participant_code,
          p.normalized_email AS email,
          qa.status AS attempt_status,
          qa.violation_count,
          qa.termination_reason
        FROM security_events se
        LEFT JOIN participants p ON p.id = se.participant_id
        LEFT JOIN quiz_attempts qa ON qa.id = se.attempt_id
        WHERE 1 = 1
      `;
      const params = [];
      if (eventType) {
        sql += ' AND se.event_type = ?';
        params.push(eventType);
      } else if (category === 'google_scan') {
        sql += " AND se.event_type IN ('GOOGLE_SCAN_ATTEMPT', 'GOOGLE_SCANNER_BOT')";
      } else if (category === 'screenshot') {
        sql += " AND se.event_type = 'SCREENSHOT_ATTEMPT'";
      }
      sql += ' ORDER BY se.created_at DESC LIMIT ?';
      params.push(limit);

      const events = await db.all(sql, ...params);
      return res.json({ events });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/audit-logs', requireAdmin, async (req, res, next) => {
    try {
      const logs = await db.all(`
        SELECT al.*, a.username AS admin_username, a.full_name AS admin_full_name
        FROM admin_audit_logs al
        JOIN administrators a ON a.id = al.admin_id
        ORDER BY al.created_at DESC
        LIMIT 200
      `);
      return res.json({ logs });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/duplicate-detections', requireAdmin, async (req, res, next) => {
    try {
      const blockedRows = await db.all(`
        SELECT
          d.id,
          d.attempted_full_name,
          d.attempted_normalized_email,
          d.attempted_mobile,
          d.attempted_college_name,
          d.attempted_department,
          d.attempted_academic_year,
          d.attempted_roll_number,
          d.attempted_participant_code,
          d.conflict_type,
          d.matched_participant_id,
          d.ip_address,
          d.created_at,
          p.participant_code AS matched_participant_code,
          p.full_name AS matched_full_name,
          p.normalized_email AS matched_email,
          p.mobile_number AS matched_mobile,
          p.college_name AS matched_college_name,
          p.college_roll_number AS matched_roll_number
        FROM duplicate_registration_attempts d
        LEFT JOIN participants p ON p.id = d.matched_participant_id
        ORDER BY d.created_at DESC
        LIMIT 300
      `);

      const blockedAttempts = blockedRows.map((row) => ({
        id: row.id,
        attemptedFullName: row.attempted_full_name,
        attemptedEmail: row.attempted_normalized_email,
        attemptedMaskedMobile: row.attempted_mobile ? maskMobileNumber(row.attempted_mobile) : null,
        attemptedCollegeName: row.attempted_college_name,
        attemptedDepartment: row.attempted_department,
        attemptedAcademicYear: row.attempted_academic_year,
        attemptedRollNumber: row.attempted_roll_number,
        attemptedParticipantCode: row.attempted_participant_code,
        conflictType: row.conflict_type,
        matchedParticipantId: row.matched_participant_id,
        matchedParticipantCode: row.matched_participant_code,
        matchedFullName: row.matched_full_name,
        matchedEmail: row.matched_email,
        matchedMaskedMobile: row.matched_mobile ? maskMobileNumber(row.matched_mobile) : null,
        matchedCollegeName: row.matched_college_name,
        matchedRollNumber: row.matched_roll_number,
        ipAddress: row.ip_address,
        createdAt: row.created_at,
      }));

      const allParticipants = await db.all(`
        SELECT
          id, full_name, normalized_email, mobile_number,
          college_name, normalized_college_name, department, academic_year,
          college_roll_number, participant_code, email_verified, mobile_verified, created_at
        FROM participants
        ORDER BY created_at DESC
      `);

      const suspiciousClusters = [];
      const byEmailAlias = new Map();
      const byNameCollege = new Map();

      for (const p of allParticipants) {
        const aliasKey = canonicalizeEmailAlias(p.normalized_email);
        if (aliasKey) {
          if (!byEmailAlias.has(aliasKey)) byEmailAlias.set(aliasKey, []);
          byEmailAlias.get(aliasKey).push(p);
        }

        const normName = String(p.full_name || '').trim().toLowerCase().replace(/\s+/g, ' ');
        const normCol = p.normalized_college_name || String(p.college_name || '').trim().toLowerCase();
        if (normName && normCol) {
          const key = `${normName}::${normCol}`;
          if (!byNameCollege.has(key)) byNameCollege.set(key, []);
          byNameCollege.get(key).push(p);
        }
      }

      for (const [aliasKey, members] of byEmailAlias.entries()) {
        if (members.length > 1) {
          suspiciousClusters.push({
            reason: 'EMAIL_ALIAS_SIMILARITY',
            label: `Multiple accounts share canonical email alias (${aliasKey})`,
            count: members.length,
            accounts: members.map((m) => ({
              id: m.id,
              participantCode: m.participant_code,
              fullName: m.full_name,
              email: m.normalized_email,
              maskedMobile: m.mobile_number ? maskMobileNumber(m.mobile_number) : null,
              collegeName: m.college_name,
              collegeRollNumber: m.college_roll_number,
              emailVerified: Boolean(m.email_verified),
              mobileVerified: Boolean(m.mobile_verified),
            })),
          });
        }
      }

      for (const [, members] of byNameCollege.entries()) {
        if (members.length > 1) {
          suspiciousClusters.push({
            reason: 'SAME_NAME_AND_COLLEGE',
            label: `Multiple registrations with identical name "${members[0].full_name}" at ${members[0].college_name}`,
            count: members.length,
            accounts: members.map((m) => ({
              id: m.id,
              participantCode: m.participant_code,
              fullName: m.full_name,
              email: m.normalized_email,
              maskedMobile: m.mobile_number ? maskMobileNumber(m.mobile_number) : null,
              collegeName: m.college_name,
              collegeRollNumber: m.college_roll_number,
              emailVerified: Boolean(m.email_verified),
              mobileVerified: Boolean(m.mobile_verified),
            })),
          });
        }
      }

      const byConflictType = {
        email: blockedAttempts.filter((a) => a.conflictType === 'DUPLICATE_EMAIL').length,
        mobile: blockedAttempts.filter((a) => a.conflictType === 'DUPLICATE_MOBILE').length,
        collegeRoll: blockedAttempts.filter((a) => a.conflictType === 'DUPLICATE_COLLEGE_ROLL').length,
        participantCode: blockedAttempts.filter((a) => a.conflictType === 'DUPLICATE_PARTICIPANT_ID').length,
      };

      const unverifiedPendingCount = allParticipants.filter(
        (p) => !p.email_verified || !p.mobile_verified
      ).length;

      return res.json({
        blockedAttempts,
        suspiciousClusters,
        summary: {
          totalBlockedAttempts: blockedAttempts.length,
          byConflictType,
          suspiciousClusterCount: suspiciousClusters.length,
          unverifiedPendingCount,
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/questions', requireAdmin, async (req, res, next) => {
    try {
      const questions = await db.all('SELECT * FROM quiz_questions ORDER BY category ASC, id ASC');
      return res.json({ questions, categories: AWS_CATEGORIES });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/questions', requireAdmin, async (req, res, next) => {
    try {
      const parsed = questionSchema.parse(req.body);
      const now = Date.now();
      const result = await db.run(
        `INSERT INTO quiz_questions (
          category, difficulty, mission_title, clue_text,
          question_text, option_a, option_b, option_c, option_d,
          correct_option, explanation, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        parsed.category,
        parsed.difficulty,
        parsed.missionTitle,
        parsed.clueText,
        parsed.questionText,
        parsed.optionA,
        parsed.optionB,
        parsed.optionC,
        parsed.optionD,
        parsed.correctOption,
        parsed.explanation,
        parsed.isActive ? 1 : 0,
        now,
        now
      );

      const created = await db.get('SELECT * FROM quiz_questions WHERE id = ?', Number(result.lastInsertRowid));
      await logAdminAudit(db, req.admin.id, 'CREATE_QUESTION', 'quiz_question', created.id, 'Created new question');
      return res.status(201).json({ question: created });
    } catch (err) {
      return next(err);
    }
  });

  router.put('/questions/:id', requireAdmin, async (req, res, next) => {
    try {
      const questionId = Number(req.params.id);
      const parsed = questionSchema.parse(req.body);
      const existing = await db.get('SELECT id FROM quiz_questions WHERE id = ?', questionId);
      if (!existing) {
        return res.status(404).json({ error: 'QUESTION_NOT_FOUND', message: 'Question not found.' });
      }

      await db.run(
        `UPDATE quiz_questions
         SET category = ?,
             difficulty = ?,
             mission_title = ?,
             clue_text = ?,
             question_text = ?,
             option_a = ?,
             option_b = ?,
             option_c = ?,
             option_d = ?,
             correct_option = ?,
             explanation = ?,
             is_active = ?,
             updated_at = ?
         WHERE id = ?`,
        parsed.category,
        parsed.difficulty,
        parsed.missionTitle,
        parsed.clueText,
        parsed.questionText,
        parsed.optionA,
        parsed.optionB,
        parsed.optionC,
        parsed.optionD,
        parsed.correctOption,
        parsed.explanation,
        parsed.isActive ? 1 : 0,
        Date.now(),
        questionId
      );

      const updated = await db.get('SELECT * FROM quiz_questions WHERE id = ?', questionId);
      await logAdminAudit(db, req.admin.id, 'UPDATE_QUESTION', 'quiz_question', questionId, 'Updated question');
      return res.json({ question: updated });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/questions/archive-all', requireAdmin, async (req, res, next) => {
    try {
      const now = Date.now();
      const archivedRes = await db.run(
        'UPDATE quiz_questions SET is_active = 0, updated_at = ? WHERE is_active = 1',
        now
      );
      await logAdminAudit(db, req.admin.id, 'ARCHIVE_ALL_QUESTIONS', 'quiz_questions', null, 'Archived all active questions');
      return res.json({
        archivedCount: Number(archivedRes.changes || 0),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.delete('/questions', requireAdmin, async (req, res, next) => {
    try {
      const usedCount = (await db.get(`
        SELECT COUNT(*) AS cnt FROM quiz_questions
        WHERE id IN (SELECT DISTINCT question_id FROM participant_answers)
      `)).cnt;

      const deletedRes = await db.run(`
        DELETE FROM quiz_questions
        WHERE id NOT IN (SELECT DISTINCT question_id FROM participant_answers)
      `);

      await logAdminAudit(db, req.admin.id, 'DELETE_ALL_QUESTIONS', 'quiz_questions', null, 'Permanently deleted unused questions');
      return res.json({
        deletedCount: Number(deletedRes.changes || 0),
        skippedUsedCount: Number(usedCount || 0),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/questions/:id/archive', requireAdmin, async (req, res, next) => {
    try {
      const questionId = Number(req.params.id);
      const existing = await db.get('SELECT * FROM quiz_questions WHERE id = ?', questionId);
      if (!existing) {
        return res.status(404).json({ error: 'QUESTION_NOT_FOUND', message: 'Question not found.' });
      }

      const nextActive = req.body?.isActive === true ? 1 : 0;
      await db.run(
        'UPDATE quiz_questions SET is_active = ?, updated_at = ? WHERE id = ?',
        nextActive,
        Date.now(),
        questionId
      );

      await logAdminAudit(
        db,
        req.admin.id,
        nextActive ? 'RESTORE_QUESTION' : 'ARCHIVE_QUESTION',
        'quiz_question',
        questionId,
        nextActive ? 'Restored question to active pool' : 'Archived question'
      );

      const updated = await db.get('SELECT * FROM quiz_questions WHERE id = ?', questionId);
      return res.json({ question: updated });
    } catch (err) {
      return next(err);
    }
  });

  router.delete('/questions/:id', requireAdmin, async (req, res, next) => {
    try {
      const questionId = Number(req.params.id);
      const existing = await db.get('SELECT id FROM quiz_questions WHERE id = ?', questionId);
      if (!existing) {
        return res.status(404).json({ error: 'QUESTION_NOT_FOUND', message: 'Question not found.' });
      }

      const used = (await db.get(
        'SELECT COUNT(*) AS cnt FROM participant_answers WHERE question_id = ?',
        questionId
      )).cnt;

      if (used > 0) {
        return res.status(409).json({
          error: 'QUESTION_IN_USE',
          message: 'This question is referenced by existing quiz attempts and cannot be permanently deleted. Use the Archive button instead.',
        });
      }

      await db.run('DELETE FROM quiz_questions WHERE id = ?', questionId);
      await logAdminAudit(db, req.admin.id, 'DELETE_QUESTION', 'quiz_question', questionId, 'Permanently deleted question');
      return res.json({ deleted: true });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/settings', requireAdmin, async (req, res, next) => {
    try {
      return res.json({ settings: serializePublicSettings(await getQuizSettings(db)) });
    } catch (err) {
      return next(err);
    }
  });

  router.put('/settings', requireAdmin, async (req, res, next) => {
    try {
      const parsed = settingsSchema.parse(req.body);
      const current = await getQuizSettings(db);

      const nextStart = parsed.quizStartAt !== undefined ? parsed.quizStartAt : current.quiz_start_at;
      const nextEnd = parsed.quizEndAt !== undefined ? parsed.quizEndAt : current.quiz_end_at;
      if (nextStart && nextEnd && nextEnd <= nextStart) {
        return res.status(400).json({
          error: 'INVALID_TIME_WINDOW',
          message: 'Quiz end time must be later than quiz start time.',
        });
      }

      await db.run(
        `UPDATE quiz_settings
         SET event_title = ?,
             registration_open = ?,
             quiz_enabled = ?,
             late_entry_policy = ?,
             max_attempts = ?,
             max_exam_sessions = ?,
             quiz_start_at = ?,
             quiz_end_at = ?,
             max_violations = ?,
             question_duration_seconds = ?,
             allow_answer_review = ?,
             require_email_verification = ?,
             updated_at = ?,
             updated_by_admin_id = ?
         WHERE id = 1`,
        parsed.eventTitle ?? current.event_title,
        parsed.registrationOpen !== undefined ? (parsed.registrationOpen ? 1 : 0) : current.registration_open,
        parsed.quizEnabled !== undefined ? (parsed.quizEnabled ? 1 : 0) : current.quiz_enabled,
        parsed.lateEntryPolicy ?? current.late_entry_policy ?? 'ALLOW',
        parsed.maxAttempts !== undefined ? parsed.maxAttempts : (current.max_attempts ?? 1),
        parsed.maxExamSessions !== undefined ? parsed.maxExamSessions : (current.max_exam_sessions ?? 0),
        nextStart,
        nextEnd,
        parsed.maxViolations ?? current.max_violations,
        parsed.questionDurationSeconds ?? current.question_duration_seconds,
        parsed.allowAnswerReview !== undefined ? (parsed.allowAnswerReview ? 1 : 0) : current.allow_answer_review,
        parsed.requireEmailVerification !== undefined
          ? (parsed.requireEmailVerification ? 1 : 0)
          : current.require_email_verification,
        Date.now(),
        req.admin.id
      );

      const updated = await getQuizSettings(db);
      await logAdminAudit(db, req.admin.id, 'UPDATE_SETTINGS', 'quiz_settings', 1, 'Updated quiz configuration', parsed);
      return res.json({ settings: serializePublicSettings(updated) });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/export/csv', requireAdmin, async (req, res, next) => {
    try {
      const rows = await db.all(`
        SELECT
          p.participant_code,
          p.full_name,
          p.normalized_email AS email,
          p.college_name,
          p.department,
          p.academic_year,
          p.college_roll_number,
          p.email_verified,
          p.mobile_verified,
          qa.attempt_number,
          qa.status AS attempt_status,
          qa.score,
          qa.correct_count,
          qa.incorrect_count,
          qa.unanswered_count,
          qa.total_time_ms,
          qa.violation_count,
          qa.is_flagged,
          qa.achievement_level,
          qa.started_at,
          qa.completed_at,
          qa.termination_reason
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
        ORDER BY COALESCE(qa.score, -1) DESC, COALESCE(qa.total_time_ms, 999999999) ASC, p.created_at ASC
      `);

      const headers = [
        'Participant ID',
        'Full Name',
        'Email',
        'College',
        'Department',
        'Year',
        'College Roll Number',
        'Email Verified',
        'Mobile Verified',
        'Attempt Status',
        'Score (/100)',
        'Correct',
        'Incorrect',
        'Unanswered',
        'Time Taken (s)',
        'Security Violations',
        'Flagged',
        'Achievement Level',
        'Started At (UTC)',
        'Completed At (UTC)',
        'Notes',
      ];

      const lines = [headers.map(sanitizeCsvCell).join(',')];
      for (const r of rows) {
        const cells = [
          r.participant_code,
          r.full_name,
          r.email,
          r.college_name,
          r.department || '',
          r.academic_year || '',
          r.college_roll_number || '',
          r.email_verified ? 'Yes' : 'No',
          r.mobile_verified ? 'Yes' : 'No',
          r.attempt_status || 'NOT_STARTED',
          r.score ?? '',
          r.correct_count ?? '',
          r.incorrect_count ?? '',
          r.unanswered_count ?? '',
          r.total_time_ms !== null && r.total_time_ms !== undefined ? (r.total_time_ms / 1000).toFixed(1) : '',
          r.violation_count ?? 0,
          r.is_flagged ? 'Yes' : 'No',
          r.achievement_level || '',
          r.started_at ? new Date(r.started_at).toISOString() : '',
          r.completed_at ? new Date(r.completed_at).toISOString() : '',
          r.termination_reason || '',
        ];
        lines.push(cells.map(sanitizeCsvCell).join(','));
      }

      await logAdminAudit(db, req.admin.id, 'EXPORT_CSV', 'results', null, 'Exported participant results CSV');

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="aws-treasure-hunt-results.csv"');
      return res.status(200).send(lines.join('\r\n'));
    } catch (err) {
      return next(err);
    }
  });

  // Admin-Only Practice Mode APIs (strictly protected by requireAdmin and isolated from official records)
  router.post('/practice/start', requireAdmin, async (req, res, next) => {
    try {
      const parsed = practiceStartSchema.parse(req.body || {});
      const outcome = await startPracticeAttempt(db, req.admin.id, { restart: Boolean(parsed.restart) });
      return res.status(outcome.resumed ? 200 : 201).json(outcome);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/practice/current', requireAdmin, async (req, res, next) => {
    try {
      const state = await getCurrentPracticeState(db, req.admin.id);
      return res.json(state);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/practice/answer', requireAdmin, async (req, res, next) => {
    try {
      const parsed = practiceAnswerSchema.parse(req.body);
      const result = await submitPracticeAnswer(db, req.admin.id, parsed);
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/practice/results', requireAdmin, async (req, res, next) => {
    try {
      const attemptId = req.query.attemptId ? Number(req.query.attemptId) : null;
      const results = await getPracticeResults(db, req.admin.id, Number.isFinite(attemptId) ? attemptId : null);
      return res.json(results);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/practice/history', requireAdmin, async (req, res, next) => {
    try {
      const history = await getPracticeHistory(db, req.admin.id);
      return res.json({ history });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
