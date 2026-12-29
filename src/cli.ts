import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig, origin } from './config.js';
import { SafeError } from './core/model.js';
import { Service } from './core/service.js';
import { importAccepted } from './core/mapping.js';
import { Store, acquireLock } from './storage/store.js';
import { AniList } from './targets/anilist/index.js';
import { startServer } from './server.js';

const args = process.argv.slice(2), command = args.shift() ?? 'help', root = process.cwd();
const flag = (s: string): boolean => args.includes(s);
const option = (s: string): string | undefined => { const i = args.indexOf(s); return i >= 0 ? args[i+1] : undefined; };
function help(): void {
  console.log(`MediaTracker v1
  npm start -- gui [--allow-write]    起動（既定はAniList書き込み無効）
  npm start -- auth [--open]          既存クライアントで認証（--openは同じCDPへ開く）
  npm start -- fetch --confirm-profile [--full] [--limit 100] [--max-ms 300000] [--fast]
  npm start -- plan                   最新リストからプレビューを生成
  npm start -- apply --plan ID --select 123,456 --confirm "APPLY ID" [--allow-partial]
  npm start -- retry                  成否不明を読み戻して再プレビュー（書き込みなし）
  npm start -- list | mappings | status | cancel | export | stop
  npm start -- resolve                作品名をAniList公開検索へ送り、自動名寄せ
  npm start -- search --query "作品名" [--season ID] [--force]
  npm start -- manual --file .local/manual.json
  npm start -- mapping --file .local/mapping.json
  npm start -- resume --media 123 --confirm-resume
  --out .local/preview.json          結果をGit管理外へ保存
秘密情報・トークンを引数に指定しないでください。GUIとCLIは同じ起動プロセスを利用します。`);
}
async function main(): Promise<void> {
  if (command === 'help') { help(); return; }
  if (command === 'gui') {
    const config = loadConfig(root);
    const release = acquireLock(resolve(root, '.local/instance.lock'));
    process.on('exit', () => { try { release(); } catch {} });
    const store = new Store(resolve(root, '.local/tracker.sqlite'));
    importAccepted(store, root, config.scope);
    await startServer(new Service(store, config, new AniList(), root, flag('--allow-write')));
    return;
  }
  let session: any;
  try { session = JSON.parse(readFileSync(resolve(root, '.local/session.json'), 'utf8')); } catch { throw new SafeError('START_GUI_FIRST'); }
  if (session.origin !== origin || typeof session.csrf !== 'string') throw new SafeError('INVALID_LOCAL_SESSION');
  let action = command === 'stop' ? 'shutdown' : command, body: any = {};
  if (command === 'fetch') body = { full: flag('--full'), fast: flag('--fast'), confirmProfile: flag('--confirm-profile'), limit: option('--limit') === undefined ? 100 : Number(option('--limit')), maxMs: option('--max-ms') === undefined ? 300000 : Number(option('--max-ms')) };
  if (command === 'apply') body = { planId: option('--plan'), selected: (option('--select') ?? '').split(',').filter(Boolean).map(Number), confirm: option('--confirm'), allowPartial: flag('--allow-partial') };
  if (command === 'search') body = { query: option('--query'), seasonId: option('--season'), force: flag('--force') };
  if (command === 'resume') body = { mediaId: Number(option('--media')), confirm: flag('--confirm-resume') };
  if (command === 'resolve') body = { confirm: true };
  if (['manual','mapping'].includes(command)) {
    const file = option('--file'); if (!file) throw new SafeError('JSON_FILE_REQUIRED');
    body = JSON.parse(readFileSync(resolve(root, file), 'utf8'));
  }
  if (!['auth','fetch','plan','apply','retry','list','mappings','mapping','manual','search','resume','resolve','export','status','cancel','shutdown'].includes(action)) throw new SafeError('UNKNOWN_COMMAND');
  let response: Response;
  try { response = await fetch(`${origin}/api/${action}`, { method: command === 'status' ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'x-media-tracker-session': session.csrf, 'x-csrf-token': session.csrf }, ...(command !== 'status' ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(3700000) }); }
  catch { throw new SafeError('LOCAL_SERVICE_UNAVAILABLE'); }
  const result: any = await response.json();
  if (!response.ok) throw new SafeError(result.error ?? 'LOCAL_REQUEST_FAILED', result.retryAfterMs);
  if (command === 'auth' && flag('--open')) {
    const c = loadConfig(root), u = new URL(result.authorizeUrl);
    if (u.origin !== 'https://anilist.co' || u.pathname !== '/api/v2/oauth/authorize') throw new SafeError('INVALID_AUTHORIZATION_URL');
    const opened = await fetch(`${c.cdp}/json/new?${encodeURIComponent(u.href)}`, { method: 'PUT', signal: AbortSignal.timeout(5000) });
    if (!opened.ok) throw new SafeError('AUTHORIZATION_TAB_OPEN_FAILED');
    console.log('既存CDPのChromeへ認証タブを開きました。認証後にstatusで確認してください。'); return;
  }
  const output = option('--out');
  if (output) {
    const path = resolve(root, output), local = resolve(root, '.local');
    if (!path.startsWith(local + '\\') && !path.startsWith(local + '/')) throw new SafeError('EXPORT_MUST_BE_IN_LOCAL');
    writeFileSync(path, JSON.stringify(result, null, 2)); console.log('結果を.local配下へ保存しました。');
  } else console.log(JSON.stringify(result, null, 2));
}
main().catch(e => { console.error(e instanceof SafeError ? `${e.code}${e.retryAfterMs ? ` (retry after ${Math.ceil(e.retryAfterMs / 1000)}s)` : ''}` : 'COMMAND_FAILED'); process.exitCode = 1; });
