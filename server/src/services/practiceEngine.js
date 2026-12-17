import { config } from '../config.js';
import { withTransaction } from '../db/database.js';
import { TREASURE_LEVELS } from '../db/schema.js';
import { secureShuffle } from '../utils/crypto.js';
import {
  AppError,
  computeAchievementLevel,
  getQuizSettings,
  selectTenQuestions,
} from './quizEngine.js';

async function createPracticeAnswerSlot(db, { practiceAttemptId, questionId, questionIndex, startedAt, durationSeconds }) {
  const optionOrder = secureShuffle(['A', 'B', 'C', 'D']);
  const deadlineAt = startedAt + durationSeconds * 1000;
  await db.run(
    `INSERT INTO practice_answers (
      practice_attempt_id, question_id, question_index, option_order_json,
      status, question_started_at, question_deadline_at
    ) VALUES (?, ?, ?, ?, 'PENDING', ?, ?)`,
    practiceAttemptId,
    questionId,
    questionIndex,
    JSON.stringify(optionOrder),
    startedAt,
    deadlineAt
  );
  return { optionOrder, startedAt, deadlineAt };
}

async function finalizePracticeAttempt(db, practiceAttemptId, { status = 'COMPLETED', terminationReason = null, completedAt = Date.now() } = {}) {
  const attempt = await db.get('SELECT * FROM practice_attempts WHERE id = ?', practiceAttemptId);
  if (!attempt) return null;
  if (attempt.status !== 'IN_PROGRESS') return attempt;

  const questionOrder = JSON.parse(attempt.question_order_json);
  const totalQuestions = Math.max(1, questionOrder.length);
  const answers = await db.all('SELECT * FROM practice_answers WHERE practice_attempt_id = ?', practiceAttemptId);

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
    `UPDATE practice_attempts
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
    practiceAttemptId
  );

  return db.get('SELECT * FROM practice_attempts WHERE id = ?', practiceAttemptId);
}

/**
 * Enforce strict 30-second server-authoritative deadline in Practice Mode without touching official exam records.
 * On timeout, marks the question TIMEOUT and immediately terminates the practice attempt with QUESTION_TIMEOUT.
 */
async function syncPracticeProgress(db, practiceAttemptId, now = Date.now()) {
  const settings = await getQuizSettings(db);
  const durationSeconds = settings?.question_duration_seconds || config.defaultQuestionDurationSeconds;

  let attempt = await db.get('SELECT * FROM practice_attempts WHERE id = ?', practiceAttemptId);
  if (!attempt || attempt.status !== 'IN_PROGRESS') {
    return attempt;
  }

  const questionOrder = JSON.parse(attempt.question_order_json);

  while (attempt.status === 'IN_PROGRESS' && attempt.current_question_index < questionOrder.length) {
    const idx = attempt.current_question_index;
    const answerRow = await db.get(
      'SELECT * FROM practice_answers WHERE practice_attempt_id = ? AND question_index = ?',
      practiceAttemptId,
      idx
    );

    if (!answerRow) {
      await createPracticeAnswerSlot(db, {
        practiceAttemptId,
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
        'UPDATE practice_attempts SET current_question_index = ?, updated_at = ? WHERE id = ?',
        nextIdx,
        now,
        practiceAttemptId
      );

      if (nextIdx >= questionOrder.length) {
        return finalizePracticeAttempt(db, practiceAttemptId, {
          status: 'COMPLETED',
          completedAt: now,
        });
      }

      const nextExisting = await db.get(
        'SELECT id FROM practice_answers WHERE practice_attempt_id = ? AND question_index = ?',
        practiceAttemptId,
        nextIdx
      );

      if (!nextExisting) {
        await createPracticeAnswerSlot(db, {
          practiceAttemptId,
          questionId: questionOrder[nextIdx],
          questionIndex: nextIdx,
          startedAt: now,
          durationSeconds,
        });
      }

      attempt = await db.get('SELECT * FROM practice_attempts WHERE id = ?', practiceAttemptId);
      continue;
    }

    if (now <= answerRow.question_deadline_at) {
      break;
    }

    const expiredAt = answerRow.question_deadline_at;
    await db.run(
      `UPDATE practice_answers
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

    return finalizePracticeAttempt(db, practiceAttemptId, {
      status: 'TERMINATED',
      terminationReason: 'QUESTION_TIMEOUT',
      completedAt: Math.min(now, expiredAt),
    });
  }

  return db.get('SELECT * FROM practice_attempts WHERE id = ?', practiceAttemptId);
}

