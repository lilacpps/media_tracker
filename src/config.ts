import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { SafeError } from './core/model.js';
export const origin = 'http://127.0.0.1:53682';
export const callback = `${origin}/oauth/callback`;
export interface Config { cdp: string; scope: string; profileLabel: string; profileConfirmed: boolean; newPrivate: boolean; dmmList: boolean }
export function loadConfig(root: string): Config {
  mkdirSync(resolve(root, '.local'), { recursive: true });
  const path = resolve(root, '.local/config.json');
  const defaults: Config = { cdp: 'http://127.0.0.1:9222', scope: 'dmm-main', profileLabel: 'DMM メインプロフィール', profileConfirmed: false, newPrivate: true, dmmList: false };
  if (!existsSync(path)) writeFileSync(path, JSON.stringify(defaults, null, 2));
  const c = { ...defaults, ...JSON.parse(readFileSync(path, 'utf8')) } as Config;
  const url = new URL(c.cdp);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== '/' || !/^[\w-]{1,80}$/.test(c.scope) || typeof c.profileLabel !== 'string' || typeof c.newPrivate !== 'boolean' || typeof c.dmmList !== 'boolean') throw new SafeError('INVALID_LOCAL_CONFIG');
  return c;
}
export function clientConfig(root: string): { clientId: string; clientSecret: string; redirectUri: string } {
  try {
    const c = JSON.parse(readFileSync(resolve(root, '.local/anilist-client.json'), 'utf8'));
    if (!/^\d+$/.test(c.clientId) || typeof c.clientSecret !== 'string' || c.clientSecret.length < 8 || c.redirectUri !== callback || c.clientName !== 'MediaTracker') throw 0;
    return { clientId: String(c.clientId), clientSecret: c.clientSecret, redirectUri: c.redirectUri };
  } catch { throw new SafeError('CLIENT_CONFIG_REQUIRED'); }
}
