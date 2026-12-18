import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { isUniqueConstraintError, withTransaction } from '../db/database.js';
import {
  PARTICIPANT_COOKIE,
  clearAuthCookie,
  createSession,
  requireParticipantAuth,
  revokeSessionByRawToken,
  setAuthCookie,
} from '../middleware/auth.js';
import {
  generateToken,
  generateVerificationCode,
  hashPassword,
  maskMobileNumber,
  normalizeCollegeName,
  normalizeEmail,
  normalizeMobileNumber,
  normalizeParticipantCode,
  normalizeRollNumber,
  sha256,
  verifyPassword,
} from '../utils/crypto.js';
import { sendVerificationEmail } from '../utils/email.js';
import { createRateLimiter } from '../utils/rateLimit.js';
import { getQuizSettings, serializePublicSettings } from '../services/quizEngine.js';

const registerSchema = z.object({
  fullName: z.string().trim().min(2, 'Full name must be at least 2 characters').max(120),
  email: z.string().trim().email('Valid college email address is required').max(180),
  mobileNumber: z.string().trim().min(10, 'Valid mobile number is required (min 10 digits)').max(24),
  collegeName: z.string().trim().min(2, 'College name is required').max(160),
  department: z.string().trim().min(2, 'Department is required').max(100),
  academicYear: z.string().trim().min(1, 'Year of study is required').max(40),
  collegeRollNumber: z
    .string()
    .trim()
    .min(2, 'College roll number is required')
    .max(50)
    .regex(/^[A-Za-z0-9\s\-_./\\]+$/, 'College roll number contains unsupported characters'),
  participantCode: z
    .string()
    .trim()
    .min(3, 'Participant ID must be at least 3 characters')
    .max(40)
    .regex(/^[A-Za-z0-9_-]+$/, 'Participant ID may only contain letters, numbers, hyphens, and underscores')
    .optional(),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
});

const loginSchema = z.object({
  email: z.string().trim().email('Valid email is required'),
  password: z.string().min(1, 'Password is required'),
});

const verifyEmailSchema = z.union([
  z.object({ token: z.string().trim().min(10) }),
  z.object({
    email: z.string().trim().email(),
    code: z.string().trim().regex(/^\d{6}$/, 'Email verification OTP must be 6 digits'),
  }),
]);

const DUPLICATE_MESSAGES = {
  DUPLICATE_EMAIL:
    'An account with this email address is already registered. Only one registration per participant is permitted.',
  DUPLICATE_MOBILE:
    'This mobile number is already registered with an existing account. Creating multiple accounts with the same mobile number is not allowed.',
  DUPLICATE_COLLEGE_ROLL:
    'A participant with this College Name and Roll Number is already registered. Only one registration per student is allowed.',
  DUPLICATE_PARTICIPANT_ID:
    'This unique Participant ID is already registered.',
};

