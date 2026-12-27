import { randomBytes, timingSafeEqual } from 'node:crypto';
import { callback, clientConfig } from '../../config.js';
import { SafeError } from '../../core/model.js';
export class OAuth {
  private attempt: { state: string; expires: number } | null = null;
  constructor(private root: string, private transport: typeof fetch = fetch) {}
  authorize(): string {
    const c = clientConfig(this.root);
    this.attempt = { state: randomBytes(32).toString('hex'), expires: Date.now() + 300000 };
    const url = new URL('https://anilist.co/api/v2/oauth/authorize');
    url.search = new URLSearchParams({ client_id: c.clientId, redirect_uri: callback, response_type: 'code', state: this.attempt.state }).toString();
    return url.href;
  }
  async receive(state: string | null, code: string | null): Promise<string> {
    const a = this.attempt;
    if (!a || a.expires < Date.now() || !state || state.length !== a.state.length || !timingSafeEqual(Buffer.from(state), Buffer.from(a.state)) || !code) throw new SafeError('OAUTH_STATE_INVALID');
    // Consume before any asynchronous work, including failed exchanges.
    this.attempt = null;
    const c = clientConfig(this.root);
    let r: Response;
    try { r = await this.transport('https://anilist.co/api/v2/oauth/token', { method: 'POST', signal: AbortSignal.timeout(20000), headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code', client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: callback, code }) }); }
    catch { throw new SafeError('OAUTH_EXCHANGE_FAILED'); }
    let b: any; try { b = await r.json(); } catch { throw new SafeError('OAUTH_EXCHANGE_FAILED'); }
    if (!r.ok || typeof b.access_token !== 'string') throw new SafeError('OAUTH_EXCHANGE_FAILED');
    return b.access_token;
  }
}
