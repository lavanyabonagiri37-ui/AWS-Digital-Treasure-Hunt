# Deployment Guide — AWS Digital Treasure Hunt (Zero-Cost Architecture)

This guide explains how to deploy the **AWS Digital Treasure Hunt** platform publicly on **Render Free Web Service** backed by **Supabase PostgreSQL** (persistent free-tier database), preserving all exam security rules, dual OTP verification, Admin controls, and Practice Mode isolation.

---

## 1. Create a Free Supabase Account

1. Go to [https://supabase.com](https://supabase.com) and sign in with GitHub or email.
2. Click **New Project** inside your organization.
3. Choose a project name (for example, `aws-digital-treasure-hunt`), select the region closest to your participants, and generate a strong database password. Save the password securely in a password manager.
4. Select the **Free** plan (\$0/month) and wait 1–2 minutes for provisioning.

---

## 2. PostgreSQL Database Setup

Supabase automatically provisions a managed PostgreSQL database. Because Render Free does **not** attach persistent disks (the local filesystem resets on every deploy or sleep), all persistent application tables live in Supabase PostgreSQL:

- `participants`, `duplicate_registration_attempts`, `administrators`, `sessions`
- `quiz_questions`, `quiz_attempts`, `participant_answers`
- `security_events`, `quiz_settings`, `admin_audit_logs`
- `practice_attempts`, `practice_answers`, `schema_migrations`

---

## 3. Configure the Connection String (`DATABASE_URL`)

1. In your Supabase project dashboard, click **Connect** (top bar) -> **Connection String** -> **Session Pooler** (IPv4-compatible, recommended for Render Free containers) or **Direct connection**.
2. Copy the URI:
   ```text
   postgresql://postgres.<project-ref>:<YOUR_DB_PASSWORD>@aws-0-<region>.pooler.supabase.com:5432/postgres
   ```
   > Use the **Session Pooler** (port `5432`) rather than Transaction Pooler (`6543`) so Node `pg.Pool` sessions and transactions work cleanly without prepared-statement limitations, and ensure IPv4 compatibility on Render.
3. Replace `<YOUR_DB_PASSWORD>` with your database password (URL-encode special characters like `@`, `#`, `%`, `&` if present).
4. Keep `PG_SSL=true` enabled.

---

## 4. Database Schema & Safe SQLite-to-PostgreSQL Migration

Never delete or overwrite your local `data/treasure-hunt.db` file. A timestamped safety backup exists in `backups/`.

### Option A — Fresh Database Initialization

Run schema migrations and seed the 20 default AWS questions + initial administrator account:

```bash
DATABASE_URL="postgresql://..." PG_SSL=true npm run migrate
```

### Option B — Migrate Existing SQLite Data to Supabase PostgreSQL

If you already have participants, questions, attempts, or audit logs in `data/treasure-hunt.db`:

1. Verify your backup in `backups/` exists (`data/treasure-hunt.db` is opened strictly read-only).
2. Set `DATABASE_URL` in your local `.env` (or pass inline):
   ```bash
   DATABASE_URL="postgresql://..." PG_SSL=true npm run migrate:pg
   ```
3. Confirm the output prints matching row counts for every table (`administrators`, `participants`, `quiz_questions`, `quiz_settings`, `quiz_attempts`, `participant_answers`, `security_events`, etc.).
4. Also run `npm run migrate` once afterward if you need default seeding on an empty database (`migrate:pg` preserves your exact SQLite seed/admin rows).

---

## 5. Email OTP Provider Configuration (Gmail SMTP / Brevo SMTP)

The application uses `nodemailer` SMTP with strict timeouts (`10s` connect/greeting, `15s` socket) and never leaks OTPs in logs or API responses:

### Option A: Gmail SMTP (Configured & Verified)
1. Enable **2-Step Verification** on your Google Account and create a **16-character App Password**.
2. Set in `.env` / Render:
   - `SMTP_HOST=smtp.gmail.com`
   - `SMTP_PORT=465`
   - `SMTP_SECURE=true`
   - `SMTP_USER=<your-gmail-address>`
   - `SMTP_PASS=<16-char-app-password-no-spaces>`
   - `SMTP_FROM="AWS Digital Treasure Hunt <your-gmail-address>"`

### Option B: Brevo SMTP (Free Tier — 300 Emails/Day)
1. Create a free account at [https://www.brevo.com](https://www.brevo.com), verify your sender email, and open **SMTP & API -> SMTP**.
2. Set `SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587`, `SMTP_SECURE=false`, plus `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM`.

> **Notes**: Do not configure conflicting email providers at the same time. If `SMTP_HOST` is set without `SMTP_USER`/`SMTP_PASS`, the backend rejects sending with `503 SMTP_CONFIG_INCOMPLETE`.

---

## 6. Mobile SMS OTP Configuration (Message Central VerifyNow V3 / Twilio / Webhook)

### Option A: Message Central VerifyNow V3 (Recommended for India)
The backend integrates Message Central's official VerifyNow V3 API (`https://cpaas.messagecentral.com`):
- **Send**: `POST /verification/v3/send` (header: `authToken`, query: `countryCode`, `flowType=SMS`, `mobileNumber`, `otpLength`)
- **Validate**: `GET /verification/v3/validateOtp` (header: `authToken`, query: `verificationId`, `code`)
- The returned `verificationId` is encrypted at rest using AES-256-GCM (`mc:v1:...` keyed from `SESSION_SECRET`) inside `participants.mobile_otp_hash`.

**Credential Distinction (Important)**:
- **`MESSAGECENTRAL_CUSTOMER_ID`**: Your Customer ID (`C-...`) from the Message Central dashboard.
- **`MESSAGECENTRAL_AUTH_TOKEN`**: The Auth Token generated from your Message Central console (valid ~24 hours; used directly in the `authToken` header).
- **`MESSAGECENTRAL_AUTH_KEY`** *(Optional)*: Your Message Central login password encoded in **Base64** (NOT interchangeable with `MESSAGECENTRAL_AUTH_TOKEN`). Only when `MESSAGECENTRAL_AUTH_KEY` is provided (and `MESSAGECENTRAL_AUTH_TOKEN` is omitted or returns `401`), the server calls `GET /auth/v1/authentication/token` to mint/refresh a fresh `authToken` automatically.

### Option B / C: Twilio Programmable SMS or Custom JSON Webhook
- **Twilio**: Set `SMS_PROVIDER=twilio`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` (Free Trial sends only to pre-verified Caller IDs).
- **Custom Webhook**: Set `SMS_PROVIDER=webhook`, `SMS_WEBHOOK_URL`, and `SMS_API_KEY`.
- If SMS credentials are missing, registrations fail cleanly with `503 SMS_NOT_CONFIGURED` and roll back the unverified participant row rather than simulating SMS verification.

---

## 7. Push Clean Updates to GitHub

Before pushing:
1. Confirm `.gitignore` excludes `.env`, `data/`, `backups/`, `node_modules/`, `client/node_modules/`, and `client/dist/`.
2. Never commit passwords, `.env`, API keys, or SQLite `.db` dumps:
   ```bash
   git status
   git add .
   git commit -m "Prepare Render Free deployment with Supabase PostgreSQL"
   git push origin main
   ```

---

## 8. Render Account Setup

1. Create a free account at [https://render.com](https://render.com) and connect your GitHub account.
2. Grant Render access to `https://github.com/lavanyabonagiri37-ui/AWS-Digital-Treasure-Hunt`.

---

## 9. Render Blueprint Deployment (`render.yaml`)

1. In Render Dashboard, click **New + -> Blueprint**.
2. Select your repository (`AWS-Digital-Treasure-Hunt`).
3. Render reads `render.yaml`:
   - `runtime: docker` (`./Dockerfile`, Node 24 Alpine)
   - `plan: free` (**\$0/month**, zero paid persistent disks)
   - `numInstances: 1` (single instance keeps SSE `/api/quiz/events`, `/api/admin/events`, and in-memory rate limits coherent)
   - `healthCheckPath: /api/health`
4. Click **Apply** and fill in all prompted `sync: false` environment variables.

---

## 10. Required Environment Variables on Render

| Variable | Value / Guidance |
|---|---|
| `NODE_ENV` | `production` |
| `PORT` | `4000` (Render may override; app honors `process.env.PORT`) |
| `TRUST_PROXY` | `true` (required behind Render TLS reverse proxy for accurate client IP & logs) |
| `COOKIE_SECURE` | `true` (HTTPS-only auth cookies) |
| `PG_SSL` | `true` |
| `DATABASE_URL` | Supabase PostgreSQL Session Pooler URI |
| `APP_ORIGIN` | Exact public Render URL, e.g. `https://aws-digital-treasure-hunt.onrender.com` (no trailing slash) |
| `SESSION_SECRET` | Auto-generated strong random secret (`generateValue: true` in `render.yaml`) |
| `ADMIN_USERNAME` | Custom organizer username (do not keep default in production) |
| `ADMIN_EMAIL` | Organizer email address |
| `ADMIN_FULL_NAME` | Organizer display name |
| `ADMIN_PASSWORD` | Strong unique password (not `ChangeMe!AwsHunt2026`) |
| `SMTP` (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`) | Gmail SMTP (`smtp.gmail.com`, port `465`, `true`, 16-char App Password) or Brevo SMTP (`smtp-relay.brevo.com`, `587`, `false`) |
| `SMS_PROVIDER` & `MESSAGECENTRAL_*` | Set `SMS_PROVIDER=messagecentral`, `MESSAGECENTRAL_CUSTOMER_ID`, and `MESSAGECENTRAL_AUTH_TOKEN` (plus optional `MESSAGECENTRAL_AUTH_KEY` for dynamic refresh) |

---

## 11. Production Verification Checklist

After Render marks the deploy **Live**:

1. **Health Check**: Open `https://<your-app>.onrender.com/api/health` -> verify `200 OK` with `"status":"ok"` and `"database":"postgres"`.
2. **Admin Login**: Visit `/admin/login`, sign in with your configured `ADMIN_USERNAME` and `ADMIN_PASSWORD`, verify your Admin identity renders cleanly, and confirm all 20 questions and tabs load without errors.
3. **Practice Mode Isolation**: Run a quick Practice Exam from Admin Dashboard -> verify official Participants & Attempts counts remain unchanged.
4. **Live Registration & Dual OTP**: Register one real test student -> verify Email OTP arrives via Brevo/Resend/SMTP and Mobile OTP arrives via `SMS_WEBHOOK_URL` -> confirm login fails until both OTPs are verified.
5. **Deduplication**: Attempt a second registration with the same email, mobile number, or College + Roll Number -> verify `409` rejection and entry under **Admin -> Duplicate Detection**.
6. **Waiting Room -> Start Exam -> Security**: Open Waiting Room as student, click **Start Exam** as Admin, verify synchronized launch into Question 1, test `TAB_SWITCH` termination and `30s` timeout termination, and test CSV export.

---

## 12. Troubleshooting

- **`Failed to fetch` on `/admin` locally**: Ensure the backend server (`npm run dev`) is running alongside Vite (`npm run dev:client`), or build once (`npm run build`) and run `npm start` on port `4000`.
- **Render Cold Starts**: Render Free spins down web services after ~15 minutes of inactivity (~30–60s cold boot on next visit). Warm up the URL 5 minutes before the scheduled exam start so all students connect promptly to the Waiting Room!
- **Database `ECONNREFUSED`, IPv6, or `password authentication failed for user "postgres"` (`28P01`) on Render**: Use Supabase's **Session Pooler** URI (`*.pooler.supabase.com:5432`) with the **complete Session Pooler username** (`postgres.<project-reference>`, NOT bare `postgres`), ensure `PG_SSL=true`, URL-encode special characters in the password (`@` -> `%40`, `#` -> `%23`), and omit surrounding quotes in Render Environment Variables.
- **Cookies not sticking after Login**: Ensure `APP_ORIGIN` matches the exact `https://` URL (no trailing `/`), `TRUST_PROXY=true`, and `COOKIE_SECURE=true`.
- **`[STARTUP_CONFIG_WARN] Email SMTP configuration is incomplete` / `503 SMTP_CONFIG_INCOMPLETE`**: In Render Environment Variables, set `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_SECURE=true`, `SMTP_USER=<your-gmail>`, `SMTP_PASS=<16-char-google-app-password>`, and `SMTP_FROM=<your-gmail>`. Do not leave `sync: false` fields blank.
- **`SMTP_CONNECTION_TIMEOUT` / `"Connection to SMTP server (smtp.gmail.com:465) timed out"` on Render Free**: Render Free Web Services block outbound SMTP ports (`25`, `465`, and `587`). Either add a free HTTPS (Port `443`) email API fallback key (`BREVO_API_KEY` or `RESEND_API_KEY`) in Render Environment Variables, or deploy on a Render instance tier with outbound `465`/`587` enabled. Check `[STARTUP_SMTP_DIAGNOSTIC]` and `[EMAIL_SMTP_ERROR]` in Render Logs for the exact code (`SMTP_AUTH_FAILED`, `SMTP_CONNECTION_TIMEOUT`, `SMTP_TLS_ERROR`, `SMTP_SENDER_REJECTED`).
- **`503 SMS_NOT_CONFIGURED` / `SMS_AUTH_FAILED`**: Ensure `SMS_PROVIDER=messagecentral`, `MESSAGECENTRAL_CUSTOMER_ID`, and a valid `MESSAGECENTRAL_AUTH_TOKEN` (or `MESSAGECENTRAL_AUTH_KEY` + `MESSAGECENTRAL_EMAIL`) are set in Render Environment Variables and redeploy.
- **`Invalid administrator credentials.` on `/admin/login`**:
  1. Verify `ADMIN_USERNAME`, `ADMIN_EMAIL`, `ADMIN_FULL_NAME`, and `ADMIN_PASSWORD` in Render Environment Variables have no unintended quotes or extra spaces.
  2. On server startup, `ensureSeeded` automatically synchronizes the primary `administrators` row in Supabase PostgreSQL with explicit `ADMIN_*` environment variables (in-place, without duplicating admins or touching participant data). You can also run `npm run admin:sync` explicitly in the Render Shell.
