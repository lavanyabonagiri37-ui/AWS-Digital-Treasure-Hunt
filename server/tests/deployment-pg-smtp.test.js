import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSmtpConfig, validateStartupConfiguration } from '../src/config.js';
import { PgDatabase, createDatabase, parsePostgresConnectionString } from '../src/db/database.js';
import { verifySmtpConnection } from '../src/utils/email.js';

test('Supabase Session Pooler URL parsing preserves postgres.<ref>, decodes special-char passwords, and sets SSL cleanly', () => {
  // 1. Standard Supabase Session Pooler URI with URL-encoded password & sslmode=require
  const encoded = parsePostgresConnectionString(
    'postgresql://postgres.abcdefghijklmno:My%40Pass%231%25!@aws-0-ap-south-1.pooler.supabase.com:5432/postgres?sslmode=require',
    { ssl: true }
  );
  assert.equal(encoded.poolConfig.user, 'postgres.abcdefghijklmno');
  assert.equal(encoded.poolConfig.password, 'My@Pass#1%!');
  assert.equal(encoded.poolConfig.host, 'aws-0-ap-south-1.pooler.supabase.com');
  assert.equal(encoded.poolConfig.port, 5432);
  assert.equal(encoded.poolConfig.database, 'postgres');
  assert.deepEqual(encoded.poolConfig.ssl, { rejectUnauthorized: false });
  assert.equal(encoded.meta.isSupabasePooler, true);
  assert.equal(encoded.meta.hasQualifiedPoolerUser, true);

  // 2. Quoted URI with whitespace and unencoded special characters (@, #, ?, %)
  const quotedRawSpecial = parsePostgresConnectionString(
    '  "postgresql://postgres.xyz123:P@ss#Word?%1@aws-0-us-east-1.pooler.supabase.com:5432/postgres"  ',
    { ssl: true }
  );
  assert.equal(quotedRawSpecial.poolConfig.user, 'postgres.xyz123');
  assert.equal(quotedRawSpecial.poolConfig.password, 'P@ss#Word?%1');
  assert.equal(quotedRawSpecial.poolConfig.host, 'aws-0-us-east-1.pooler.supabase.com');
  assert.equal(quotedRawSpecial.poolConfig.port, 5432);

  // 3. Explicit sslmode=disable turns SSL off cleanly
  const noSsl = parsePostgresConnectionString(
    'postgresql://postgres.localref:secret@aws-0-ap-south-1.pooler.supabase.com:5432/postgres?sslmode=disable',
    { ssl: true }
  );
  assert.equal(noSsl.poolConfig.ssl, false);
});

test('PgDatabase enforces Supabase Session Pooler postgres.<ref> username, ignores PGUSER fallback, and uses Postgres dialect', async () => {
  const prevPgUser = process.env.PGUSER;
  process.env.PGUSER = 'postgres';

  try {
    // 1. Bare "postgres" on Supabase Session Pooler must fail loudly with safe diagnostic
    assert.throws(
      () =>
        new PgDatabase(
          'postgresql://postgres:SecretPass@aws-0-ap-south-1.pooler.supabase.com:5432/postgres'
        ),
      (err) =>
        err.message.includes('postgres.<project-reference>') &&
        !err.message.includes('SecretPass')
    );

    // 2. Valid Session Pooler username must not fall back to PGUSER="postgres"
    const pgDb = new PgDatabase(
      'postgresql://postgres.realproj:SuperSecret!@aws-0-ap-south-1.pooler.supabase.com:5432/postgres?sslmode=require'
    );
    assert.equal(pgDb.dialect, 'postgres');
    assert.equal(pgDb.connectionMeta.user, 'postgres.realproj');
    assert.equal(pgDb.pool.options.user, 'postgres.realproj');
    assert.equal(pgDb.pool.options.connectionString, undefined);
    assert.deepEqual(pgDb.pool.options.ssl, { rejectUnauthorized: false });
    await pgDb.close();

    // 3. createDatabase with connectionString stays on PostgreSQL (never falls back to SQLite)
    const factoryPg = createDatabase({
      connectionString:
        'postgresql://postgres.realproj:SuperSecret!@aws-0-ap-south-1.pooler.supabase.com:5432/postgres',
    });
    assert.equal(factoryPg.dialect, 'postgres');
    await factoryPg.close();

    // 4. Local SQLite remains available when passed an explicit SQLite path
    const sqliteDb = createDatabase(':memory:');
    assert.equal(sqliteDb.dialect, 'sqlite');
    await sqliteDb.ensureInitialized();
    const row = await sqliteDb.get('SELECT 1 AS ok');
    assert.equal(row.ok, 1);
    sqliteDb.close();
  } finally {
    if (prevPgUser === undefined) {
      delete process.env.PGUSER;
    } else {
      process.env.PGUSER = prevPgUser;
    }
  }
});

test('Gmail SMTP configuration normalization, missing env warnings, and safe verification never leak secrets', async () => {
  // 1. Google App Password with spaces & quoted values
  const gmailCfg = buildSmtpConfig({
    SMTP_HOST: ' "smtp.gmail.com" ',
    SMTP_PORT: '465',
    SMTP_SECURE: 'TRUE',
    SMTP_USER: ' organizer@gmail.com ',
    SMTP_PASS: ' abcd efgh ijkl mnop ',
    SMTP_FROM: '',
  });
  assert.equal(gmailCfg.host, 'smtp.gmail.com');
  assert.equal(gmailCfg.port, 465);
  assert.equal(gmailCfg.secure, true);
  assert.equal(gmailCfg.user, 'organizer@gmail.com');
  assert.equal(gmailCfg.pass, 'abcdefghijklmnop');
  assert.equal(gmailCfg.from, 'AWS Digital Treasure Hunt <organizer@gmail.com>');

  // 2. Startup validation reports exact missing SMTP fields and bad Supabase Session Pooler user without leaking secrets
  const incompleteCheck = validateStartupConfiguration({
    isProd: true,
    sessionSecret: 's'.repeat(64),
    adminSeed: { password: 'StrongAdminPassword!123' },
    databaseUrl:
      'postgresql://postgres:VerySecretDbPass!@aws-0-ap-south-1.pooler.supabase.com:5432/postgres',
    pgSsl: true,
    cookieSecure: true,
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true, user: '', pass: '' },
    emailApi: {},
    sms: {
      provider: 'messagecentral',
      messageCentral: { customerId: 'C-123', authToken: 'mc-secret-token' },
    },
  });
  assert.equal(incompleteCheck.ok, false);
  assert.ok(incompleteCheck.errors.some((e) => e.includes('postgres.<project-reference>')));
  assert.ok(incompleteCheck.warnings.some((w) => w.includes('missing SMTP_USER, SMTP_PASS')));
  assert.equal(JSON.stringify(incompleteCheck).includes('VerySecretDbPass!'), false);

  // 3. Safe SMTP verify with mock transporter succeeds and maps EAUTH cleanly without exposing password
  const verified = await verifySmtpConnection({
    smtpConfig: gmailCfg,
    transporter: { verify: async () => true },
  });
  assert.deepEqual(verified, {
    ok: true,
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
  });

  await assert.rejects(
    () =>
      verifySmtpConnection({
        smtpConfig: gmailCfg,
        transporter: {
          verify: async () => {
            const e = new Error('Invalid login: 535-5.7.8 Username and Password not accepted');
            e.responseCode = 535;
            e.code = 'EAUTH';
            throw e;
          },
        },
      }),
    (err) =>
      err.status === 502 &&
      err.code === 'SMTP_AUTH_FAILED' &&
      !err.message.includes('abcdefghijklmnop')
  );
});
