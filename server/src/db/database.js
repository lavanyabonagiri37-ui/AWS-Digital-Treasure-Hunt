import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { config } from '../config.js';
import { parsePostgresConnectionString } from './pgConnection.js';
import { initializePostgresSchema } from './pgSchema.js';
import { initializeSchema } from './schema.js';

export { parsePostgresConnectionString };

// Parse PostgreSQL INT8 (BIGINT / COUNT) and NUMERIC into JS numbers for parity with SQLite
pg.types.setTypeParser(20, (val) => (val === null ? null : Number(val)));
pg.types.setTypeParser(1700, (val) => (val === null ? null : Number(val)));

/**
 * Rewrite unquoted `?` bind placeholders to `$1, $2, ...` for PostgreSQL.
 */
export function convertSqlPlaceholdersToPostgres(sql) {
  let out = '';
  let paramIndex = 1;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'" && !inDoubleQuote) {
      out += ch;
      if (inSingleQuote && sql[i + 1] === "'") {
        out += sql[i + 1];
        i += 1;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      out += ch;
      continue;
    }
    if (ch === '?' && !inSingleQuote && !inDoubleQuote) {
      out += `$${paramIndex}`;
      paramIndex += 1;
      continue;
    }
    out += ch;
  }

  return out;
}

class PgQueryExecutor {
  constructor(clientOrPool) {
    this.target = clientOrPool;
    this.dialect = 'postgres';
  }

  async get(sql, ...params) {
    const res = await this.target.query(convertSqlPlaceholdersToPostgres(sql), params);
    return res.rows[0];
  }

  async all(sql, ...params) {
    const res = await this.target.query(convertSqlPlaceholdersToPostgres(sql), params);
    return res.rows;
  }

  async run(sql, ...params) {
    const res = await this.target.query(convertSqlPlaceholdersToPostgres(sql), params);
    const id = res.rows?.[0]?.id;
    return {
      changes: res.rowCount ?? 0,
      lastInsertRowid: id !== undefined && id !== null ? Number(id) : undefined,
      rows: res.rows,
    };
  }

  async exec(sql) {
    await this.target.query(sql);
  }
}

function enrichPostgresStartupError(err, meta) {
  const location = `${meta.host}:${meta.port}/${meta.database}`;
  if (err?.code === '28P01') {
    const wrapped = new Error(
      `PostgreSQL password authentication failed (code 28P01) for user "${meta.user}" at "${location}". ` +
        'Confirm DATABASE_URL uses your Supabase Session Pooler URI (postgresql://postgres.<project-ref>:<password>@<pooler-host>.pooler.supabase.com:5432/postgres) with the exact project password.'
    );
    wrapped.code = err.code;
    return wrapped;
  }
  if (['ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN'].includes(err?.code)) {
    const wrapped = new Error(
      `Unable to reach PostgreSQL (${err.code}) at "${location}". ` +
        'Verify your Supabase Session Pooler host/port and ensure IPv4 Session Pooler (*.pooler.supabase.com:5432) is used on Render.'
    );
    wrapped.code = err.code;
    return wrapped;
  }
  return err;
}