async function buildPracticeStatePayload(db, attempt, now = Date.now()) {
  const settings = await getQuizSettings(db);
  if (!attempt) {
    return { hasActivePractice: false };
  }

  if (attempt.status !== 'IN_PROGRESS') {
    return {
      hasActivePractice: false,
      finished: true,
      practiceAttemptId: attempt.id,
      status: attempt.status,
      terminationReason: attempt.termination_reason || null,
    };
  }

  const idx = attempt.current_question_index;
  const answerRow = await db.get(
    'SELECT * FROM practice_answers WHERE practice_attempt_id = ? AND question_index = ?',
    attempt.id,
    idx
  );

  const question = await db.get('SELECT * FROM quiz_questions WHERE id = ?', answerRow.question_id);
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

  const stepRows = await db.all(
    'SELECT question_index, status FROM practice_answers WHERE practice_attempt_id = ? ORDER BY question_index ASC',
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
    hasActivePractice: true,
    finished: false,
    practiceAttemptId: attempt.id,
    attemptNumber: attempt.attempt_number,
    status: attempt.status,
    serverNowMs: now,
    startedAtMs: attempt.started_at,
    questionIndex: idx,
    questionNumber: idx + 1,
    totalQuestions,
    questionStartedAtMs: answerRow.question_started_at,
    questionDeadlineAtMs: answerRow.question_deadline_at,
    questionDurationSeconds: settings?.question_duration_seconds || config.defaultQuestionDurationSeconds,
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
}

/**
 * Start a new unlimited admin practice attempt (or resume if restart=false).
 * Works regardless of official exam_status (WAITING, RUNNING, or ENDED).
 */
export async function startPracticeAttempt(db, adminId, { restart = false } = {}) {
  return withTransaction(db, async (tx) => {
    const now = Date.now();
    const settings = await getQuizSettings(tx);
    const durationSeconds = settings?.question_duration_seconds || config.defaultQuestionDurationSeconds;

    const existing = await tx.get(
      "SELECT * FROM practice_attempts WHERE admin_id = ? AND status = 'IN_PROGRESS' ORDER BY id DESC LIMIT 1",
      adminId
    );

    if (existing) {
      if (restart) {
        await finalizePracticeAttempt(tx, existing.id, { status: 'ABANDONED', completedAt: now });
      } else {
        const synced = await syncPracticeProgress(tx, existing.id, now);
        if (synced.status === 'IN_PROGRESS') {
          return {
            started: true,
            resumed: true,
            state: await buildPracticeStatePayload(tx, synced, now),
          };
        }
      }
    }

    const priorCount = (await tx.get(
      'SELECT COUNT(*) AS cnt FROM practice_attempts WHERE admin_id = ?',
      adminId
    )).cnt;

    const selectedQuestions = await selectTenQuestions(tx);
    const questionIds = selectedQuestions.map((q) => q.id);

    const insertRes = await tx.run(
      `INSERT INTO practice_attempts (
        admin_id, attempt_number, status, question_order_json,
        current_question_index, started_at, created_at, updated_at
      ) VALUES (?, ?, 'IN_PROGRESS', ?, 0, ?, ?, ?) RETURNING id`,
      adminId,
      priorCount + 1,
      JSON.stringify(questionIds),
      now,
      now,
      now
    );

    const practiceAttemptId = Number(insertRes.lastInsertRowid);
    await createPracticeAnswerSlot(tx, {
      practiceAttemptId,
      questionId: questionIds[0],
      questionIndex: 0,
      startedAt: now,
      durationSeconds,
    });

    const created = await tx.get('SELECT * FROM practice_attempts WHERE id = ?', practiceAttemptId);
    return {
      started: true,
      resumed: false,
      state: await buildPracticeStatePayload(tx, created, now),
    };
  });
}

export async function getCurrentPracticeState(db, adminId) {
  return withTransaction(db, async (tx) => {
    const now = Date.now();
    const existing = await tx.get(
      "SELECT * FROM practice_attempts WHERE admin_id = ? AND status = 'IN_PROGRESS' ORDER BY id DESC LIMIT 1",
      adminId
    );

    if (!existing) {
      return { hasActivePractice: false };
    }

    const synced = await syncPracticeProgress(tx, existing.id, now);
    return buildPracticeStatePayload(tx, synced, now);
  });
}

export async function submitPracticeAnswer(db, adminId, { practiceAttemptId, questionIndex, selectedDisplayIndex }) {
  const result = await withTransaction(db, async (tx) => {
    const now = Date.now();
    const settings = await getQuizSettings(tx);

    const attempt = practiceAttemptId
      ? await tx.get('SELECT * FROM practice_attempts WHERE id = ? AND admin_id = ?', practiceAttemptId, adminId)
      : await tx.get("SELECT * FROM practice_attempts WHERE admin_id = ? AND status = 'IN_PROGRESS' ORDER BY id DESC LIMIT 1", adminId);

    if (!attempt) {
      throw new AppError(404, 'NO_ACTIVE_PRACTICE', 'No active practice attempt found.');
    }
    if (attempt.status !== 'IN_PROGRESS') {
      throw new AppError(409, 'PRACTICE_CLOSED', `Practice attempt is already ${attempt.status}.`);
    }

    const targetRow = await tx.get(
      'SELECT * FROM practice_answers WHERE practice_attempt_id = ? AND question_index = ?',
      attempt.id,
      questionIndex
    );

    if (!targetRow || questionIndex !== attempt.current_question_index) {
      throw new AppError(409, 'INVALID_QUESTION_INDEX', 'Submit an answer for the active practice question.');
    }
    if (targetRow.status !== 'PENDING') {
      throw new AppError(409, 'ANSWER_ALREADY_LOCKED', 'This practice question is already locked.');
    }

    if (now > targetRow.question_deadline_at) {
      const synced = await syncPracticeProgress(tx, attempt.id, now);
      return {
        __committedError: new AppError(
          409,
          'QUESTION_EXPIRED',
          'EXAM TERMINATED – Time expired. You failed to answer the question within 30 seconds. Your exam has been permanently closed.',
          {
            finished: true,
            status: synced.status,
            terminationReason: synced.termination_reason,
            practiceAttemptId: attempt.id,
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

    const question = await tx.get('SELECT * FROM quiz_questions WHERE id = ?', targetRow.question_id);
    const isCorrect = selectedOriginalOption === question.correct_option ? 1 : 0;
    const timeSpentMs = Math.max(0, now - targetRow.question_started_at);

    if (!isCorrect) {
      const tried = JSON.parse(targetRow.tried_options_json || '[]');
      if (!tried.includes(selectedDisplayIndex)) {
        tried.push(selectedDisplayIndex);
      }

      const updateRes = await tx.run(
        `UPDATE practice_answers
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
        throw new AppError(409, 'ANSWER_ALREADY_LOCKED', 'This practice question is already locked.');
      }

      const terminatedAttempt = await finalizePracticeAttempt(tx, attempt.id, {
        status: 'TERMINATED',
        terminationReason: 'INCORRECT_ANSWER',
        completedAt: now,
      });

      return {
        accepted: true,
        isCorrect: false,
        terminated: true,
        unlockedNext: false,
        finished: true,
        practiceAttemptId: terminatedAttempt.id,
        status: terminatedAttempt.status,
        terminationReason: 'INCORRECT_ANSWER',
        message: 'EXAM TERMINATED – Your selected answer is incorrect. Your exam has been permanently closed.',
      };
    }

    const pointsEarned = 10;
    const updateCorrectRes = await tx.run(
      `UPDATE practice_answers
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
      throw new AppError(409, 'ANSWER_ALREADY_LOCKED', 'This practice question is already locked.');
    }

    const optionMap = {
      A: question.option_a,
      B: question.option_b,
      C: question.option_c,
      D: question.option_d,
    };

    const questionOrder = JSON.parse(attempt.question_order_json);
    const nextIdx = attempt.current_question_index + 1;
    await tx.run(
      'UPDATE practice_attempts SET current_question_index = ?, updated_at = ? WHERE id = ?',
      nextIdx,
      now,
      attempt.id
    );

    if (nextIdx >= questionOrder.length) {
      const finalized = await finalizePracticeAttempt(tx, attempt.id, { status: 'COMPLETED', completedAt: now });
      return {
        accepted: true,
        isCorrect: true,
        unlockedNext: false,
        finished: true,
        practiceAttemptId: finalized.id,
        status: finalized.status,
        pointsEarned,
        correctOptionText: optionMap[question.correct_option],
        explanation: question.explanation,
      };
    }

    const durationSeconds = settings?.question_duration_seconds || config.defaultQuestionDurationSeconds;
    await createPracticeAnswerSlot(tx, {
      practiceAttemptId: attempt.id,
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
      practiceAttemptId: attempt.id,
      nextQuestionIndex: nextIdx,
      pointsEarned,
      correctOptionText: optionMap[question.correct_option],
      explanation: question.explanation,
    };
  });
  if (result && result.__committedError instanceof AppError) {
    throw result.__committedError;
  }
  return result;
}

export async function getPracticeResults(db, adminId, practiceAttemptId = null) {
  const attempt = practiceAttemptId
    ? await db.get('SELECT * FROM practice_attempts WHERE id = ? AND admin_id = ?', practiceAttemptId, adminId)
    : await db.get("SELECT * FROM practice_attempts WHERE admin_id = ? AND status IN ('COMPLETED', 'TERMINATED') ORDER BY id DESC LIMIT 1", adminId);

  if (!attempt) {
    throw new AppError(404, 'NO_PRACTICE_RESULTS', 'No completed practice attempt found.');
  }

  if (attempt.status === 'IN_PROGRESS') {
    const synced = await withTransaction(db, (tx) => syncPracticeProgress(tx, attempt.id, Date.now()));
    if (synced.status === 'IN_PROGRESS') {
      throw new AppError(409, 'PRACTICE_IN_PROGRESS', 'Practice attempt is still in progress.');
    }
    return buildPracticeResultsPayload(db, synced);
  }

  return buildPracticeResultsPayload(db, attempt);
}

async function buildPracticeResultsPayload(db, attempt) {
  const rows = await db.all(
    `SELECT
      pa.question_index,
      pa.selected_original_option,
      pa.is_correct,
      pa.wrong_attempts,
      pa.points_earned,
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
    FROM practice_answers pa
    JOIN quiz_questions qq ON qq.id = pa.question_id
    WHERE pa.practice_attempt_id = ?
    ORDER BY pa.question_index ASC`,
    attempt.id
  );

  const answerReview = rows.map((r) => {
    const optionMap = { A: r.option_a, B: r.option_b, C: r.option_c, D: r.option_d };
    return {
      questionNumber: r.question_index + 1,
      category: r.category,
      missionTitle: r.mission_title,
      questionText: r.question_text,
      selectedOptionText: r.selected_original_option ? optionMap[r.selected_original_option] : null,
      correctOptionText: optionMap[r.correct_option],
      isCorrect: Boolean(r.is_correct),
      wrongAttempts: r.wrong_attempts || 0,
      pointsEarned: r.points_earned || 0,
      status: r.status,
      timeSpentMs: r.time_spent_ms,
      explanation: r.explanation,
    };
  });

  return {
    attempt: {
      id: attempt.id,
      attemptNumber: attempt.attempt_number,
      status: attempt.status,
      score: attempt.score,
      maxScore: 100,
      correctCount: attempt.correct_count,
      incorrectCount: attempt.incorrect_count,
      unansweredCount: attempt.unanswered_count,
      totalTimeMs: attempt.total_time_ms,
      terminationReason: attempt.termination_reason,
      achievementLevel: attempt.achievement_level || computeAchievementLevel(attempt.score),
      startedAt: attempt.started_at,
      completedAt: attempt.completed_at,
    },
    answerReview,
  };
}

export async function getPracticeHistory(db, adminId) {
  return db.all(
    `SELECT
      id,
      attempt_number,
      status,
      score,
      correct_count,
      incorrect_count,
      unanswered_count,
      total_time_ms,
      achievement_level,
      started_at,
      completed_at
    FROM practice_attempts
    WHERE admin_id = ?
    ORDER BY id DESC
    LIMIT 20`,
    adminId
  );
}
