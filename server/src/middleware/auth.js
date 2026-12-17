import { config } from '../config.js';
import { generateToken, sha256 } from '../utils/crypto.js';

export const PARTICIPANT_COOKIE = 'th_participant_session';
export const ADMIN_COOKIE = 'th_admin_session';

export async function createSession(db, { subjectType, subjectId, ipAddress, userAgent, ttlMs }) {
  const rawToken = generateToken(32);
  const sessionId = sha256(rawToken);
  const now = Date.now();
  const expiresAt = now + ttlMs;

  await db.run(
    `INSERT INTO sessions (id, subject_type, subject_id, user_agent, ip_address, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    sessionId,
    subjectType,
    subjectId,
    userAgent || null,
    ipAddress || null,
    now,
    expiresAt,
    now
  );

  return { rawToken, sessionId, expiresAt };
}

export async function revokeSessionByRawToken(db, rawToken) {
  if (!rawToken) return;
  const sessionId = sha256(rawToken);
  await db.run(
    'UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
    Date.now(),
    sessionId
  );
}

export function setAuthCookie(res, cookieName, rawToken, maxAgeMs) {
  res.cookie(cookieName, rawToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
    maxAge: maxAgeMs,
  });
}

export function clearAuthCookie(res, cookieName) {
  res.clearCookie(cookieName, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
  });
}

export function requireParticipantAuth(db) {
  return async (req, res, next) => {
    try {
      const rawToken = req.cookies?.[PARTICIPANT_COOKIE];
      if (!rawToken) {
        return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Please log in to continue.' });
      }

      const sessionId = sha256(rawToken);
      const now = Date.now();
      const row = await db.get(
        `SELECT
          s.id AS session_id,
          s.expires_at,
          s.revoked_at,
          p.id,
          p.full_name,
          p.email,
          p.normalized_email,
          p.mobile_number,
          p.normalized_mobile,
          p.college_name,
          p.normalized_college_name,
          p.department,
          p.academic_year,
          p.college_roll_number,
          p.normalized_roll_number,
          p.participant_code,
          p.email_verified,
          p.mobile_verified
        FROM sessions s
        JOIN participants p ON p.id = s.subject_id
        WHERE s.id = ? AND s.subject_type = 'PARTICIPANT'`,
        sessionId
      );

      if (!row || row.revoked_at !== null || row.expires_at <= now) {
        clearAuthCookie(res, PARTICIPANT_COOKIE);
        return res.status(401).json({ error: 'SESSION_EXPIRED', message: 'Your session has expired. Please log in again.' });
      }

      if (!row.email_verified) {
        return res.status(403).json({
          error: 'EMAIL_NOT_VERIFIED',
          message: 'Please verify your email address with OTP before accessing the quiz.',
        });
      }

      if (!row.mobile_verified) {
        return res.status(403).json({
          error: 'MOBILE_NOT_VERIFIED',
          message: 'Please verify your mobile number with OTP before accessing the quiz.',
        });
      }

      await db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', now, sessionId);

      req.participant = {
        id: row.id,
        fullName: row.full_name,
        email: row.email,
        normalizedEmail: row.normalized_email,
        mobileNumber: row.mobile_number,
        normalizedMobile: row.normalized_mobile,
        collegeName: row.college_name,
        normalizedCollegeName: row.normalized_college_name,
        department: row.department,
        academicYear: row.academic_year,
        collegeRollNumber: row.college_roll_number,
        normalizedRollNumber: row.normalized_roll_number,
        participantCode: row.participant_code,
        emailVerified: Boolean(row.email_verified),
        mobileVerified: Boolean(row.mobile_verified),
      };
      req.participantSessionId = row.session_id;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export function requireAdminAuth(db) {
  return async (req, res, next) => {
    try {
      const rawToken = req.cookies?.[ADMIN_COOKIE];
      if (!rawToken) {
        return res.status(401).json({ error: 'ADMIN_UNAUTHENTICATED', message: 'Administrator authentication required.' });
      }

      const sessionId = sha256(rawToken);
      const now = Date.now();
      const row = await db.get(
        `SELECT
          s.id AS session_id,
          s.expires_at,
          s.revoked_at,
          a.id,
          a.username,
          a.email,
          a.full_name,
          a.role
        FROM sessions s
        JOIN administrators a ON a.id = s.subject_id
        WHERE s.id = ? AND s.subject_type = 'ADMIN'`,
        sessionId
      );

      if (!row || row.revoked_at !== null || row.expires_at <= now) {
        clearAuthCookie(res, ADMIN_COOKIE);
        return res.status(401).json({ error: 'ADMIN_SESSION_EXPIRED', message: 'Administrator session expired.' });
      }

      await db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', now, sessionId);

      req.admin = {
        id: row.id,
        username: row.username,
        email: row.email,
        fullName: row.full_name,
        role: row.role,
      };
      req.adminSessionId = row.session_id;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}
