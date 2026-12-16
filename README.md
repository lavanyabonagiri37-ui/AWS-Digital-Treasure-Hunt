# AWS Digital Treasure Hunt — Secure Online Quiz Platform

**Decode. Discover. Conquer.**

An individual, gamified Cloud Detective quiz platform built for AWS Student Club events, featuring server-authoritative timers, persistent sessions, multi-layer browser anti-cheating telemetry, automated scoring, and a role-protected administrator command center.

## Key Capabilities

- **Individual Participation Only**: Unique normalized email + unique Participant ID registration, email verification (SMTP or local dev outbox preview), and `scrypt`-hashed credentials.
- **10-Level Treasure Hunt**: 10 randomized questions across 10 AWS categories (Cloud Fundamentals, EC2, S3, Lambda, IAM, VPC, RDS, CloudFront, Security, Real-world Scenarios) with randomized A/B/C/D options per participant.
- **Authoritative 30s Timer (5m Total)**: Server-recorded `question_started_at` and `question_deadline_at` timestamps; refreshing or disconnecting never resets or extends deadlines. Expired questions automatically mark as `TIMEOUT` and advance.
- **Zero Answer Leakage & Tamper Protection**: Correct answers and explanations are never sent in active quiz payloads and remain locked after completion unless the administrator enables Answer Review.
- **Anti-Cheating & Integrity Monitoring**:
  - Page Visibility (`visibilitychange`) and `window.blur` detection with configurable max violations and automatic termination.
  - `BroadcastChannel` + server `active_session_id` / `active_tab_id` single-session & single-tab enforcement.
  - Copy/cut/paste/context-menu/print blocking and restricted-shortcut logging (`PrintScreen`, `Ctrl+P`, `Ctrl+C/V/X`, `F12`).
  - Dynamic participant-specific watermark overlay and `@media print` screen hiding.
- **Administrator Dashboard (`/admin`)**: Overview analytics, live attempts monitor, security logs, audit trail, disqualify/reset attempt actions, dynamic question bank CRUD, availability & violation settings, and CSV export with formula-injection protection.

## Realistic Security Limitations

Browser-based web applications can deter casual cheating and log focus/shortcut events, **but cannot reliably block operating-system screenshots, hardware/external screen recording software, or photographs taken with another device**. Treat browser controls as deterrence and forensic telemetry rather than absolute prevention.

## Local Development Setup

1. **Install dependencies**:
   ```bash
   npm install
   npm --prefix client install
   ```
2. **Configure environment variables**:
   Copy `.env.example` to `.env` and update secrets (`SESSION_SECRET`, `ADMIN_PASSWORD`, optional `SMTP_*`).
3. **Seed database** (20 AWS questions across 10 categories + default admin + settings):
   ```bash
   npm run seed
   ```
4. **Run Backend API (`http://localhost:4000`) & Frontend Dev Server (`http://localhost:5173`)**:
   - Terminal 1 (Backend): `npm run dev`
   - Terminal 2 (Frontend): `npm run dev:client`
5. **Or run Single-Server Production Mode (`http://localhost:4000`)**:
   ```bash
   npm run build
   npm start
   ```

## Automated Tests

```bash
npm test
```

Tests verify registration deduplication, email verification, 10-category question randomization, zero answer leakage, refresh persistence, 30s server deadline enforcement & late-submission rejection, multi-question disconnect recovery, concurrent tab/session locking, violation auto-termination, admin RBAC, question CRUD, attempt reset/disqualification, and CSV formula sanitization.

## Environment Variables

| Variable | Description | Default |
|---|---|---|
| `PORT` | HTTP server port | `4000` |
| `NODE_ENV` | `development` or `production` | `development` |
| `APP_ORIGIN` | Allowed frontend origin | `http://localhost:5173` |
| `DB_PATH` | Persistent SQLite database path | `./data/treasure-hunt.db` |
| `SESSION_SECRET` | Secret for session configuration | (change in production) |
| `COOKIE_SECURE` | Set `true` behind HTTPS in production | `false` (`true` in prod) |
| `TRUST_PROXY` | Set `true` behind reverse proxy (Nginx/ALB) | `false` |
| `ADMIN_USERNAME` | Initial seeded admin username | `cloudadmin` |
| `ADMIN_EMAIL` | Initial seeded admin email | `admin@awsclub.edu` |
| `ADMIN_PASSWORD` | Initial seeded admin password | `ChangeMe!AwsHunt2026` |
| `SMTP_HOST` | Optional SMTP server host for real emails | empty (dev outbox) |
| `ALLOW_DEV_EMAIL_PREVIEW` | Expose verification code in dev API response | `true` in dev |

## Production Deployment Notes

- Run behind HTTPS (AWS CloudFront / ALB / Nginx) with `NODE_ENV=production`, `COOKIE_SECURE=true`, `TRUST_PROXY=true`, and `ALLOW_DEV_EMAIL_PREVIEW=false`.
- Configure `SMTP_*` environment variables so participant verification emails are delivered to real college inboxes.
- Persist the `/app/data` directory on a durable volume (e.g., EBS / EFS) so `treasure-hunt.db` survives container restarts.