export class PgDatabase extends PgQueryExecutor {
  constructor(connectionString, { ssl = config.pgSsl } = {}) {
    const parsed = parsePostgresConnectionString(connectionString, { ssl });
    if (parsed.meta.isSupabasePooler && parsed.meta.user === 'postgres') {
      throw new Error(
        `Invalid Supabase Session Pooler username "postgres" for host "${parsed.meta.host}". ` +
          'Supabase Session Pooler requires the complete username "postgres.<project-reference>" in DATABASE_URL.'
      );
    }

    const pool = new pg.Pool({
      ...parsed.poolConfig,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    pool.on('error', (err) => {
      console.error('[PG_POOL_ERROR]', err?.code || 'PG_ERROR', err?.message || 'Unexpected PostgreSQL idle client error');
    });
    super(pool);
    this.pool = pool;
    this.connectionMeta = parsed.meta;
    this._schemaInitialized = false;
    this._initPromise = null;
  }

  async ensureInitialized() {
    if (this._schemaInitialized) return;
    if (!this._initPromise) {
      this._initPromise = initializePostgresSchema(this)
        .then(() => {
          this._schemaInitialized = true;
        })
        .catch((err) => {
          this._initPromise = null;
          throw enrichPostgresStartupError(err, this.connectionMeta);
        });
    }
    await this._initPromise;
  }

  async withTransaction(fn) {
    const client = await this.pool.connect();
    const tx = new PgQueryExecutor(client);
    try {
      await client.query('BEGIN');
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure on closed connection
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async close() {
    await this.pool.end();
  }
}

export class SqliteDatabase {
  constructor(dbPathOrRawDb) {
    if (typeof dbPathOrRawDb === 'string') {
      if (dbPathOrRawDb !== ':memory:') {
        fs.mkdirSync(path.dirname(dbPathOrRawDb), { recursive: true });
      }
      this.rawDb = new DatabaseSync(dbPathOrRawDb);
      initializeSchema(this.rawDb);
    } else {
      this.rawDb = dbPathOrRawDb;
    }
    this.dialect = 'sqlite';
    this._txQueue = Promise.resolve();
  }

  async ensureInitialized() {
    // Initialized synchronously in constructor
  }

  prepare(sql) {
    return this.rawDb.prepare(sql);
  }

  async get(sql, ...params) {
    return this.rawDb.prepare(sql).get(...params);
  }

  async all(sql, ...params) {
    return this.rawDb.prepare(sql).all(...params);
  }

  async run(sql, ...params) {
    const stmt = this.rawDb.prepare(sql);
    if (/\bRETURNING\b/i.test(sql)) {
      const row = stmt.get(...params);
      return {
        changes: row ? 1 : 0,
        lastInsertRowid: row?.id !== undefined && row?.id !== null ? Number(row.id) : undefined,
        rows: row ? [row] : [],
      };
    }
    const info = stmt.run(...params);
    return {
      changes: info.changes ?? 0,
      lastInsertRowid:
        info.lastInsertRowid !== undefined && info.lastInsertRowid !== null
          ? Number(info.lastInsertRowid)
          : undefined,
      rows: [],
    };
  }

  exec(sql) {
    return this.rawDb.exec(sql);
  }

  async withTransaction(fn) {
    const runTx = async () => {
      this.rawDb.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(this);
        this.rawDb.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.rawDb.exec('ROLLBACK');
        } catch {
          // Ignore rollback errors if transaction was already closed
        }
        throw err;
      }
    };

    const next = this._txQueue.then(runTx, runTx);
    this._txQueue = next.catch(() => {});
    return next;
  }

  close() {
    this.rawDb.close();
  }
}

export function wrapSqliteDatabase(rawDb) {
  return new SqliteDatabase(rawDb);
}

export function isUniqueConstraintError(err) {
  return (
    err?.code === '23505' ||
    err?.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    (err?.code === 'ERR_SQLITE_ERROR' &&
      (err?.errcode === 2067 || String(err?.message || '').includes('UNIQUE constraint failed')))
  );
}

export function createDatabase(optionsOrPath = undefined) {
  if (typeof optionsOrPath === 'string') {
    return new SqliteDatabase(optionsOrPath);
  }
  const connectionString = optionsOrPath?.connectionString || (!optionsOrPath?.dbPath && config.databaseUrl);
  if (connectionString) {
    return new PgDatabase(connectionString, { ssl: optionsOrPath?.ssl ?? config.pgSsl });
  }
  return new SqliteDatabase(optionsOrPath?.dbPath || config.dbPath);
}

/**
 * Execute a callback inside an atomic database transaction.
 */
export async function withTransaction(db, fn) {
  return db.withTransaction(fn);
}