async function recordDuplicateAttempt(executor, {
  parsed,
  normalizedEmail,
  normalizedMobile,
  participantCode,
  conflictType,
  matchedParticipantId,
  req,
}) {
  await executor.run(
    `INSERT INTO duplicate_registration_attempts (
      attempted_full_name, attempted_email, attempted_normalized_email,
      attempted_mobile, attempted_normalized_mobile,
      attempted_college_name, attempted_department, attempted_academic_year,
      attempted_roll_number, attempted_participant_code,
      conflict_type, matched_participant_id, ip_address, user_agent, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    parsed.fullName || null,
    parsed.email?.trim() || null,
    normalizedEmail || null,
    parsed.mobileNumber?.trim() || null,
    normalizedMobile || null,
    parsed.collegeName || null,
    parsed.department || null,
    parsed.academicYear || null,
    parsed.collegeRollNumber || null,
    participantCode || null,
    conflictType,
    matchedParticipantId ?? null,
    req.ip || null,
    req.get('user-agent') || null,
    Date.now()
  );
}

function serializeParticipantProfile(row) {
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.normalized_email,
    maskedMobile: row.mobile_number ? maskMobileNumber(row.mobile_number) : null,
    collegeName: row.college_name,
    department: row.department || null,
    academicYear: row.academic_year || null,
    collegeRollNumber: row.college_roll_number || null,
    participantCode: row.participant_code,
    emailVerified: Boolean(row.email_verified),
    fullyVerified: Boolean(row.email_verified),
  };
}

function mapUniqueConstraintError(err) {
  const hint = `${err?.constraint || ''} ${err?.message || ''}`.toLowerCase();
  if (hint.includes('mobile')) return 'DUPLICATE_MOBILE';
  if (hint.includes('roll') || hint.includes('college_roll')) return 'DUPLICATE_COLLEGE_ROLL';
  if (hint.includes('participant_code')) return 'DUPLICATE_PARTICIPANT_ID';
  return 'DUPLICATE_EMAIL';
}

export function createAuthRouter(
  db,
  { onOtpDispatched = null, emailTransporter = null, emailFetchImpl = fetch } = {}
) {
  const router = express.Router();
  const authLimiter = createRateLimiter({ windowMs: 60_000, max: 30, keyPrefix: 'auth' });

  router.post('/register', authLimiter, async (req, res, next) => {
    try {
      const settings = await getQuizSettings(db);
      if (!settings.registration_open) {
        return res.status(403).json({
          error: 'REGISTRATION_CLOSED',
          message: 'Participant registration is currently closed by the administrator.',
        });
      }

      const parsed = registerSchema.parse(req.body);
      const normalizedEmail = normalizeEmail(parsed.email);
      const normalizedMobile = normalizeMobileNumber(parsed.mobileNumber);
      if (!normalizedMobile) {
        return res.status(400).json({
          error: 'INVALID_MOBILE_NUMBER',
          message: 'Enter a valid 10-to-15 digit mobile number.',
        });
      }

      const normalizedCollegeName = normalizeCollegeName(parsed.collegeName);
      const normalizedRollNumber = normalizeRollNumber(parsed.collegeRollNumber);
      if (!normalizedCollegeName || !normalizedRollNumber) {
        return res.status(400).json({
          error: 'INVALID_COLLEGE_ROLL',
          message: 'Valid College Name and Roll Number are required.',
        });
      }

      const participantCode = normalizeParticipantCode(
        parsed.participantCode ||
          `CLD-${normalizedRollNumber.slice(0, 12)}-${crypto.randomInt(100, 999)}`
      );

      const now = Date.now();
      const rawToken = generateToken(24);
      const emailOtp = generateVerificationCode();
      const otpExpiresAt = now + config.verificationTtlMs;
      const passwordHash = hashPassword(parsed.password);

      let txOutcome;
      try {
        txOutcome = await withTransaction(db, async (tx) => {
          const existingEmail = await tx.get(
            'SELECT id FROM participants WHERE normalized_email = ?',
            normalizedEmail
          );
          if (existingEmail) {
            await recordDuplicateAttempt(tx, {
              parsed,
              normalizedEmail,
              normalizedMobile,
              participantCode,
              conflictType: 'DUPLICATE_EMAIL',
              matchedParticipantId: existingEmail.id,
              req,
            });
            return { duplicate: 'DUPLICATE_EMAIL' };
          }

          const existingMobile = await tx.get(
            'SELECT id FROM participants WHERE normalized_mobile = ?',
            normalizedMobile
          );
          if (existingMobile) {
            await recordDuplicateAttempt(tx, {
              parsed,
              normalizedEmail,
              normalizedMobile,
              participantCode,
              conflictType: 'DUPLICATE_MOBILE',
              matchedParticipantId: existingMobile.id,
              req,
            });
            return { duplicate: 'DUPLICATE_MOBILE' };
          }

          const existingCollegeRoll = await tx.get(
            'SELECT id FROM participants WHERE normalized_college_name = ? AND normalized_roll_number = ?',
            normalizedCollegeName,
            normalizedRollNumber
          );
          if (existingCollegeRoll) {
            await recordDuplicateAttempt(tx, {
              parsed,
              normalizedEmail,
              normalizedMobile,
              participantCode,
              conflictType: 'DUPLICATE_COLLEGE_ROLL',
              matchedParticipantId: existingCollegeRoll.id,
              req,
            });
            return { duplicate: 'DUPLICATE_COLLEGE_ROLL' };
          }

          const existingCode = await tx.get(
            'SELECT id FROM participants WHERE participant_code = ?',
            participantCode
          );
          if (existingCode) {
            await recordDuplicateAttempt(tx, {
              parsed,
              normalizedEmail,
              normalizedMobile,
              participantCode,
              conflictType: 'DUPLICATE_PARTICIPANT_ID',
              matchedParticipantId: existingCode.id,
              req,
            });
            return { duplicate: 'DUPLICATE_PARTICIPANT_ID' };
          }

          const insertRes = await tx.run(
            `INSERT INTO participants (
              full_name, email, normalized_email,
              mobile_number, normalized_mobile,
              college_name, normalized_college_name,
              department, academic_year,
              college_roll_number, normalized_roll_number,
              participant_code, password_hash,
              email_verified, mobile_verified,
              verification_token_hash, verification_code_hash, verification_expires_at,
              email_otp_attempts, email_otp_resend_count, email_otp_last_sent_at,
              mobile_otp_hash, mobile_otp_expires_at,
              mobile_otp_attempts, mobile_otp_resend_count, mobile_otp_last_sent_at,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 0, 0, ?, NULL, NULL, 0, 0, NULL, ?, ?) RETURNING id`,
            parsed.fullName,
            parsed.email.trim(),
            normalizedEmail,
            parsed.mobileNumber.trim(),
            normalizedMobile,
            parsed.collegeName.trim(),
            normalizedCollegeName,
            parsed.department.trim(),
            parsed.academicYear.trim(),
            parsed.collegeRollNumber.trim(),
            normalizedRollNumber,
            participantCode,
            passwordHash,
            sha256(rawToken),
            sha256(emailOtp),
            otpExpiresAt,
            now,
            now,
            now
          );

          return { duplicate: null, participantId: Number(insertRes.lastInsertRowid) };
        });
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          const conflictType = mapUniqueConstraintError(err);
          await recordDuplicateAttempt(db, {
            parsed,
            normalizedEmail,
            normalizedMobile,
            participantCode,
            conflictType,
            matchedParticipantId: null,
            req,
          });
          return res.status(409).json({
            error: conflictType,
            message: DUPLICATE_MESSAGES[conflictType],
          });
        }
        throw err;
      }

      if (txOutcome?.duplicate) {
        return res.status(409).json({
          error: txOutcome.duplicate,
          message: DUPLICATE_MESSAGES[txOutcome.duplicate],
        });
      }

      const origin = req.headers.origin || config.appOrigin;
      const verificationUrl = `${origin}/verify-email?token=${encodeURIComponent(rawToken)}`;

      try {
        await sendVerificationEmail({
          toEmail: normalizedEmail,
          fullName: parsed.fullName,
          participantCode,
          verificationUrl,
          verificationCode: emailOtp,
          onOtpDispatched,
          transporter: emailTransporter,
          fetchImpl: emailFetchImpl,
        });
      } catch (deliveryErr) {
        await db.run(
          'DELETE FROM participants WHERE id = ? AND email_verified = 0',
          txOutcome.participantId
        );
        throw deliveryErr;
      }

      return res.status(201).json({
        registered: true,
        requiresVerification: true,
        requiresEmailVerification: true,
        participant: {
          fullName: parsed.fullName,
          email: normalizedEmail,
          maskedMobile: maskMobileNumber(normalizedMobile),
          collegeName: parsed.collegeName.trim(),
          department: parsed.department.trim(),
          academicYear: parsed.academicYear.trim(),
          collegeRollNumber: parsed.collegeRollNumber.trim(),
          participantCode,
          emailVerified: false,
          fullyVerified: false,
        },
        message: 'Registration created! Please verify your 6-digit Email OTP before logging in.',
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/verify-email', authLimiter, async (req, res, next) => {
    try {
      const payload = verifyEmailSchema.parse(req.body);
      const now = Date.now();
      let participant = null;

      if ('token' in payload) {
        participant = await db.get(
          'SELECT * FROM participants WHERE verification_token_hash = ?',
          sha256(payload.token)
        );
      } else {
        const normalized = normalizeEmail(payload.email);
        participant = await db.get(
          'SELECT * FROM participants WHERE normalized_email = ?',
          normalized
        );
      }

      if (!participant) {
        return res.status(400).json({
          error: 'INVALID_VERIFICATION',
          message: 'Invalid verification details or OTP.',
        });
      }

      if (participant.email_verified) {
        return res.json({
          verified: true,
          emailVerified: true,
          fullyVerified: true,
          email: participant.normalized_email,
          maskedMobile: participant.mobile_number ? maskMobileNumber(participant.mobile_number) : null,
          participantCode: participant.participant_code,
          message: 'Email is already verified. You may now log in.',
        });
      }

      if (!participant.verification_expires_at || participant.verification_expires_at < now) {
        return res.status(410).json({
          error: 'VERIFICATION_EXPIRED',
          message: 'Email OTP has expired. Please request a new Email OTP.',
        });
      }

      if ((participant.email_otp_attempts || 0) >= config.maxOtpAttempts) {
        return res.status(429).json({
          error: 'OTP_ATTEMPTS_EXCEEDED',
          message: 'Too many invalid Email OTP attempts. Please request a new Email OTP.',
        });
      }

      const codeMatched =
        'token' in payload
          ? participant.verification_token_hash === sha256(payload.token)
          : participant.verification_code_hash === sha256(payload.code);

      if (!codeMatched) {
        await db.run(
          'UPDATE participants SET email_otp_attempts = email_otp_attempts + 1, updated_at = ? WHERE id = ?',
          now,
          participant.id
        );
        return res.status(400).json({
          error: 'INVALID_VERIFICATION',
          message: 'Invalid Email OTP. Please check the 6-digit code and try again.',
        });
      }

      await db.run(
        `UPDATE participants
         SET email_verified = 1,
             verification_token_hash = NULL,
             verification_code_hash = NULL,
             verification_expires_at = NULL,
             email_otp_attempts = 0,
             verified_at = ?,
             updated_at = ?
         WHERE id = ?`,
        now,
        now,
        participant.id
      );

      return res.json({
        verified: true,
        emailVerified: true,
        fullyVerified: true,
        email: participant.normalized_email,
        maskedMobile: participant.mobile_number ? maskMobileNumber(participant.mobile_number) : null,
        participantCode: participant.participant_code,
        message: 'Email OTP verified successfully! You can now log in to enter the Waiting Room.',
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/resend-verification', authLimiter, async (req, res, next) => {
    try {
      const { email } = z.object({ email: z.string().trim().email() }).parse(req.body);
      const normalized = normalizeEmail(email);
      const participant = await db.get(
        'SELECT * FROM participants WHERE normalized_email = ?',
        normalized
      );

      if (!participant) {
        return res.json({
          sent: true,
          message: 'If an unverified account exists for that email, a new Email OTP has been dispatched.',
        });
      }

      if (participant.email_verified) {
        return res.status(400).json({
          error: 'ALREADY_VERIFIED',
          message: 'This email is already verified.',
        });
      }

      const now = Date.now();
      const resendCount = participant.email_otp_resend_count || 0;
      if (resendCount >= config.maxOtpResends) {
        return res.status(429).json({
          error: 'OTP_RESEND_LIMIT_EXCEEDED',
          message: 'Maximum Email OTP resend limit reached. Please contact the organizer or verify with your latest code.',
        });
      }

      if (
        participant.email_otp_last_sent_at &&
        now - participant.email_otp_last_sent_at < config.otpResendCooldownMs
      ) {
        const waitSec = Math.ceil(
          (config.otpResendCooldownMs - (now - participant.email_otp_last_sent_at)) / 1000
        );
        return res.status(429).json({
          error: 'OTP_RESEND_COOLDOWN',
          message: `Please wait ${waitSec}s before requesting a new Email OTP.`,
          retryAfterSeconds: waitSec,
        });
      }

      const rawToken = generateToken(24);
      const emailOtp = generateVerificationCode();
      const expiresAt = now + config.verificationTtlMs;

      const origin = req.headers.origin || config.appOrigin;
      const verificationUrl = `${origin}/verify-email?token=${encodeURIComponent(rawToken)}`;
      await sendVerificationEmail({
        toEmail: participant.normalized_email,
        fullName: participant.full_name,
        participantCode: participant.participant_code,
        verificationUrl,
        verificationCode: emailOtp,
        onOtpDispatched,
        transporter: emailTransporter,
        fetchImpl: emailFetchImpl,
      });

      await db.run(
        `UPDATE participants
         SET verification_token_hash = ?,
             verification_code_hash = ?,
             verification_expires_at = ?,
             email_otp_attempts = 0,
             email_otp_resend_count = ?,
             email_otp_last_sent_at = ?,
             updated_at = ?
         WHERE id = ?`,
        sha256(rawToken),
        sha256(emailOtp),
        expiresAt,
        resendCount + 1,
        now,
        now,
        participant.id
      );

      return res.json({
        sent: true,
        message: 'A new Email OTP has been sent to your registered email address.',
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/login', authLimiter, async (req, res, next) => {
    try {
      const parsed = loginSchema.parse(req.body);
      const normalized = normalizeEmail(parsed.email);
      const participant = await db.get(
        'SELECT * FROM participants WHERE normalized_email = ?',
        normalized
      );

      if (!participant || !verifyPassword(parsed.password, participant.password_hash)) {
        return res.status(401).json({
          error: 'INVALID_CREDENTIALS',
          message: 'Invalid email address or password.',
        });
      }

      const settings = await getQuizSettings(db);
      if (!participant.email_verified) {
        return res.status(403).json({
          error: 'EMAIL_NOT_VERIFIED',
          message: 'Please verify your email address with OTP before logging in.',
          email: participant.normalized_email,
          maskedMobile: participant.mobile_number ? maskMobileNumber(participant.mobile_number) : null,
          emailVerified: false,
        });
      }

      const { rawToken } = await createSession(db, {
        subjectType: 'PARTICIPANT',
        subjectId: participant.id,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
        ttlMs: config.participantSessionTtlMs,
      });

      setAuthCookie(res, PARTICIPANT_COOKIE, rawToken, config.participantSessionTtlMs);

      const attempt = await db.get(
        'SELECT id, attempt_number, exam_session_number, status, current_question_index, score FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 ORDER BY id DESC LIMIT 1',
        participant.id
      );

      const usedAttemptsInSession = (await db.get(
        'SELECT COUNT(*) AS cnt FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 AND exam_session_number = ?',
        participant.id,
        settings.exam_session_number || 1
      )).cnt;

      return res.json({
        authenticated: true,
        participant: serializeParticipantProfile(participant),
        attemptSummary: attempt
          ? {
              id: attempt.id,
              attemptNumber: attempt.attempt_number,
              examSessionNumber: attempt.exam_session_number,
              usedAttemptsInSession,
              status: attempt.status,
              currentQuestionIndex: attempt.current_question_index,
            }
          : null,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/logout', async (req, res, next) => {
    try {
      const rawToken = req.cookies?.[PARTICIPANT_COOKIE];
      await revokeSessionByRawToken(db, rawToken);
      clearAuthCookie(res, PARTICIPANT_COOKIE);
      return res.json({ loggedOut: true });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/me', async (req, res, next) => {
    try {
      const settings = await getQuizSettings(db);
      const rawToken = req.cookies?.[PARTICIPANT_COOKIE];
      if (!rawToken) {
        return res.json({
          authenticated: false,
          settings: serializePublicSettings(settings),
        });
      }

      const sessionId = sha256(rawToken);
      const now = Date.now();
      const row = await db.get(
        `SELECT
          s.id AS session_id,
          s.expires_at,
          s.revoked_at,
          p.*
        FROM sessions s
        JOIN participants p ON p.id = s.subject_id
        WHERE s.id = ? AND s.subject_type = 'PARTICIPANT'`,
        sessionId
      );

      if (!row || row.revoked_at !== null || row.expires_at <= now) {
        clearAuthCookie(res, PARTICIPANT_COOKIE);
        return res.json({
          authenticated: false,
          settings: serializePublicSettings(settings),
        });
      }

      const attempt = await db.get(
        'SELECT id, attempt_number, exam_session_number, status, current_question_index, violation_count FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 ORDER BY id DESC LIMIT 1',
        row.id
      );

      const usedAttemptsInSession = (await db.get(
        'SELECT COUNT(*) AS cnt FROM quiz_attempts WHERE participant_id = ? AND is_valid_slot = 1 AND exam_session_number = ?',
        row.id,
        settings.exam_session_number || 1
      )).cnt;

      return res.json({
        authenticated: true,
        participant: serializeParticipantProfile(row),
        attemptSummary: attempt
          ? {
              id: attempt.id,
              attemptNumber: attempt.attempt_number,
              examSessionNumber: attempt.exam_session_number,
              usedAttemptsInSession,
              status: attempt.status,
              currentQuestionIndex: attempt.current_question_index,
              violationCount: attempt.violation_count,
            }
          : null,
        settings: serializePublicSettings(settings),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.requireParticipant = requireParticipantAuth(db);
  return router;
}
