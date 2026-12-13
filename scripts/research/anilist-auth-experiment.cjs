// One-work OAuth experiment. Access tokens remain in memory only.
// User-approved client credentials are loaded from the Git-ignored .local file.
// Write execution is disabled unless explicitly started with --allow-write.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const HOST = '127.0.0.1';
const PORT = 53682;
const ORIGIN = `http://${HOST}:${PORT}`;
const CALLBACK = `${ORIGIN}/oauth/callback`;
const state = crypto.randomBytes(32).toString('hex');
const allowWrite = process.argv.includes('--allow-write');
const MEDIA_ID = 21824;
let accessToken = null;
let clientConfig = null;
const credentialPath = path.resolve(__dirname, '../../.local/anilist-client.json');
if (fs.existsSync(credentialPath)) {
  try {
    const saved = JSON.parse(fs.readFileSync(credentialPath, 'utf8'));
    if (!/^\d+$/.test(String(saved.clientId || '')) || typeof saved.clientSecret !== 'string' || saved.clientSecret.length < 8 || saved.redirectUri !== CALLBACK || saved.clientName !== 'MediaTracker') throw new Error('Invalid local client configuration');
    clientConfig = { clientId: String(saved.clientId), clientSecret: saved.clientSecret };
  } catch {
    console.error('Unable to read valid local client configuration; credential contents are not logged');
    process.exit(1);
  }
}
let preview = null;
let running = false;
let mutationCount = 0;
const json = (response, status, body) => {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
};
async function api(query, variables = {}) {
  if (!accessToken) throw new Error('Authentication required');
  const response = await fetch('https://graphql.anilist.co', {
    method: 'POST', signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ query, variables }),
  });
  const body = await response.json();
  if (!response.ok || body.errors?.length) throw new Error(`AniList query failed (HTTP ${response.status})`);
  return body.data;
}
async function readPreview() {
  const data = await api(`query ResearchPreview($id: Int!) {
    Viewer { id name }
    Media(id: $id, type: ANIME) {
      id title { native romaji } episodes
      mediaListEntry { id status progress private }
    }
  }`, { id: MEDIA_ID });
  preview = data;
  return {
    authenticated: true, accountName: data.Viewer.name,
    media: data.Media, proposedEntry: { mediaId: MEDIA_ID, progress: 12, status: 'COMPLETED', private: true },
    writeEnabled: allowWrite, mutationCount,
  };
}
const callbackHtml = `<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="referrer" content="no-referrer"><title>MediaTracker 認証</title>
<p id="status">認証結果を確認しています。</p>
<script>
(async () => {
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', '/oauth/callback');
  const state = params.get('state');
  const accessToken = params.get('access_token');
  if (!state || !accessToken || params.get('error')) {
    document.getElementById('status').textContent = '認証情報を受け取れませんでした。'; return;
  }
  try {
    const response = await fetch('/oauth/receive', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state, accessToken }) });
    document.getElementById('status').textContent = response.ok
      ? '認証を受け取りました。作品の登録はまだ行っていません。このタブは閉じられます。'
      : '認証結果を受理できませんでした。';
  } catch { document.getElementById('status').textContent = '認証の受け取りに失敗しました。'; }
})();
</script></html>`;
function sendCallbackPage(response, success) {
  response.writeHead(success ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" });
  response.end(`<!doctype html><html lang="ja"><meta charset="utf-8"><title>MediaTracker 認証</title>
    <p>${success ? '認証を受け取りました。作品の登録はまだ行っていません。' : '認証を受理できませんでした。'}</p>
    <script>history.replaceState(null, '', '/oauth/callback');</script></html>`);
}
const server = http.createServer(async (request, response) => {
  try {
    if (request.headers.host !== `${HOST}:${PORT}`) return json(response, 403, { error: 'Unexpected host' });
    const url = new URL(request.url, ORIGIN);
    if (request.method === 'GET' && url.pathname === '/status') {
      return json(response, 200, { ready: true, authenticated: !!accessToken, clientConfigured: !!clientConfig, writeEnabled: allowWrite, mutationCount });
    }
    if (request.method === 'POST' && url.pathname === '/configure-client') {
      if (request.headers['x-media-tracker-research'] !== 'configure-client') return json(response, 403, { error: 'Explicit configuration header required' });
      if (request.headers.origin && request.headers.origin !== ORIGIN) return json(response, 403, { error: 'Unexpected origin' });
      if (clientConfig || accessToken) return json(response, 409, { error: 'Already configured' });
      let raw = '';
      for await (const chunk of request) { raw += chunk; if (raw.length > 4096) return json(response, 413, { error: 'Body too large' }); }
      let body;
      try { body = JSON.parse(raw); } catch { return json(response, 400, { error: 'Invalid body' }); }
      if (!/^\d+$/.test(String(body.clientId || '')) || typeof body.clientSecret !== 'string' || body.clientSecret.length < 8) return json(response, 400, { error: 'Invalid client configuration' });
      clientConfig = { clientId: String(body.clientId), clientSecret: body.clientSecret };
      return json(response, 200, { configured: true });
    }
    if (request.method === 'GET' && url.pathname === '/authorize') {
      const clientId = url.searchParams.get('client_id');
      if (!/^\d+$/.test(clientId || '')) return json(response, 400, { error: 'A numeric client ID is required' });
      if (!clientConfig || clientConfig.clientId !== clientId) return json(response, 409, { error: 'Client configuration required' });
      const authorize = new URL('https://anilist.co/api/v2/oauth/authorize');
      authorize.search = new URLSearchParams({ client_id: clientId, redirect_uri: CALLBACK, response_type: 'code', state });
      response.writeHead(302, { Location: authorize.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      return response.end();
    }
    if (request.method === 'GET' && url.pathname === '/oauth/callback') {
      if (url.searchParams.has('code') || url.searchParams.has('error')) {
        if (url.searchParams.get('state') !== state || !clientConfig || accessToken || !url.searchParams.get('code') || url.searchParams.has('error')) return sendCallbackPage(response, false);
        const tokenResponse = await fetch('https://anilist.co/api/v2/oauth/token', {
          method: 'POST', signal: AbortSignal.timeout(20000),
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ grant_type: 'authorization_code', client_id: clientConfig.clientId,
            client_secret: clientConfig.clientSecret, redirect_uri: CALLBACK, code: url.searchParams.get('code') }),
        });
        const tokenBody = await tokenResponse.json();
        if (!tokenResponse.ok || typeof tokenBody.access_token !== 'string') return sendCallbackPage(response, false);
        accessToken = tokenBody.access_token;
        clientConfig.clientSecret = null;
        return sendCallbackPage(response, true);
      }
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'" });
      return response.end(callbackHtml);
    }
    if (request.method === 'POST' && url.pathname === '/oauth/receive') {
      if (request.headers.origin !== ORIGIN) return json(response, 403, { error: 'Unexpected origin' });
      let raw = '';
      for await (const chunk of request) {
        raw += chunk;
        if (raw.length > 32768) return json(response, 413, { error: 'Body too large' });
      }
      let body;
      try { body = JSON.parse(raw); } catch { return json(response, 400, { error: 'Invalid body' }); }
      if (body.state !== state || accessToken || typeof body.accessToken !== 'string' || body.accessToken.length < 20) {
        return json(response, 403, { error: 'Invalid authorization response' });
      }
      accessToken = body.accessToken;
      return json(response, 200, { authenticated: true });
    }
    if (request.method === 'GET' && url.pathname === '/preview') {
      return json(response, 200, await readPreview());
    }
    if (request.method === 'POST' && url.pathname === '/register-one') {
      if (!allowWrite) return json(response, 403, { error: 'Write execution is disabled' });
      if (request.headers['x-media-tracker-research'] !== 'register-one-confirmed') return json(response, 403, { error: 'Explicit execution header required' });
      if (running) return json(response, 409, { error: 'An experiment is already running' });
      running = true;
      try {
        const before = await readPreview();
        if (before.media.id !== MEDIA_ID || before.media.episodes !== 12) throw new Error('Unexpected target metadata');
        const existing = before.media.mediaListEntry;
        if (existing) {
          const same = existing.status === 'COMPLETED' && existing.progress === 12 && existing.private;
          return json(response, same ? 200 : 409, { changed: false, reason: same ? 'Already matches; no mutation sent' : 'Existing entry differs; not overwritten', entry: existing, mutationCount });
        }
        mutationCount++;
        const data = await api(`mutation ResearchRegisterOne($mediaId: Int!) {
          SaveMediaListEntry(mediaId: $mediaId, progress: 12, status: COMPLETED, private: true) {
            id mediaId status progress private
          }
        }`, { mediaId: MEDIA_ID });
        const after = await readPreview();
        return json(response, 200, { changed: true, result: data.SaveMediaListEntry,
          verified: after.media.mediaListEntry?.progress === 12 && after.media.mediaListEntry?.status === 'COMPLETED' && after.media.mediaListEntry?.private === true, mutationCount });
      } finally { running = false; }
    }
    json(response, 404, { error: 'Not found' });
  } catch {
    // Never serialize API responses, request bodies, tokens, or exception details.
    json(response, 502, { error: 'Research request failed; no credential details are logged' });
  }
});
server.on('error', () => { console.error('Unable to start local OAuth listener'); process.exitCode = 1; });
server.listen(PORT, HOST, () => console.log(JSON.stringify({ event: 'ready', origin: ORIGIN, callback: CALLBACK, writeEnabled: allowWrite })));
function stop() { accessToken = null; clientConfig = null; preview = null; server.close(); }
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
