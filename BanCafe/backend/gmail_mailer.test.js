const test = require('node:test');
const assert = require('node:assert/strict');
const { createGmailMailer } = require('./gmail_mailer');

const env = {
  GOOGLE_CLIENT_ID: 'client-id',
  GOOGLE_CLIENT_SECRET: 'client-secret',
  GOOGLE_REFRESH_TOKEN: 'refresh-token',
  EMAIL_FROM: 'sender@gmail.com'
};

test('refreshes OAuth access and sends a UTF-8 message without exposing its body', async () => {
  const calls = [];
  const mailer = createGmailMailer({ env, now: () => 1000, fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/token')) return { ok: true, json: async () => ({ access_token: 'access-token', expires_in: 3600 }) };
    return { ok: true };
  } });
  await mailer.send({ to: 'customer@gmail.com', subject: 'Mã xác minh', text: 'Mã 123456' });
  await mailer.send({ to: 'customer@gmail.com', subject: 'Mã xác minh', text: 'Mã 654321' });
  assert.equal(calls.filter(call => call.url.endsWith('/token')).length, 1);
  assert.equal(calls.filter(call => call.url.endsWith('/messages/send')).length, 2);
  assert.equal(calls[0].options.body.get('grant_type'), 'refresh_token');
  const raw = Buffer.from(JSON.parse(calls[1].options.body).raw, 'base64url').toString('utf8');
  assert.match(raw, /From: sender@gmail.com\r\nTo: customer@gmail.com/);
  assert.match(raw, /Content-Type: text\/plain; charset=UTF-8/);
  assert.equal(Buffer.from(raw.split('\r\n\r\n')[1], 'base64').toString('utf8'), 'Mã 123456');
  assert.doesNotMatch(calls[1].options.body, /123456|refresh-token|client-secret/);
});

test('refreshes again after Gmail rejects an expired access token', async () => {
  let refreshes = 0;
  let sends = 0;
  const mailer = createGmailMailer({ env, fetchImpl: async (url) => {
    if (url.endsWith('/token')) return { ok: true, json: async () => ({ access_token: `token-${++refreshes}`, expires_in: 3600 }) };
    sends++;
    return { ok: sends !== 1, status: sends === 1 ? 401 : 200 };
  } });
  await mailer.send({ to: 'customer@gmail.com', subject: 'Code', text: '123456' });
  assert.equal(refreshes, 2);
  assert.equal(sends, 2);
});

test('rejects missing credentials and header injection', async () => {
  const mailer = createGmailMailer({ env: { ...env, GOOGLE_REFRESH_TOKEN: '' }, fetchImpl: () => { throw new Error('unexpected call'); } });
  assert.equal(mailer.configured(), false);
  await assert.rejects(() => mailer.send({ to: 'customer@gmail.com', subject: 'Code', text: '123456' }), /not configured/);
  const configured = createGmailMailer({ env, fetchImpl: () => { throw new Error('unexpected call'); } });
  await assert.rejects(() => configured.send({ to: 'customer@gmail.com\r\nBcc: other@gmail.com', subject: 'Code', text: '123456' }), /Invalid Gmail message/);
});

test('reports provider failures without returning tokens or message content', async () => {
  const failedRefresh = createGmailMailer({ env, fetchImpl: async () => ({ ok: false, status: 400 }) });
  await assert.rejects(() => failedRefresh.send({ to: 'customer@gmail.com', subject: 'Code', text: '123456' }), error => {
    assert.equal(error.message, 'Gmail OAuth refresh failed (400)');
    return true;
  });
  const failedSend = createGmailMailer({ env, fetchImpl: async url =>
    url.endsWith('/token')
      ? { ok: true, json: async () => ({ access_token: 'private-access', expires_in: 3600 }) }
      : { ok: false, status: 403 }
  });
  await assert.rejects(() => failedSend.send({ to: 'customer@gmail.com', subject: 'Code', text: '123456' }), error => {
    assert.equal(error.message, 'Gmail API send failed (403)');
    return true;
  });
});
