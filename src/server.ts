import { createServer, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { origin } from './config.js';
import { SafeError } from './core/model.js';
import { Service } from './core/service.js';
import { AniList } from './targets/anilist/index.js';
import { OAuth } from './targets/anilist/oauth.js';

const secureEqual = (a: string | undefined, b: string): boolean => !!a && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
function send(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value));
}
export function makeServer(service: Service, oauth: OAuth, csrf = randomBytes(32).toString('hex')) {
  const cookie = randomBytes(32).toString('hex');
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try {
      if (req.headers.host !== '127.0.0.1:53682') return send(res, 403, { error: 'HOST_REJECTED' });
      if (req.headers.origin && req.headers.origin !== origin) return send(res, 403, { error: 'ORIGIN_REJECTED' });
      if (req.headers['sec-fetch-site'] === 'cross-site' && !req.url?.startsWith('/oauth/callback?')) return send(res, 403, { error: 'CROSS_SITE_REJECTED' });
      const url = new URL(req.url ?? '/', origin);
      if (req.method === 'GET' && url.pathname === '/oauth/callback') {
        let ok = false;
        try {
          await service.exclusive(async () => {
            const token = await oauth.receive(url.searchParams.get('state'), url.searchParams.get('code'));
            if (!(service.target instanceof AniList)) throw new SafeError('UNSUPPORTED_AUTH_TARGET');
            service.target.setToken(token);
          }); ok = true;
        } catch { /* Never expose code, state, exchange details, or credentials. */ }
        // Strip the authorization code by redirecting without URL parameters.
        res.writeHead(303, { Location: `/auth-result?ok=${ok ? '1' : '0'}` }); return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/auth-result') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`<html lang="ja"><meta charset="utf-8"><title>MediaTracker認証</title><p>${url.searchParams.get('ok') === '1' ? '認証を受け取りました。作品は変更していません。' : '認証できませんでした。GUIから再認証してください。'}</p><a href="/">MediaTrackerへ戻る</a></html>`);
      }
      if (req.method === 'GET' && ['/', '/app.js', '/style.css'].includes(url.pathname)) {
        if (url.pathname === '/') res.setHeader('Set-Cookie', `mt_session=${cookie}; HttpOnly; SameSite=Strict; Path=/`);
        const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        const type = name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html';
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
        return res.end(readFileSync(resolve(service.root, 'ui', name), 'utf8'));
      }
      const browserSession = (req.headers.cookie ?? '').split(';').some(s => secureEqual(s.trim(), `mt_session=${cookie}`));
      const cliSession = secureEqual(req.headers['x-media-tracker-session'] as string | undefined, csrf);
      if (req.method === 'GET' && url.pathname === '/api/session' && browserSession) return send(res, 200, { csrf });
      if (!browserSession && !cliSession) return send(res, 403, { error: 'SESSION_REQUIRED' });
      if (req.method === 'GET' && url.pathname === '/api/status') return send(res, 200, service.status());
      if (req.method !== 'POST' || !secureEqual(req.headers['x-csrf-token'] as string | undefined, csrf)) return send(res, 403, { error: 'CSRF_REQUIRED' });
      if (!cliSession && req.headers.origin !== origin) return send(res, 403, { error: 'ORIGIN_REQUIRED' });
      if (!req.headers['content-type']?.startsWith('application/json')) return send(res, 415, { error: 'JSON_REQUIRED' });
      let raw = ''; for await (const chunk of req) { raw += chunk; if (raw.length > 65536) return send(res, 413, { error: 'BODY_TOO_LARGE' }); }
      let body: any; try { body = JSON.parse(raw || '{}'); } catch { return send(res, 400, { error: 'INVALID_JSON' }); }
      let result: unknown;
      switch (url.pathname) {
        case '/api/auth':
          result = await service.exclusive(async () => {
            const authorizeUrl = oauth.authorize();
            if (service.target instanceof AniList) service.target.clearToken();
            return { authorizeUrl };
          }); break;
        case '/api/fetch': result = await service.fetch(body); break;
        case '/api/preferences': result = await service.preferences(body); break;
        case '/api/cancel': service.cancel(); result = { cancelled: true }; break;
        case '/api/shutdown':
          service.cancel(); send(res, 200, { stopping: true }); server.close(); return;
        case '/api/plan': case '/api/retry': result = await service.plan(); break;
        case '/api/apply': result = await service.apply(body); break;
        case '/api/search': result = await service.search(body); break;
        case '/api/list': result = await service.list(); break;
        case '/api/manual': result = await service.manualPlan(body); break;
        case '/api/complete-plan': result = await service.confirmedCompletionPlan(body); break;
        case '/api/resume': result = await service.resume(body); break;
        case '/api/mappings': result = service.mappings(); break;
        case '/api/resolve': result = await service.resolveMappings(body); break;
        case '/api/mapping': result = await service.setMapping(body); break;
        case '/api/export': result = service.exportUnresolved(); break;
        default: return send(res, 404, { error: 'NOT_FOUND' });
      }
      send(res, 200, result);
    } catch (e) {
      send(res, e instanceof SafeError ? 409 : 502, { error: e instanceof SafeError ? e.code : 'OPERATION_FAILED', ...(e instanceof SafeError && e.retryAfterMs ? { retryAfterMs: e.retryAfterMs } : {}) });
    }
  });
  server.requestTimeout = 3600000;
  return { server, csrf };
}
export async function startServer(service: Service): Promise<void> {
  const { server, csrf } = makeServer(service, new OAuth(service.root));
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(53682, '127.0.0.1', ok); });
  const path = resolve(service.root, '.local/session.json');
  writeFileSync(path, JSON.stringify({ origin, csrf, pid: process.pid }));
  console.log(`MediaTracker: ${origin} （AniList書き込み${service.writeEnabled ? '有効・各プレビューの承認必須' : '無効'}）`);
  const stop = () => {
    service.cancel();
    server.close();
  };
  server.once('close', () => {
    if (service.target instanceof AniList) service.target.clearToken();
    try { unlinkSync(path); } catch {}
    service.store.close();
  });
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
