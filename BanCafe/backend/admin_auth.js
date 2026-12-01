const crypto = require('crypto');
const { signToken, verifyToken, readCookie, sessionCookie } = require('./jwt_auth');

function createSessionCookie() {
  return sessionCookie('durapure_admin', signToken('admin', 'admin'), '/api/admin');
}

function isAdminRequest(req) {
  return verifyToken(readCookie(req, 'durapure_admin'), 'admin')?.sub === 'admin';
}

function requireAdmin(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!isAdminRequest(req)) return res.status(401).json({ error: 'Admin login required' });
  next();
}

function passwordsMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const actualHash = crypto.createHash('sha256').update(provided).digest();
  const expectedHash = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(actualHash, expectedHash);
}

module.exports = { createSessionCookie, requireAdmin, passwordsMatch };
