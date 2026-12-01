const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'test-only-secret-with-at-least-thirty-two-bytes';
const { signToken, verifyToken, readCookie, sessionCookie } = require('./jwt_auth');
const { createSessionCookie, requireAdmin } = require('./admin_auth');

test('JWT has the expected claims and does not cross roles', () => {
  const token = signToken('42', 'customer');
  assert.equal(token.split('.').length, 3);
  assert.equal(verifyToken(token, 'customer').sub, '42');
  assert.equal(verifyToken(token, 'admin'), null);
});

test('tampered and expired JWTs are rejected', () => {
  const token = signToken('42', 'customer');
  const parts = token.split('.');
  const changed = Buffer.from(JSON.stringify({ sub: 'admin' })).toString('base64url');
  assert.equal(verifyToken(`${parts[0]}.${changed}.${parts[2]}`, 'customer'), null);
  assert.equal(verifyToken(`${parts[0]}.${parts[1]}.invalid`, 'customer'), null);

  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  claims.iat -= 30000;
  claims.exp -= 30000;
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const body = `${parts[0]}.${payload}`;
  const signature = crypto.createHmac('sha256', process.env.JWT_SECRET).update(body).digest('base64url');
  assert.equal(verifyToken(`${body}.${signature}`, 'customer'), null);
});

test('admin middleware accepts only an admin JWT cookie', () => {
  const adminCookie = createSessionCookie();
  const token = adminCookie.split(';')[0];
  assert.equal(readCookie({ headers: { cookie: token } }, 'durapure_admin') !== null, true);
  let nextCalled = false;
  const response = { set() { return this; }, status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; } };
  requireAdmin({ headers: { cookie: token } }, response, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  nextCalled = false;
  requireAdmin({ headers: { cookie: `durapure_admin=${signToken('42', 'customer')}` } }, response, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(response.code, 401);
});

test('authentication cookies are HTTP-only and can be cleared', () => {
  const cookie = sessionCookie('durapure_customer', signToken('42', 'customer'), '/api');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Path=\/api/);
  assert.match(sessionCookie('durapure_customer', '', '/api'), /Max-Age=0/);
});
