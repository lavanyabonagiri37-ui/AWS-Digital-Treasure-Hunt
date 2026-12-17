import express from 'express';
import { z } from 'zod';
import { AWS_CATEGORIES, TREASURE_LEVELS } from '../db/schema.js';
import { requireParticipantAuth } from '../middleware/auth.js';
import {
  detectGoogleScannerUserAgent,
  getCurrentQuizState,
  getParticipantResults,
  getQuizSettings,
  recordParticipantSecurityEvent,
  serializePublicSettings,
  startOrResumeAttempt,
  submitQuizAnswer,
  syncAttemptProgress,
} from '../services/quizEngine.js';
import { withTransaction } from '../db/database.js';
import { createRateLimiter } from '../utils/rateLimit.js';

const answerSchema = z.object({
  questionIndex: z.number().int().min(0).max(9),
  selectedDisplayIndex: z.number().int().min(0).max(3),
});

const securityEventSchema = z.object({
  eventType: z.enum([
    'TAB_SWITCH',
    'WINDOW_BLUR',
    'COPY_ATTEMPT',
    'CUT_ATTEMPT',
    'PASTE_ATTEMPT',
    'CONTEXT_MENU',
    'SCREENSHOT_ATTEMPT',
    'PRINT_ATTEMPT',
    'DEVTOOLS_SHORTCUT',
    'NAVIGATION_ATTEMPT',
    'CONCURRENT_TAB',
    'GOOGLE_SCAN_ATTEMPT',
  ]),
  details: z.record(z.unknown()).optional(),
});

