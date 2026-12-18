import fs from 'node:fs';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { ROOT_DIR, config } from './config.js';
import { isUniqueConstraintError, wrapSqliteDatabase } from './db/database.js';
import { ensureSeeded } from './db/seed.js';
import { createAdminRouter } from './routes/admin.js';
import { createAuthRouter } from './routes/auth.js';
import { createQuizRouter } from './routes/quiz.js';
import { createExamEventsHub } from './services/examEventsHub.js';
import { AppError } from './services/quizEngine.js';

export function createApp({
  db: rawOrAdaptedDb,
  onOtpDispatched = null,
  smsFetchImpl = undefined,
  emailTransporter = null,
  emailFetchImpl = undefined,
}) {
  const db =
    typeof rawOrAdaptedDb?.get === 'function' ? rawOrAdaptedDb : wrapSqliteDatabase(rawOrAdaptedDb);
  const examEventsHub = createExamEventsHub();
  const app = express();
  app.examEventsHub = examEventsHub;

  app.ready = (async () => {
    await db.ensureInitialized();
    await ensureSeeded(db);
  })();

  if (config.trustProxy) {
    app.set('trust proxy', 1);
  }

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    })
  );

  // Allow Vite dev origin or configured production origin with credentials
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const allowedOrigins = new Set([config.appOrigin, 'http://localhost:5173', 'http://127.0.0.1:5173']);
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Tab-Id');
    }
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    return next();
  });

  app.use(cookieParser());
  app.use(express.json({ limit: '64kb' }));

  app.use(async (_req, _res, next) => {
    try {
      await app.ready;
      return next();
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/health', async (_req, res) => {
    try {
      await db.get('SELECT 1 AS ok');
      return res.json({
        status: 'ok',
        service: 'aws-digital-treasure-hunt',
        database: db.dialect,
        serverNowMs: Date.now(),
      });
    } catch {
      return res.status(503).json({
        status: 'error',
        service: 'aws-digital-treasure-hunt',
        database: db.dialect,
        serverNowMs: Date.now(),
      });
    }
  });

  app.use('/api/auth', createAuthRouter(db, { onOtpDispatched, smsFetchImpl, emailTransporter, emailFetchImpl }));
  app.use('/api/quiz', createQuizRouter(db, examEventsHub));
  app.use('/api/admin', createAdminRouter(db, examEventsHub));

  // Serve built React frontend if available
  const clientDistDir = path.join(ROOT_DIR, 'client', 'dist');
  if (fs.existsSync(clientDistDir)) {
    app.use(express.static(clientDistDir));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      return res.sendFile(path.join(clientDistDir, 'index.html'));
    });
  }

  // Global error handler
  app.use((err, _req, res, _next) => {
    if (err instanceof AppError) {
      return res.status(err.status).json({
        error: err.code,
        message: err.message,
        ...err.extra,
      });
    }

    if (err instanceof ZodError) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: err.errors[0]?.message || 'Invalid request payload.',
        issues: err.errors.map((e) => ({ path: e.path.join('.'), message: e.message })),
      });
    }

    if (isUniqueConstraintError(err)) {
      return res.status(409).json({
        error: 'CONSTRAINT_CONFLICT',
        message: 'Duplicate record violates uniqueness constraint.',
      });
    }

    console.error('[SERVER_ERROR]', err);
    return res.status(500).json({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected server error occurred.',
    });
  });

  return app;
}
