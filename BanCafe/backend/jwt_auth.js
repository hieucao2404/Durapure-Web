const crypto = require('crypto');

const ISSUER = 'durapure';
const TOKEN_AGE_SECONDS = 8 * 60 * 60;
const configuredSecret = process.env.JWT_SECRET || process.env.ADMIN_SESSION_SECRET;
const secret = configuredSecret && Buffer.byteLength(configuredSecret) >= 32
  ? Buffer.from(configuredSecret)
  : null;

function requireSecret() {
  if (!secret) throw new Error('JWT_SECRET or ADMIN_SESSION_SECRET must contain at least 32 bytes');
  return secret;
}

function signToken(subject, audience) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: ISSUER,
    aud: audience,
    sub: String(subject),
    iat: now,
    exp: now + TOKEN_AGE_SECONDS,
    jti: crypto.randomBytes(16).toString('hex')
  })).toString('base64url');
  const body = `${header}.${payload}`;
  const signature = crypto.createHmac('sha256', requireSecret()).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function verifyToken(token, audience) {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (header.alg !== 'HS256' || header.typ !== 'JWT') return null;
    const expected = crypto.createHmac('sha256', requireSecret()).update(`${parts[0]}.${parts[1]}`).digest();
    const actual = Buffer.from(parts[2], 'base64url');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== ISSUER || claims.aud !== audience ||
        typeof claims.sub !== 'string' || !claims.sub ||
        !Number.isInteger(claims.iat) || claims.iat > now ||
        !Number.isInteger(claims.exp) || claims.exp <= now ||
        claims.exp - claims.iat > TOKEN_AGE_SECONDS) return null;
    return claims;
  } catch {
    return null;
  }
}

function readCookie(req, name) {
  const part = (req.headers.cookie || '').split(';').map(value => value.trim())
    .find(value => value.startsWith(`${name}=`));
  return part ? part.slice(name.length + 1) : null;
}

function sessionCookie(name, value, cookiePath) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `${name}=${value}; HttpOnly; SameSite=Strict; Path=${cookiePath}; Max-Age=${value ? TOKEN_AGE_SECONDS : 0}${secure}`;
}

module.exports = { signToken, verifyToken, readCookie, sessionCookie };