export function createQuizRouter(db, examEventsHub = null) {
  const router = express.Router();
  const requireAuth = requireParticipantAuth(db);
  const quizLimiter = createRateLimiter({ windowMs: 60_000, max: 180, keyPrefix: 'quiz' });

  function getTabId(req) {
    const raw = req.get('x-tab-id') || req.body?.tabId;
    return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 64) : null;
  }

  function getClientMeta(req) {
    return {
      ipAddress: req.ip || null,
      userAgent: req.get('user-agent') || null,
    };
  }

  async function recordAutomatedScannerIfDetected(req, routePath) {
    const meta = getClientMeta(req);
    const scannerSignature = detectGoogleScannerUserAgent(meta.userAgent);
    if (!scannerSignature || !req.participant) return;

    const recent = await db.get(
      `SELECT id FROM security_events
       WHERE participant_id = ? AND event_type = 'GOOGLE_SCANNER_BOT' AND created_at > ?
       LIMIT 1`,
      req.participant.id,
      Date.now() - 60_000
    );

    if (!recent) {
      await recordParticipantSecurityEvent(db, req.participant, {
        eventType: 'GOOGLE_SCANNER_BOT',
        details: { scannerSignature, path: routePath },
        ...meta,
      });
    }
  }

  router.get('/instructions', async (req, res, next) => {
    try {
      const settings = await getQuizSettings(db);
      const activeQuestionCount = (await db.get(
        'SELECT COUNT(*) AS cnt FROM quiz_questions WHERE is_active = 1'
      )).cnt;

      const totalQuestions = Math.min(10, activeQuestionCount);

      return res.json({
        eventTitle: settings.event_title,
        examStatus: settings.exam_status || 'WAITING',
        examStartedAt: settings.exam_started_at ?? null,
        examEndedAt: settings.exam_ended_at ?? null,
        serverNowMs: Date.now(),
        tagline: 'Decode. Discover. Conquer.',
        storyline:
          'You are a Cloud Detective. A mysterious digital treasure is hidden inside the AWS cloud. To discover it, you must solve each challenge correctly to unlock the next level and claim the treasure.',
        categories: AWS_CATEGORIES,
        levels: TREASURE_LEVELS.slice(0, Math.max(totalQuestions, 1)),
        totalQuestions,
        totalDurationSeconds: settings.question_duration_seconds * Math.max(totalQuestions, 1),
        activeQuestionPoolCount: activeQuestionCount,
        settings: serializePublicSettings(settings),
        securityDisclosure:
          'Tab switching, window focus loss, copy/paste attempts, right-click menus, browser print/screenshot shortcuts, Google Lens / Circle to Search / browser side-panel scans, screen-capture APIs, and injected scan overlays are monitored and logged. Browser controls cannot detect external camera photographs taken from a separate physical device.',
      });
    } catch (err) {
      return next(err);
    }
  });

  // Server-Sent Events stream for real-time Waiting Room -> Question 1 launch & End Exam signals
  router.get('/events', requireAuth, async (req, res, next) => {
    try {
      if (!examEventsHub) {
        return res.status(503).json({ error: 'EVENTS_UNAVAILABLE', message: 'Real-time event stream unavailable.' });
      }
      const settings = await getQuizSettings(db);
      return examEventsHub.registerStudentClient(req, res, req.participant.id, {
        examStatus: settings.exam_status || 'WAITING',
        examStartedAt: settings.exam_started_at ?? null,
        examEndedAt: settings.exam_ended_at ?? null,
        lateEntryPolicy: settings.late_entry_policy || 'ALLOW',
        serverNowMs: Date.now(),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/start', quizLimiter, requireAuth, async (req, res, next) => {
    try {
      const tabId = getTabId(req);
      const { attempt, resumed } = await startOrResumeAttempt(
        db,
        req.participant,
        req.participantSessionId,
        tabId,
        getClientMeta(req)
      );
      await recordAutomatedScannerIfDetected(req, '/api/quiz/start');
      const state = await getCurrentQuizState(
        db,
        req.participant,
        req.participantSessionId,
        tabId,
        getClientMeta(req)
      );
      return res.status(resumed ? 200 : 201).json({
        started: true,
        resumed,
        attemptStatus: attempt.status,
        state,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/current', quizLimiter, requireAuth, async (req, res, next) => {
    try {
      await recordAutomatedScannerIfDetected(req, '/api/quiz/current');
      const tabId = getTabId(req);
      const state = await getCurrentQuizState(
        db,
        req.participant,
        req.participantSessionId,
        tabId,
        getClientMeta(req)
      );
      return res.json(state);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/answer', quizLimiter, requireAuth, async (req, res, next) => {
    try {
      await recordAutomatedScannerIfDetected(req, '/api/quiz/answer');
      const parsed = answerSchema.parse(req.body);
      const tabId = getTabId(req);
      const result = await submitQuizAnswer(
        db,
        req.participant,
        req.participantSessionId,
        tabId,
        parsed,
        getClientMeta(req)
      );
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/heartbeat', quizLimiter, requireAuth, async (req, res, next) => {
    try {
      const tabId = getTabId(req);
      const state = await getCurrentQuizState(
        db,
        req.participant,
        req.participantSessionId,
        tabId,
        getClientMeta(req)
      );
      return res.json({
        ok: !state.finished,
        serverNowMs: Date.now(),
        finished: Boolean(state.finished),
        status: state.status || 'NONE',
        terminationReason: state.terminationReason ?? null,
        questionIndex: state.questionIndex ?? null,
        questionDeadlineAtMs: state.questionDeadlineAtMs ?? null,
        violationCount: state.violationCount ?? 0,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/release-tab', requireAuth, async (req, res, next) => {
    try {
      const tabId = getTabId(req);
      if (tabId) {
        await withTransaction(db, async (tx) => {
          const attempt = await tx.get(
            "SELECT id, active_tab_id FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 AND status = 'IN_PROGRESS'",
            req.participant.id
          );
          if (!attempt) return;
          if (attempt.active_tab_id === tabId) {
            await tx.run('UPDATE quiz_attempts SET active_tab_id = NULL WHERE id = ?', attempt.id);
          }
          await syncAttemptProgress(tx, attempt.id, Date.now());
        });
      }
      return res.json({ released: true });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/security-event', quizLimiter, requireAuth, async (req, res, next) => {
    try {
      const parsed = securityEventSchema.parse(req.body);
      const outcome = await recordParticipantSecurityEvent(db, req.participant, {
        eventType: parsed.eventType,
        details: parsed.details || null,
        ...getClientMeta(req),
      });
      return res.json(outcome);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/results', quizLimiter, requireAuth, async (req, res, next) => {
    try {
      const results = await getParticipantResults(db, req.participant);
      return res.json(results);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
