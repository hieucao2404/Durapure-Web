// Gmail API sender for the site's own mailbox. OAuth credentials stay server-side.
function createGmailMailer({ env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  let cachedToken = null;
  let tokenExpiresAt = 0;
  let refreshInFlight = null;

  function configured() {
    return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET &&
      env.GOOGLE_REFRESH_TOKEN && env.EMAIL_FROM &&
      /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(env.EMAIL_FROM));
  }

  async function refreshAccessToken() {
    const response = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        refresh_token: env.GOOGLE_REFRESH_TOKEN,
        grant_type: 'refresh_token'
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`Gmail OAuth refresh failed (${response.status})`);
    const data = await response.json();
    if (typeof data.access_token !== 'string' || !data.access_token ||
        !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
      throw new Error('Gmail OAuth refresh returned an invalid token response');
    }
    cachedToken = data.access_token;
    tokenExpiresAt = now() + data.expires_in * 1000;
    return cachedToken;
  }

  async function getAccessToken(forceRefresh = false) {
    if (!configured()) throw new Error('Gmail API sender is not configured');
    if (!forceRefresh && cachedToken && now() + 60000 < tokenExpiresAt) return cachedToken;
    if (!refreshInFlight) {
      refreshInFlight = refreshAccessToken().finally(() => { refreshInFlight = null; });
    }
    return refreshInFlight;
  }

  function validAddress(value) {
    return typeof value === 'string' && /^[^\s@<>\r\n]+@[^\s@<>\r\n]+\.[^\s@<>\r\n]+$/.test(value);
  }

  function makeRawMessage({ to, subject, text, html }) {
    if (!validAddress(to) || typeof subject !== 'string' || /[\r\n]/.test(subject) ||
        (typeof text !== 'string' && typeof html !== 'string')) {
      throw new Error('Invalid Gmail message');
    }
    const body = typeof html === 'string' ? html : text;
    const contentType = typeof html === 'string' ? 'text/html' : 'text/plain';
    // RFC 2047 keeps non-ASCII subjects valid; base64 transfer encoding keeps UTF-8 bodies intact.
    const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
    const message = [
      `From: ${env.EMAIL_FROM}`,
      `To: ${to}`,
      `Subject: ${encodedSubject}`,
      'MIME-Version: 1.0',
      `Content-Type: ${contentType}; charset=UTF-8`,
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(body, 'utf8').toString('base64')
    ].join('\r\n');
    return Buffer.from(message, 'utf8').toString('base64url');
  }

  async function send(message) {
    const raw = makeRawMessage(message);
    for (let attempt = 0; attempt < 2; attempt++) {
      const accessToken = await getAccessToken(attempt > 0);
      const response = await fetchImpl('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ raw }),
        signal: AbortSignal.timeout(10000)
      });
      if (response.ok) return;
      if (response.status === 401 && attempt === 0) {
        cachedToken = null;
        continue;
      }
      throw new Error(`Gmail API send failed (${response.status})`);
    }
  }

  return { configured, send };
}

module.exports = { createGmailMailer };
