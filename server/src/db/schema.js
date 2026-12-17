export const AWS_CATEGORIES = [
  'AWS Cloud Fundamentals',
  'Amazon EC2',
  'Amazon S3',
  'AWS Lambda',
  'AWS IAM',
  'Amazon VPC',
  'Amazon RDS',
  'Amazon CloudFront',
  'AWS Security',
  'Real-world AWS Scenarios',
];

export const TREASURE_LEVELS = [
  { level: 1, name: 'The Cloud Entrance', subtitle: 'Cross the perimeter gate into AWS Cloud' },
  { level: 2, name: 'Compute Cavern', subtitle: 'Provision elastic compute power' },
  { level: 3, name: 'Object Vault', subtitle: 'Unlock durable cloud storage' },
  { level: 4, name: 'Serverless Spark', subtitle: 'Trigger event-driven execution' },
  { level: 5, name: 'Identity Gate', subtitle: 'Decode least-privilege permissions' },
  { level: 6, name: 'Network Bastion', subtitle: 'Navigate isolated cloud subnets' },
  { level: 7, name: 'Relational Archive', subtitle: 'Query managed database clusters' },
  { level: 8, name: 'Edge Beacon', subtitle: 'Accelerate global content delivery' },
  { level: 9, name: 'Shield Chamber', subtitle: 'Defend keys, data, and workloads' },
  { level: 10, name: 'The Treasure Core', subtitle: 'Conquer the final cloud architecture' },
];

