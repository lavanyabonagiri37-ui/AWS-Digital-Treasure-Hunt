/**
 * Strip surrounding whitespace and accidental matching single/double quotes from env values.
 */
export function cleanEnvValue(raw) {
  const trimmed = String(raw ?? '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function safeDecodeComponent(value) {
  if (!value || !value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value
      .replace(/%(?![0-9A-Fa-f]{2})/g, '%25')
      .replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
        try {
          return decodeURIComponent(seq);
        } catch {
          return seq;
        }
      });
  }
}

/**
 * Parse a PostgreSQL / Supabase Session Pooler connection string safely without leaking credentials.
 * Handles URL-encoded passwords, unencoded special characters (@, #, ?, %), and accidental quotes/whitespace.
 */
export function parsePostgresConnectionString(rawConnectionString, { ssl = true } = {}) {
  const cleaned = cleanEnvValue(rawConnectionString);
  if (!cleaned) {
    throw new Error('DATABASE_URL is empty.');
  }

  const schemeMatch = cleaned.match(/^(postgres(?:ql)?):\/\/(.+)$/i);
  if (!schemeMatch) {
    throw new Error('DATABASE_URL must start with postgresql:// or postgres://.');
  }

  const rest = schemeMatch[2];
  // Locate the authority '@' separating user:password from host[:port][/db][?query] from the right,
  // since passwords may contain unencoded '@', '#', '?', or '/' characters while hostnames cannot.
  const suffixPattern = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?(?:\/([^?]*))?(?:\?(.*))?$/;
  let splitIndex = -1;
  let hostMatch = null;

  for (let idx = rest.lastIndexOf('@'); idx !== -1; idx = rest.lastIndexOf('@', idx - 1)) {
    const candidate = rest.slice(idx + 1);
    const match = candidate.match(suffixPattern);
    if (match) {
      splitIndex = idx;
      hostMatch = match;
      break;
    }
  }

  if (splitIndex === -1 || !hostMatch) {
    throw new Error(
      'DATABASE_URL could not be parsed into user:password@host:port/database. Ensure special characters in the password do not break the URI and omit surrounding quotes.'
    );
  }

  const userInfo = rest.slice(0, splitIndex);
  const colonIdx = userInfo.indexOf(':');
  const rawUser = colonIdx === -1 ? userInfo : userInfo.slice(0, colonIdx);
  const rawPassword = colonIdx === -1 ? '' : userInfo.slice(colonIdx + 1);

  const user = safeDecodeComponent(rawUser);
  const password = safeDecodeComponent(rawPassword);

  if (!user) {
    throw new Error(
      'DATABASE_URL is missing a PostgreSQL username (expected postgres.<project-reference> for Supabase Session Pooler).'
    );
  }

  const rawHost = hostMatch[1];
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const port = hostMatch[2] ? Number(hostMatch[2]) : 5432;
  const rawDb = hostMatch[3] || '';
  const database = safeDecodeComponent(rawDb) || 'postgres';
  const queryParams = new URLSearchParams(hostMatch[4] || '');

  const sslMode = (queryParams.get('sslmode') || '').trim().toLowerCase();
  const sslQuery = (queryParams.get('ssl') || '').trim().toLowerCase();
  const sslExplicitlyDisabled =
    ssl === false || sslMode === 'disable' || sslQuery === 'false' || sslQuery === '0';

  const sslConfig = sslExplicitlyDisabled ? false : { rejectUnauthorized: false };
  const lowerHost = host.toLowerCase();
  const isSupabasePooler = lowerHost.endsWith('.pooler.supabase.com');
  const isSupabaseDirect = /^db\.[a-z0-9-]+\.supabase\.co$/i.test(lowerHost);

  return {
    poolConfig: {
      host,
      port: Number.isFinite(port) && port > 0 ? port : 5432,
      user,
      password,
      database,
      ssl: sslConfig,
    },
    meta: {
      host,
      port: Number.isFinite(port) && port > 0 ? port : 5432,
      user,
      database,
      sslEnabled: Boolean(sslConfig),
      isSupabasePooler,
      isSupabaseDirect,
      hasQualifiedPoolerUser: user.includes('.') && user.split('.')[1].length > 0,
    },
  };
}

/**
 * Inspect DATABASE_URL safely for startup diagnostics without returning passwords or URIs.
 */
export function inspectPostgresConnectionString(rawConnectionString, options = {}) {
  try {
    const parsed = parsePostgresConnectionString(rawConnectionString, options);
    return { ok: true, meta: parsed.meta };
  } catch (err) {
    return { ok: false, error: err?.message || 'Invalid DATABASE_URL.' };
  }
}
