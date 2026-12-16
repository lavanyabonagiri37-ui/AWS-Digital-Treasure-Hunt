import fs from 'node:fs';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { ROOT_DIR, config } from './config.js';
import { ensureSeeded } from './db/seed.js';
import { createAdminRouter } from './routes/admin.js';
import { createAuthRouter } from './routes/auth.js';
import { createQuizRouter } from './routes/quiz.js';
import { createExamEventsHub } from './services/examEventsHub.js';
import { AppError } from './services/quizEngine.js';

export function createApp({ db, onOtpDispatched = null }) {
  ensureSeeded(db);

  const examEventsHub = createExamEventsHub();
  const app = express();
  app.examEventsHub = examEventsHub;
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

  // Allow Vite dev origin with credentials during development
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

  app.get('/api/health', (req, res) => {
    return res.json({ status: 'ok', service: 'aws-digital-treasure-hunt', serverNowMs: Date.now() });
  });

  app.use('/api/auth', createAuthRouter(db, { onOtpDispatched }));
  app.use('/api/quiz', createQuizRouter(db, examEventsHub));
  app.use('/api/admin', createAdminRouter(db, examEventsHub));

  // Serve built React frontend if available
  const clientDistDir = path.join(ROOT_DIR, 'client', 'dist');
  if (fs.existsSync(clientDistDir)) {
    app.use(express.static(clientDistDir));
    app.get(/^(?!\/api\/).*/, (req, res) => {
      return res.sendFile(path.join(clientDistDir, 'index.html'));
    });
  }

  // Global error handler
  app.use((err, req, res, _next) => {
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

    if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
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
