// Windows double-click entry point. Credentials and access tokens are never read.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const origin = 'http://127.0.0.1:53682';
const local = resolve(root, '.local');
const options = new Set(process.argv.slice(2));
const allowWrite = options.has('--allow-write');
class LauncherError extends Error {}

async function currentService() {
  try {
    const session = JSON.parse(readFileSync(resolve(local, 'session.json'), 'utf8'));
    if (session.origin !== origin || typeof session.csrf !== 'string' || !Number.isSafeInteger(session.pid) || session.pid < 1) return null;
    const headers = { 'x-media-tracker-session': session.csrf, 'x-csrf-token': session.csrf };
    const response = await fetch(`${origin}/api/status`, { headers, signal: AbortSignal.timeout(1000) });
    if (!response.ok) return null;
    const status = await response.json();
    if (typeof status.writeEnabled !== 'boolean' || typeof status.busy !== 'boolean' || typeof status.scope !== 'string') return null;
    return { status, headers, pid: session.pid };
  } catch { return null; }
}

async function stopService(service) {
  if (service.status.busy) throw new LauncherError('処理中です。GUIで処理を完了または中止してから、もう一度実行してください。');
  const response = await fetch(`${origin}/api/shutdown`, { method: 'POST', headers: { ...service.headers, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new LauncherError('GUIを終了できませんでした。現在の画面を確認してください。');
  // Wait for the server's exit handler to release its instance lock.
  for (let i = 0; i < 100; i++) {
    try { process.kill(service.pid, 0); }
    catch (e) { if (e.code === 'ESRCH') return; }
    await delay(150);
  }
  throw new LauncherError('GUIの終了待ちがタイムアウトしました。少し待って再実行してください。');
}

async function npm(args) {
  const npmEntry = resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  if (!existsSync(npmEntry)) throw new LauncherError('npmが見つかりません。Node.jsの標準インストーラーでnpmもインストールしてください。');
  await new Promise((ok, fail) => {
    const child = spawn(process.execPath, [npmEntry, ...args], { cwd: root, windowsHide: true, stdio: 'inherit' });
    child.once('error', () => fail(new LauncherError('ビルドツールを起動できませんでした。')));
    child.once('exit', code => code === 0 ? ok() : fail(new LauncherError('セットアップまたはビルドに失敗しました。上の表示を確認してください。')));
  });
}

async function startService() {
  mkdirSync(local, { recursive: true });
  if (!existsSync(resolve(root, 'node_modules/typescript/bin/tsc'))) {
    console.log('初回セットアップ: 開発依存をインストールしています。');
    await npm(['ci', '--cache', resolve(local, 'npm-cache'), '--ignore-scripts', '--no-audit', '--no-fund']);
  }
  console.log('MediaTrackerをビルドしています。');
  await npm(['run', 'build']);
  const stdout = openSync(resolve(local, 'gui.stdout.log'), 'a');
  const stderr = openSync(resolve(local, 'gui.stderr.log'), 'a');
  let child;
  try {
    child = spawn(process.execPath, [resolve(root, 'dist/src/cli.js'), 'gui', ...(allowWrite ? ['--allow-write'] : [])], {
      cwd: root, detached: true, windowsHide: true, stdio: ['ignore', stdout, stderr],
    });
    await new Promise((ok, fail) => { child.once('spawn', ok); child.once('error', () => fail(new LauncherError('GUIサーバーを起動できませんでした。'))); });
    child.unref();
  } finally { closeSync(stdout); closeSync(stderr); }
  for (let i = 0; i < 100; i++) {
    const service = await currentService();
    if (service) {
      if (service.status.writeEnabled !== allowWrite) throw new LauncherError('別のモードのGUIが起動しました。停止後にもう一度実行してください。');
      return;
    }
    await delay(150);
  }
  throw new LauncherError('GUIが起動しませんでした。.local/gui.stderr.logを確認してください。別アプリが53682番ポートを使用していないかも確認してください。');
}

async function openBrowser() {
  await new Promise((ok, fail) => {
    // The URL is fixed; shell interpolation and credential-bearing URLs are unused.
    const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', origin], { windowsHide: true, detached: true, stdio: 'ignore' });
    child.once('error', () => fail(new LauncherError(`ブラウザを開けませんでした。${origin} を手動で開いてください。`)));
    child.once('spawn', () => { child.unref(); ok(); });
  });
}

async function main() {
  if ([...options].some(x => !['--allow-write', '--stop', '--no-browser'].includes(x)) || options.has('--stop') && allowWrite) throw new LauncherError('起動オプションが正しくありません。');
  if (!/^v26\.13\./.test(process.version)) throw new LauncherError('Node.js 26.13.xが必要です。READMEのセットアップを確認してください。');
  const service = await currentService();
  if (options.has('--stop')) {
    if (service) await stopService(service);
    console.log(service ? 'MediaTrackerを終了しました。' : 'MediaTrackerは起動していません。'); return;
  }
  if (service && service.status.writeEnabled !== allowWrite) {
    console.log('起動モードを切り替えています。切り替え後はAniListを再認証してください。');
    await stopService(service); await startService();
  } else if (!service) await startService();
  else console.log('起動済みのMediaTrackerを使用します。');
  console.log(`${origin} / ${allowWrite ? '同期・登録用（適用時に確認が必要）' : 'プレビュー用（書き込み無効）'}`);
  if (!options.has('--no-browser')) await openBrowser();
}

main().catch(e => { console.error(e instanceof LauncherError ? e.message : 'GUIの起動・終了に失敗しました。READMEの手順を確認してください。'); process.exitCode = 1; });
