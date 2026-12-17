import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ROOT_DIR, config } from '../config.js';
import { PgDatabase } from './database.js';
import { initializePostgresSchema } from './pgSchema.js';

const IDENTITY_TABLES = [
  'administrators',
  'participants',
  'quiz_questions',
  'quiz_attempts',
  'participant_answers',
  'security_events',
  'duplicate_registration_attempts',
  'admin_audit_logs',
  'practice_attempts',
  'practice_answers',
];

function safeReadAll(sqliteDb, tableName) {
  const exists = sqliteDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  if (!exists) return [];
  return sqliteDb.prepare(`SELECT * FROM ${tableName}`).all();
}

export async function migrateSqliteToPostgres({
  sqlitePath,
  connectionString,
  ssl = config.pgSsl,
}) {
  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`SQLite source database not found at: ${sqlitePath}`);
  }
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to migrate data into Supabase PostgreSQL.');
  }

  // Open SQLite strictly read-only so the original SQLite file is never modified or overwritten
  const sqliteDb = new DatabaseSync(sqlitePath, { readOnly: true });
  const pgDb = new PgDatabase(connectionString, { ssl });

  try {
    await initializePostgresSchema(pgDb);

    const summary = {};

    await pgDb.withTransaction(async (tx) => {
      // 1. administrators
      const admins = safeReadAll(sqliteDb, 'administrators');
      for (const a of admins) {
        await tx.run(
          `INSERT INTO administrators (id, username, email, full_name, password_hash, role, created_at, last_login_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO NOTHING`,
          a.id,
          a.username,
          a.email,
          a.full_name,
          a.password_hash,
          a.role || 'ADMIN',
          a.created_at,
          a.last_login_at ?? null
        );
      }
      summary.administrators = admins.length;

      // 2. participants (preserve legacy verified rows safely)
      const participants = safeReadAll(sqliteDb, 'participants');
      for (const p of participants) {
        const legacyMobileVerified =
          p.mobile_verified !== undefined && p.mobile_verified !== null
            ? p.mobile_verified
            : p.email_verified === 1 && !p.mobile_number
              ? 1
              : 0;
        const normCollege =
          p.normalized_college_name ||
          (p.college_name ? String(p.college_name).trim().toLowerCase() : null);

        await tx.run(
          `INSERT INTO participants (
            id, full_name, email, normalized_email,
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
            verified_at, mobile_verified_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          p.id,
          p.full_name,
          p.email,
          p.normalized_email,
          p.mobile_number ?? null,
          p.normalized_mobile ?? null,
          p.college_name,
          normCollege,
          p.department ?? null,
          p.academic_year ?? null,
          p.college_roll_number ?? null,
          p.normalized_roll_number ?? null,
          p.participant_code,
          p.password_hash,
          p.email_verified ?? 0,
          legacyMobileVerified,
          p.verification_token_hash ?? null,
          p.verification_code_hash ?? null,
          p.verification_expires_at ?? null,
          p.email_otp_attempts ?? 0,
          p.email_otp_resend_count ?? 0,
          p.email_otp_last_sent_at ?? null,
          p.mobile_otp_hash ?? null,
          p.mobile_otp_expires_at ?? null,
          p.mobile_otp_attempts ?? 0,
          p.mobile_otp_resend_count ?? 0,
          p.mobile_otp_last_sent_at ?? null,
          p.verified_at ?? null,
          p.mobile_verified_at ?? null,
          p.created_at,
          p.updated_at
        );
      }
      summary.participants = participants.length;

      // 3. quiz_questions
      const questions = safeReadAll(sqliteDb, 'quiz_questions');
      for (const q of questions) {
        await tx.run(
          `INSERT INTO quiz_questions (
            id, category, difficulty, mission_title, clue_text,
            question_text, option_a, option_b, option_c, option_d,
            correct_option, explanation, is_active, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          q.id,
          q.category,
          q.difficulty || 'beginner',
          q.mission_title,
          q.clue_text,
          q.question_text,
          q.option_a,
          q.option_b,
          q.option_c,
          q.option_d,
          q.correct_option,
          q.explanation,
          q.is_active ?? 1,
          q.created_at,
          q.updated_at
        );
      }
      summary.quiz_questions = questions.length;

      // 4. quiz_settings
      const settingsRows = safeReadAll(sqliteDb, 'quiz_settings');
      for (const s of settingsRows) {
        await tx.run(
          `INSERT INTO quiz_settings (
            id, event_title, registration_open, quiz_enabled, exam_status,
            exam_started_at, exam_ended_at, exam_started_by_admin_id, exam_ended_by_admin_id,
            late_entry_policy, max_attempts, max_exam_sessions, exam_session_number,
            quiz_start_at, quiz_end_at, max_violations, question_duration_seconds,
            allow_answer_review, require_email_verification, updated_at, updated_by_admin_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET
            event_title = EXCLUDED.event_title,
            registration_open = EXCLUDED.registration_open,
            quiz_enabled = EXCLUDED.quiz_enabled,
            exam_status = EXCLUDED.exam_status,
            exam_started_at = EXCLUDED.exam_started_at,
            exam_ended_at = EXCLUDED.exam_ended_at,
            exam_started_by_admin_id = EXCLUDED.exam_started_by_admin_id,
            exam_ended_by_admin_id = EXCLUDED.exam_ended_by_admin_id,
            late_entry_policy = EXCLUDED.late_entry_policy,
            max_attempts = EXCLUDED.max_attempts,
            max_exam_sessions = EXCLUDED.max_exam_sessions,
            exam_session_number = EXCLUDED.exam_session_number,
            quiz_start_at = EXCLUDED.quiz_start_at,
            quiz_end_at = EXCLUDED.quiz_end_at,
            max_violations = EXCLUDED.max_violations,
            question_duration_seconds = EXCLUDED.question_duration_seconds,
            allow_answer_review = EXCLUDED.allow_answer_review,
            require_email_verification = EXCLUDED.require_email_verification,
            updated_at = EXCLUDED.updated_at,
            updated_by_admin_id = EXCLUDED.updated_by_admin_id`,
          s.id,
          s.event_title,
          s.registration_open,
          s.quiz_enabled,
          s.exam_status || 'WAITING',
          s.exam_started_at ?? null,
          s.exam_ended_at ?? null,
          s.exam_started_by_admin_id ?? null,
          s.exam_ended_by_admin_id ?? null,
          s.late_entry_policy || 'ALLOW',
          s.max_attempts ?? 1,
          s.max_exam_sessions ?? 0,
          s.exam_session_number ?? 1,
          s.quiz_start_at ?? null,
          s.quiz_end_at ?? null,
          s.max_violations ?? 3,
          s.question_duration_seconds ?? 30,
          s.allow_answer_review ?? 0,
          s.require_email_verification ?? 1,
          s.updated_at,
          s.updated_by_admin_id ?? null
        );
      }
      summary.quiz_settings = settingsRows.length;

      // 5. sessions
      const sessions = safeReadAll(sqliteDb, 'sessions');
      for (const sess of sessions) {
        await tx.run(
          `INSERT INTO sessions (id, subject_type, subject_id, user_agent, ip_address, created_at, expires_at, last_seen_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO NOTHING`,
          sess.id,
          sess.subject_type,
          sess.subject_id,
          sess.user_agent ?? null,
          sess.ip_address ?? null,
          sess.created_at,
          sess.expires_at,
          sess.last_seen_at,
          sess.revoked_at ?? null
        );
      }
      summary.sessions = sessions.length;

      // 6. quiz_attempts
      const attempts = safeReadAll(sqliteDb, 'quiz_attempts');
      for (const att of attempts) {
        await tx.run(
          `INSERT INTO quiz_attempts (
            id, participant_id, attempt_number, exam_session_number, status, is_valid_slot,
            question_order_json, current_question_index, active_session_id, active_tab_id,
            last_heartbeat_at, started_at, completed_at, total_time_ms, score,
            correct_count, incorrect_count, unanswered_count, violation_count, is_flagged,
            termination_reason, achievement_level, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          att.id,
          att.participant_id,
          att.attempt_number ?? 1,
          att.exam_session_number ?? 1,
          att.status,
          att.is_valid_slot ?? 1,
          att.question_order_json,
          att.current_question_index ?? 0,
          att.active_session_id ?? null,
          att.active_tab_id ?? null,
          att.last_heartbeat_at ?? null,
          att.started_at,
          att.completed_at ?? null,
          att.total_time_ms ?? null,
          att.score ?? 0,
          att.correct_count ?? 0,
          att.incorrect_count ?? 0,
          att.unanswered_count ?? 0,
          att.violation_count ?? 0,
          att.is_flagged ?? 0,
          att.termination_reason ?? null,
          att.achievement_level ?? null,
          att.created_at,
          att.updated_at
        );
      }
      summary.quiz_attempts = attempts.length;

      // 7. participant_answers
      const answers = safeReadAll(sqliteDb, 'participant_answers');
      for (const ans of answers) {
        await tx.run(
          `INSERT INTO participant_answers (
            id, attempt_id, question_id, question_index, option_order_json,
            selected_original_option, selected_display_index, is_correct, wrong_attempts,
            tried_options_json, points_earned, status, question_started_at,
            question_deadline_at, answered_at, time_spent_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          ans.id,
          ans.attempt_id,
          ans.question_id,
          ans.question_index,
          ans.option_order_json,
          ans.selected_original_option ?? null,
          ans.selected_display_index ?? null,
          ans.is_correct ?? 0,
          ans.wrong_attempts ?? 0,
          ans.tried_options_json || '[]',
          ans.points_earned ?? 0,
          ans.status || 'PENDING',
          ans.question_started_at,
          ans.question_deadline_at,
          ans.answered_at ?? null,
          ans.time_spent_ms ?? null
        );
      }
      summary.participant_answers = answers.length;

      // 8. security_events
      const events = safeReadAll(sqliteDb, 'security_events');
      for (const ev of events) {
        await tx.run(
          `INSERT INTO security_events (
            id, participant_id, attempt_id, exam_session_number, event_type,
            severity, counts_as_violation, details_json, ip_address, user_agent, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          ev.id,
          ev.participant_id ?? null,
          ev.attempt_id ?? null,
          ev.exam_session_number ?? 1,
          ev.event_type,
          ev.severity || 'LOW',
          ev.counts_as_violation ?? 0,
          ev.details_json ?? null,
          ev.ip_address ?? null,
          ev.user_agent ?? null,
          ev.created_at
        );
      }
      summary.security_events = events.length;

      // 9. duplicate_registration_attempts
      const dupAttempts = safeReadAll(sqliteDb, 'duplicate_registration_attempts');
      for (const d of dupAttempts) {
        await tx.run(
          `INSERT INTO duplicate_registration_attempts (
            id, attempted_full_name, attempted_email, attempted_normalized_email,
            attempted_mobile, attempted_normalized_mobile, attempted_college_name,
            attempted_department, attempted_academic_year, attempted_roll_number,
            attempted_participant_code, conflict_type, matched_participant_id,
            ip_address, user_agent, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          d.id,
          d.attempted_full_name ?? null,
          d.attempted_email ?? null,
          d.attempted_normalized_email ?? null,
          d.attempted_mobile ?? null,
          d.attempted_normalized_mobile ?? null,
          d.attempted_college_name ?? null,
          d.attempted_department ?? null,
          d.attempted_academic_year ?? null,
          d.attempted_roll_number ?? null,
          d.attempted_participant_code ?? null,
          d.conflict_type,
          d.matched_participant_id ?? null,
          d.ip_address ?? null,
          d.user_agent ?? null,
          d.created_at
        );
      }
      summary.duplicate_registration_attempts = dupAttempts.length;

      // 10. admin_audit_logs
      const auditLogs = safeReadAll(sqliteDb, 'admin_audit_logs');
      for (const al of auditLogs) {
        await tx.run(
          `INSERT INTO admin_audit_logs (
            id, admin_id, action, target_type, target_id, reason, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          al.id,
          al.admin_id,
          al.action,
          al.target_type,
          al.target_id ?? null,
          al.reason ?? null,
          al.metadata_json ?? null,
          al.created_at
        );
      }
      summary.admin_audit_logs = auditLogs.length;

      // 11. practice_attempts
      const practiceAttempts = safeReadAll(sqliteDb, 'practice_attempts');
      for (const pa of practiceAttempts) {
        await tx.run(
          `INSERT INTO practice_attempts (
            id, admin_id, attempt_number, status, question_order_json,
            current_question_index, started_at, completed_at, total_time_ms,
            score, correct_count, incorrect_count, unanswered_count,
            termination_reason, achievement_level, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          pa.id,
          pa.admin_id,
          pa.attempt_number ?? 1,
          pa.status,
          pa.question_order_json,
          pa.current_question_index ?? 0,
          pa.started_at,
          pa.completed_at ?? null,
          pa.total_time_ms ?? null,
          pa.score ?? 0,
          pa.correct_count ?? 0,
          pa.incorrect_count ?? 0,
          pa.unanswered_count ?? 0,
          pa.termination_reason ?? null,
          pa.achievement_level ?? null,
          pa.created_at,
          pa.updated_at
        );
      }
      summary.practice_attempts = practiceAttempts.length;

      // 12. practice_answers
      const practiceAnswers = safeReadAll(sqliteDb, 'practice_answers');
      for (const ans of practiceAnswers) {
        await tx.run(
          `INSERT INTO practice_answers (
            id, practice_attempt_id, question_id, question_index, option_order_json,
            selected_original_option, selected_display_index, is_correct, wrong_attempts,
            tried_options_json, points_earned, status, question_started_at,
            question_deadline_at, answered_at, time_spent_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
          ans.id,
          ans.practice_attempt_id,
          ans.question_id,
          ans.question_index,
          ans.option_order_json,
          ans.selected_original_option ?? null,
          ans.selected_display_index ?? null,
          ans.is_correct ?? 0,
          ans.wrong_attempts ?? 0,
          ans.tried_options_json || '[]',
          ans.points_earned ?? 0,
          ans.status || 'PENDING',
          ans.question_started_at,
          ans.question_deadline_at,
          ans.answered_at ?? null,
          ans.time_spent_ms ?? null
        );
      }
      summary.practice_answers = practiceAnswers.length;

      // Synchronize all IDENTITY sequences so future INSERTs start above migrated IDs
      for (const tableName of IDENTITY_TABLES) {
        await tx.exec(
          `SELECT setval(pg_get_serial_sequence('${tableName}', 'id'), COALESCE((SELECT MAX(id) FROM ${tableName}), 1), (SELECT MAX(id) FROM ${tableName}) IS NOT NULL)`
        );
      }
    });

    // Verify PostgreSQL row counts after commit
    const pgCounts = {};
    for (const table of Object.keys(summary)) {
      const row = await pgDb.get(`SELECT COUNT(*) AS cnt FROM ${table}`);
      pgCounts[table] = row.cnt;
    }

    return { sourceCounts: summary, targetCounts: pgCounts };
  } finally {
    sqliteDb.close();
    await pgDb.close();
  }
}

const isDirectRun = process.argv[1] && process.argv[1].endsWith('migrateFromSqlite.js');
if (isDirectRun) {
  const sourceArg = process.argv.find((a) => a.startsWith('--sqlite='))?.split('=')[1];
  const sqlitePath = path.resolve(ROOT_DIR, sourceArg || process.env.SQLITE_SOURCE_PATH || config.dbPath);

  if (!config.databaseUrl) {
    console.error('ERROR: DATABASE_URL is not configured. Set DATABASE_URL in .env before migrating to Supabase PostgreSQL.');
    process.exit(1);
  }

  console.log(`Reading SQLite source (read-only): ${sqlitePath}`);
  const result = await migrateSqliteToPostgres({
    sqlitePath,
    connectionString: config.databaseUrl,
    ssl: config.pgSsl,
  });

  console.log('Migration complete! Table counts (SQLite source -> PostgreSQL target):');
  for (const [table, srcCount] of Object.entries(result.sourceCounts)) {
    console.log(`  - ${table}: ${srcCount} -> ${result.targetCounts[table]}`);
  }
}