export function initializeSchema(db) {
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL,
      normalized_email TEXT NOT NULL UNIQUE,
      mobile_number TEXT,
      normalized_mobile TEXT,
      college_name TEXT NOT NULL,
      normalized_college_name TEXT,
      department TEXT,
      academic_year TEXT,
      college_roll_number TEXT,
      normalized_roll_number TEXT,
      participant_code TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
      mobile_verified INTEGER NOT NULL DEFAULT 0 CHECK (mobile_verified IN (0, 1)),
      verification_token_hash TEXT,
      verification_code_hash TEXT,
      verification_expires_at INTEGER,
      email_otp_attempts INTEGER NOT NULL DEFAULT 0,
      email_otp_resend_count INTEGER NOT NULL DEFAULT 0,
      email_otp_last_sent_at INTEGER,
      mobile_otp_hash TEXT,
      mobile_otp_expires_at INTEGER,
      mobile_otp_attempts INTEGER NOT NULL DEFAULT 0,
      mobile_otp_resend_count INTEGER NOT NULL DEFAULT 0,
      mobile_otp_last_sent_at INTEGER,
      verified_at INTEGER,
      mobile_verified_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS duplicate_registration_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      attempted_full_name TEXT,
      attempted_email TEXT,
      attempted_normalized_email TEXT,
      attempted_mobile TEXT,
      attempted_normalized_mobile TEXT,
      attempted_college_name TEXT,
      attempted_department TEXT,
      attempted_academic_year TEXT,
      attempted_roll_number TEXT,
      attempted_participant_code TEXT,
      conflict_type TEXT NOT NULL,
      matched_participant_id INTEGER REFERENCES participants(id) ON DELETE SET NULL,
      ip_address TEXT,
      user_agent TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_dup_reg_created ON duplicate_registration_attempts(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_dup_reg_conflict ON duplicate_registration_attempts(conflict_type);

    CREATE TABLE IF NOT EXISTS administrators (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'ADMIN',
      created_at INTEGER NOT NULL,
      last_login_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      subject_type TEXT NOT NULL CHECK (subject_type IN ('PARTICIPANT', 'ADMIN')),
      subject_id INTEGER NOT NULL,
      user_agent TEXT,
      ip_address TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      revoked_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_subject ON sessions(subject_type, subject_id);

    CREATE TABLE IF NOT EXISTS quiz_questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL CHECK (category IN (
        'AWS Cloud Fundamentals',
        'Amazon EC2',
        'Amazon S3',
        'AWS Lambda',
        'AWS IAM',
        'Amazon VPC',
        'Amazon RDS',
        'Amazon CloudFront',
        'AWS Security',
        'Real-world AWS Scenarios'
      )),
      difficulty TEXT NOT NULL DEFAULT 'beginner' CHECK (difficulty IN ('beginner', 'intermediate')),
      mission_title TEXT NOT NULL,
      clue_text TEXT NOT NULL,
      question_text TEXT NOT NULL,
      option_a TEXT NOT NULL,
      option_b TEXT NOT NULL,
      option_c TEXT NOT NULL,
      option_d TEXT NOT NULL,
      correct_option TEXT NOT NULL CHECK (correct_option IN ('A', 'B', 'C', 'D')),
      explanation TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS quiz_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      participant_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
      attempt_number INTEGER NOT NULL DEFAULT 1,
      exam_session_number INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'TERMINATED', 'DISQUALIFIED')),
      is_valid_slot INTEGER NOT NULL DEFAULT 1 CHECK (is_valid_slot IN (0, 1)),
      question_order_json TEXT NOT NULL,
      current_question_index INTEGER NOT NULL DEFAULT 0 CHECK (current_question_index >= 0 AND current_question_index <= 10),
      active_session_id TEXT,
      active_tab_id TEXT,
      last_heartbeat_at INTEGER,
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      total_time_ms INTEGER,
      score INTEGER NOT NULL DEFAULT 0 CHECK (score >= 0 AND score <= 100),
      correct_count INTEGER NOT NULL DEFAULT 0 CHECK (correct_count >= 0 AND correct_count <= 10),
      incorrect_count INTEGER NOT NULL DEFAULT 0 CHECK (incorrect_count >= 0 AND incorrect_count <= 10),
      unanswered_count INTEGER NOT NULL DEFAULT 0 CHECK (unanswered_count >= 0 AND unanswered_count <= 10),
      violation_count INTEGER NOT NULL DEFAULT 0 CHECK (violation_count >= 0),
      is_flagged INTEGER NOT NULL DEFAULT 0 CHECK (is_flagged IN (0, 1)),
      termination_reason TEXT,
      achievement_level TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_one_in_progress_attempt_per_participant
      ON quiz_attempts(participant_id)
      WHERE is_valid_slot = 1 AND status = 'IN_PROGRESS';

    CREATE INDEX IF NOT EXISTS idx_attempts_status ON quiz_attempts(status);

    CREATE TABLE IF NOT EXISTS participant_answers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      attempt_id INTEGER NOT NULL REFERENCES quiz_attempts(id) ON DELETE CASCADE,
      question_id INTEGER NOT NULL REFERENCES quiz_questions(id),
      question_index INTEGER NOT NULL CHECK (question_index >= 0 AND question_index < 10),
      option_order_json TEXT NOT NULL,
      selected_original_option TEXT CHECK (selected_original_option IN ('A', 'B', 'C', 'D')),
      selected_display_index INTEGER CHECK (selected_display_index IN (0, 1, 2, 3)),
      is_correct INTEGER NOT NULL DEFAULT 0 CHECK (is_correct IN (0, 1)),
      wrong_attempts INTEGER NOT NULL DEFAULT 0 CHECK (wrong_attempts >= 0),
      tried_options_json TEXT NOT NULL DEFAULT '[]',
      points_earned INTEGER NOT NULL DEFAULT 0 CHECK (points_earned >= 0 AND points_earned <= 10),
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ANSWERED', 'TIMEOUT')),
      question_started_at INTEGER NOT NULL,
      question_deadline_at INTEGER NOT NULL,
      answered_at INTEGER,
      time_spent_ms INTEGER,
      UNIQUE(attempt_id, question_index),
      UNIQUE(attempt_id, question_id)
    );

    CREATE INDEX IF NOT EXISTS idx_answers_attempt ON participant_answers(attempt_id);

    CREATE TABLE IF NOT EXISTS security_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      participant_id INTEGER REFERENCES participants(id) ON DELETE CASCADE,
      attempt_id INTEGER REFERENCES quiz_attempts(id) ON DELETE CASCADE,
      exam_session_number INTEGER NOT NULL DEFAULT 1,
      event_type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'LOW' CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
      counts_as_violation INTEGER NOT NULL DEFAULT 0 CHECK (counts_as_violation IN (0, 1)),
      details_json TEXT,
      ip_address TEXT,
      user_agent TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_security_events_attempt ON security_events(attempt_id);
    CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events(created_at DESC);

    CREATE TABLE IF NOT EXISTS quiz_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      event_title TEXT NOT NULL DEFAULT 'AWS DIGITAL TREASURE HUNT',
      registration_open INTEGER NOT NULL DEFAULT 1 CHECK (registration_open IN (0, 1)),
      quiz_enabled INTEGER NOT NULL DEFAULT 1 CHECK (quiz_enabled IN (0, 1)),
      exam_status TEXT NOT NULL DEFAULT 'WAITING' CHECK (exam_status IN ('WAITING', 'RUNNING', 'ENDED')),
      exam_started_at INTEGER,
      exam_ended_at INTEGER,
      exam_started_by_admin_id INTEGER REFERENCES administrators(id),
      exam_ended_by_admin_id INTEGER REFERENCES administrators(id),
      late_entry_policy TEXT NOT NULL DEFAULT 'ALLOW' CHECK (late_entry_policy IN ('ALLOW', 'BLOCK')),
      max_attempts INTEGER NOT NULL DEFAULT 1 CHECK (max_attempts >= 0 AND max_attempts <= 50),
      max_exam_sessions INTEGER NOT NULL DEFAULT 0 CHECK (max_exam_sessions >= 0 AND max_exam_sessions <= 50),
      exam_session_number INTEGER NOT NULL DEFAULT 1 CHECK (exam_session_number >= 1),
      quiz_start_at INTEGER,
      quiz_end_at INTEGER,
      max_violations INTEGER NOT NULL DEFAULT 3 CHECK (max_violations >= 1 AND max_violations <= 20),
      question_duration_seconds INTEGER NOT NULL DEFAULT 30 CHECK (question_duration_seconds >= 10 AND question_duration_seconds <= 120),
      allow_answer_review INTEGER NOT NULL DEFAULT 0 CHECK (allow_answer_review IN (0, 1)),
      require_email_verification INTEGER NOT NULL DEFAULT 1 CHECK (require_email_verification IN (0, 1)),
      updated_at INTEGER NOT NULL,
      updated_by_admin_id INTEGER REFERENCES administrators(id)
    );

    CREATE TABLE IF NOT EXISTS admin_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id INTEGER NOT NULL REFERENCES administrators(id),
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT,
      reason TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS practice_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id INTEGER NOT NULL REFERENCES administrators(id) ON DELETE CASCADE,
      attempt_number INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'TERMINATED', 'ABANDONED')),
      question_order_json TEXT NOT NULL,
      current_question_index INTEGER NOT NULL DEFAULT 0 CHECK (current_question_index >= 0 AND current_question_index <= 10),
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      total_time_ms INTEGER,
      score INTEGER NOT NULL DEFAULT 0 CHECK (score >= 0 AND score <= 100),
      correct_count INTEGER NOT NULL DEFAULT 0 CHECK (correct_count >= 0 AND correct_count <= 10),
      incorrect_count INTEGER NOT NULL DEFAULT 0 CHECK (incorrect_count >= 0 AND incorrect_count <= 10),
      unanswered_count INTEGER NOT NULL DEFAULT 0 CHECK (unanswered_count >= 0 AND unanswered_count <= 10),
      termination_reason TEXT,
      achievement_level TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_practice_attempts_admin ON practice_attempts(admin_id, status);

    CREATE TABLE IF NOT EXISTS practice_answers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      practice_attempt_id INTEGER NOT NULL REFERENCES practice_attempts(id) ON DELETE CASCADE,
      question_id INTEGER NOT NULL REFERENCES quiz_questions(id) ON DELETE CASCADE,
      question_index INTEGER NOT NULL CHECK (question_index >= 0 AND question_index < 10),
      option_order_json TEXT NOT NULL,
      selected_original_option TEXT CHECK (selected_original_option IN ('A', 'B', 'C', 'D')),
      selected_display_index INTEGER CHECK (selected_display_index IN (0, 1, 2, 3)),
      is_correct INTEGER NOT NULL DEFAULT 0 CHECK (is_correct IN (0, 1)),
      wrong_attempts INTEGER NOT NULL DEFAULT 0 CHECK (wrong_attempts >= 0),
      tried_options_json TEXT NOT NULL DEFAULT '[]',
      points_earned INTEGER NOT NULL DEFAULT 0 CHECK (points_earned >= 0 AND points_earned <= 10),
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ANSWERED', 'TIMEOUT')),
      question_started_at INTEGER NOT NULL,
      question_deadline_at INTEGER NOT NULL,
      answered_at INTEGER,
      time_spent_ms INTEGER,
      UNIQUE(practice_attempt_id, question_index),
      UNIQUE(practice_attempt_id, question_id)
    );

    CREATE INDEX IF NOT EXISTS idx_practice_answers_attempt ON practice_answers(practice_attempt_id);
  `);

  // Safe additive migrations for existing persistent SQLite databases
  const answerCols = db
    .prepare('PRAGMA table_info(participant_answers)')
    .all()
    .map((c) => c.name);
  if (!answerCols.includes('wrong_attempts')) {
    db.exec('ALTER TABLE participant_answers ADD COLUMN wrong_attempts INTEGER NOT NULL DEFAULT 0');
  }
  if (!answerCols.includes('tried_options_json')) {
    db.exec("ALTER TABLE participant_answers ADD COLUMN tried_options_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!answerCols.includes('points_earned')) {
    db.exec('ALTER TABLE participant_answers ADD COLUMN points_earned INTEGER NOT NULL DEFAULT 0');
  }

  const settingsCols = db
    .prepare('PRAGMA table_info(quiz_settings)')
    .all()
    .map((c) => c.name);
  if (!settingsCols.includes('exam_status')) {
    db.exec("ALTER TABLE quiz_settings ADD COLUMN exam_status TEXT NOT NULL DEFAULT 'WAITING'");
  }
  if (!settingsCols.includes('exam_started_at')) {
    db.exec('ALTER TABLE quiz_settings ADD COLUMN exam_started_at INTEGER');
  }
  if (!settingsCols.includes('exam_ended_at')) {
    db.exec('ALTER TABLE quiz_settings ADD COLUMN exam_ended_at INTEGER');
  }
  if (!settingsCols.includes('exam_started_by_admin_id')) {
    db.exec('ALTER TABLE quiz_settings ADD COLUMN exam_started_by_admin_id INTEGER REFERENCES administrators(id)');
  }
  if (!settingsCols.includes('exam_ended_by_admin_id')) {
    db.exec('ALTER TABLE quiz_settings ADD COLUMN exam_ended_by_admin_id INTEGER REFERENCES administrators(id)');
  }
  if (!settingsCols.includes('late_entry_policy')) {
    db.exec("ALTER TABLE quiz_settings ADD COLUMN late_entry_policy TEXT NOT NULL DEFAULT 'ALLOW'");
  }
  if (!settingsCols.includes('max_attempts')) {
    db.exec('ALTER TABLE quiz_settings ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 1');
  }
  if (!settingsCols.includes('max_exam_sessions')) {
    db.exec('ALTER TABLE quiz_settings ADD COLUMN max_exam_sessions INTEGER NOT NULL DEFAULT 0');
  }
  if (!settingsCols.includes('exam_session_number')) {
    db.exec('ALTER TABLE quiz_settings ADD COLUMN exam_session_number INTEGER NOT NULL DEFAULT 1');
  }

  const attemptCols = db
    .prepare('PRAGMA table_info(quiz_attempts)')
    .all()
    .map((c) => c.name);
  if (!attemptCols.includes('exam_session_number')) {
    db.exec('ALTER TABLE quiz_attempts ADD COLUMN exam_session_number INTEGER NOT NULL DEFAULT 1');
  }

  const secCols = db
    .prepare('PRAGMA table_info(security_events)')
    .all()
    .map((c) => c.name);
  if (!secCols.includes('exam_session_number')) {
    db.exec('ALTER TABLE security_events ADD COLUMN exam_session_number INTEGER NOT NULL DEFAULT 1');
  }

  const practiceMaster = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'practice_attempts'")
    .get();
  if (practiceMaster && !practiceMaster.sql.includes("'TERMINATED'")) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE practice_attempts_v2 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admin_id INTEGER NOT NULL REFERENCES administrators(id) ON DELETE CASCADE,
        attempt_number INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'TERMINATED', 'ABANDONED')),
        question_order_json TEXT NOT NULL,
        current_question_index INTEGER NOT NULL DEFAULT 0 CHECK (current_question_index >= 0 AND current_question_index <= 10),
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        total_time_ms INTEGER,
        score INTEGER NOT NULL DEFAULT 0 CHECK (score >= 0 AND score <= 100),
        correct_count INTEGER NOT NULL DEFAULT 0 CHECK (correct_count >= 0 AND correct_count <= 10),
        incorrect_count INTEGER NOT NULL DEFAULT 0 CHECK (incorrect_count >= 0 AND incorrect_count <= 10),
        unanswered_count INTEGER NOT NULL DEFAULT 0 CHECK (unanswered_count >= 0 AND unanswered_count <= 10),
        termination_reason TEXT,
        achievement_level TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO practice_attempts_v2 (
        id, admin_id, attempt_number, status, question_order_json, current_question_index,
        started_at, completed_at, total_time_ms, score, correct_count, incorrect_count,
        unanswered_count, achievement_level, created_at, updated_at
      )
      SELECT
        id, admin_id, attempt_number, status, question_order_json, current_question_index,
        started_at, completed_at, total_time_ms, score, correct_count, incorrect_count,
        unanswered_count, achievement_level, created_at, updated_at
      FROM practice_attempts;
      DROP TABLE practice_attempts;
      ALTER TABLE practice_attempts_v2 RENAME TO practice_attempts;
      CREATE INDEX IF NOT EXISTS idx_practice_attempts_admin ON practice_attempts(admin_id, status);
      PRAGMA foreign_keys = ON;
    `);
  }

  // Migrate legacy single-attempt unique index to allow configurable max_attempts while keeping at most one IN_PROGRESS attempt
  db.exec(`
    DROP INDEX IF EXISTS idx_one_valid_attempt_per_participant;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_one_in_progress_attempt_per_participant
      ON quiz_attempts(participant_id)
      WHERE is_valid_slot = 1 AND status = 'IN_PROGRESS';
  `);

  // Safe additive migrations for participants one-person-one-registration columns & constraints
  const participantCols = db
    .prepare('PRAGMA table_info(participants)')
    .all()
    .map((c) => c.name);
  const hadMobileVerifiedCol = participantCols.includes('mobile_verified');

  if (!participantCols.includes('mobile_number')) {
    db.exec('ALTER TABLE participants ADD COLUMN mobile_number TEXT');
  }
  if (!participantCols.includes('normalized_mobile')) {
    db.exec('ALTER TABLE participants ADD COLUMN normalized_mobile TEXT');
  }
  if (!participantCols.includes('normalized_college_name')) {
    db.exec('ALTER TABLE participants ADD COLUMN normalized_college_name TEXT');
  }
  if (!participantCols.includes('department')) {
    db.exec('ALTER TABLE participants ADD COLUMN department TEXT');
  }
  if (!participantCols.includes('academic_year')) {
    db.exec('ALTER TABLE participants ADD COLUMN academic_year TEXT');
  }
  if (!participantCols.includes('college_roll_number')) {
    db.exec('ALTER TABLE participants ADD COLUMN college_roll_number TEXT');
  }
  if (!participantCols.includes('normalized_roll_number')) {
    db.exec('ALTER TABLE participants ADD COLUMN normalized_roll_number TEXT');
  }
  if (!hadMobileVerifiedCol) {
    db.exec('ALTER TABLE participants ADD COLUMN mobile_verified INTEGER NOT NULL DEFAULT 0');
    // Preserve pre-existing legacy verified participant accounts & their exam history
    db.exec('UPDATE participants SET mobile_verified = 1 WHERE email_verified = 1 AND mobile_number IS NULL');
  }
  if (!participantCols.includes('email_otp_attempts')) {
    db.exec('ALTER TABLE participants ADD COLUMN email_otp_attempts INTEGER NOT NULL DEFAULT 0');
  }
  if (!participantCols.includes('email_otp_resend_count')) {
    db.exec('ALTER TABLE participants ADD COLUMN email_otp_resend_count INTEGER NOT NULL DEFAULT 0');
  }
  if (!participantCols.includes('email_otp_last_sent_at')) {
    db.exec('ALTER TABLE participants ADD COLUMN email_otp_last_sent_at INTEGER');
  }
  if (!participantCols.includes('mobile_otp_hash')) {
    db.exec('ALTER TABLE participants ADD COLUMN mobile_otp_hash TEXT');
  }
  if (!participantCols.includes('mobile_otp_expires_at')) {
    db.exec('ALTER TABLE participants ADD COLUMN mobile_otp_expires_at INTEGER');
  }
  if (!participantCols.includes('mobile_otp_attempts')) {
    db.exec('ALTER TABLE participants ADD COLUMN mobile_otp_attempts INTEGER NOT NULL DEFAULT 0');
  }
  if (!participantCols.includes('mobile_otp_resend_count')) {
    db.exec('ALTER TABLE participants ADD COLUMN mobile_otp_resend_count INTEGER NOT NULL DEFAULT 0');
  }
  if (!participantCols.includes('mobile_otp_last_sent_at')) {
    db.exec('ALTER TABLE participants ADD COLUMN mobile_otp_last_sent_at INTEGER');
  }
  if (!participantCols.includes('mobile_verified_at')) {
    db.exec('ALTER TABLE participants ADD COLUMN mobile_verified_at INTEGER');
  }

  // Backfill normalized_college_name safely for existing legacy rows
  db.exec(`
    UPDATE participants
    SET normalized_college_name = LOWER(TRIM(college_name))
    WHERE normalized_college_name IS NULL AND college_name IS NOT NULL
  `);

  // Enforce DB-level UNIQUE constraints on verified email, unique mobile, and unique college+roll combination
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_verified_email
      ON participants(normalized_email)
      WHERE email_verified = 1;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_participants_mobile
      ON participants(normalized_mobile)
      WHERE normalized_mobile IS NOT NULL;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_verified_mobile
      ON participants(normalized_mobile)
      WHERE normalized_mobile IS NOT NULL AND mobile_verified = 1;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_participants_college_roll
      ON participants(normalized_college_name, normalized_roll_number)
      WHERE normalized_college_name IS NOT NULL AND normalized_roll_number IS NOT NULL;
  `);
}
