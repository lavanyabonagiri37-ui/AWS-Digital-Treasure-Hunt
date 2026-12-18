import crypto from 'node:crypto';

/**
 * Hash a password using scrypt with a 16-byte random salt.
 */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

/**
 * Constant-time verification of a password against a stored scrypt hash.
 */
export function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, expectedHex] = storedHash.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

/**
 * Generate a cryptographically random URL-safe token.
 */
export function generateToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/**
 * Generate a 6-digit numeric verification code.
 */
export function generateVerificationCode() {
  return String(crypto.randomInt(100000, 1000000));
}

/**
 * Hash tokens/codes with SHA-256 before storing in the database.
 */
export function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

/**
 * Normalize an email address for duplicate prevention.
 */
export function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/**
 * Canonicalize email alias variations (+tag and Gmail dots) for suspicious duplicate analysis.
 */
export function canonicalizeEmailAlias(email) {
  const norm = normalizeEmail(email);
  const atIdx = norm.indexOf('@');
  if (atIdx <= 0) return norm;
  let local = norm.slice(0, atIdx);
  let domain = norm.slice(atIdx + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  const plusIdx = local.indexOf('+');
  if (plusIdx >= 0) local = local.slice(0, plusIdx);
  if (domain === 'gmail.com') {
    local = local.replace(/\./g, '');
  }
  return `${local}@${domain}`;
}

/**
 * Normalize a participant ID code.
 */
export function normalizeParticipantCode(code) {
  return String(code || '').trim().toUpperCase();
}

/**
 * Normalize mobile phone numbers to canonical E.164-like form to defeat spacing, leading-0, and +91 variations.
 */
export function normalizeMobileNumber(mobile) {
  const trimmed = String(mobile || '').trim();
  if (!trimmed) return '';
  let digits = trimmed.replace(/\D/g, '');
  if (digits.length === 13 && digits.startsWith('910')) {
    digits = digits.slice(3);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  }
  if (digits.length < 10 || digits.length > 15) {
    return '';
  }
  return digits.length === 10 ? `+91${digits}` : `+${digits}`;
}

/**
 * Split a canonical mobile number (+919876543210) into countryCode ('91') and national mobileNumber ('9876543210').
 */
export function splitMobileCountryAndNumber(mobile) {
  const norm = normalizeMobileNumber(mobile);
  if (!norm) return null;
  const digits = norm.replace(/^\+/, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return { countryCode: '91', mobileNumber: digits.slice(2) };
  }
  if (digits.length === 11 && digits.startsWith('1')) {
    return { countryCode: '1', mobileNumber: digits.slice(1) };
  }
  if (digits.length > 10) {
    const splitAt = digits.length - 10;
    return { countryCode: digits.slice(0, splitAt), mobileNumber: digits.slice(splitAt) };
  }
  return { countryCode: '91', mobileNumber: digits };
}

/**
 * Encrypt an opaque provider verificationId at rest using AES-256-GCM keyed from SESSION_SECRET.
 */
export function encryptSecret(plaintext, secret) {
  const key = crypto.createHash('sha256').update(String(secret || '')).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `mc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypt an encrypted `mc:v1:` secret stored at rest; returns null if malformed or tampered.
 */
export function decryptSecret(payload, secret) {
  if (!payload || typeof payload !== 'string' || !payload.startsWith('mc:v1:')) {
    return null;
  }
  const parts = payload.split(':');
  if (parts.length !== 5) return null;
  try {
    const key = crypto.createHash('sha256').update(String(secret || '')).digest();
    const iv = Buffer.from(parts[2], 'hex');
    const tag = Buffer.from(parts[3], 'hex');
    const ciphertext = Buffer.from(parts[4], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Mask a mobile number for safe display in UI and logs.
 */
export function maskMobileNumber(mobile) {
  const norm = normalizeMobileNumber(mobile) || String(mobile || '').trim();
  if (norm.length <= 4) return '****';
  return `${'*'.repeat(Math.max(4, norm.length - 4))}${norm.slice(-4)}`;
}

/**
 * Normalize college name by stripping punctuation/extra whitespace and lowercasing.
 */
export function normalizeCollegeName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[.,/\\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalize college roll number by uppercasing and removing separators/whitespace.
 */
export function normalizeRollNumber(roll) {
  return String(roll || '')
    .trim()
    .toUpperCase()
    .replace(/[\s\-_./\\]+/g, '');
}

/**
 * Cryptographically unbiased Fisher-Yates shuffle returning a new array.
 */
export function secureShuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
