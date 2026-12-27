// Values are compared locally and are never printed, even on failure.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
const secrets = [];
try {
  if (existsSync('.local/anilist-client.json')) {
    const client = JSON.parse(readFileSync('.local/anilist-client.json', 'utf8'));
    if (typeof client.clientSecret === 'string') secrets.push(client.clientSecret);
  }
  if (existsSync('.local/dmmtv')) {
    const text = readFileSync('.local/dmmtv', 'utf8').replace(/^\uFEFF/, '');
    let credentials;
    try { credentials = JSON.parse(text); }
    catch { credentials = Object.fromEntries(text.split(/\r?\n/).map(line => /^\s*(mail|pass)\s*[:=]\s*(.*?)\s*$/.exec(line)).filter(Boolean).map(m => [m[1], m[2].replace(/^(['"])(.*)\1$/, '$2')])); }
    for (const key of ['mail', 'pass']) if (typeof credentials[key] === 'string') secrets.push(credentials[key]);
  }
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  let matches = 0;
  for (const file of files) {
    const contents = readFileSync(file, 'utf8');
    if (secrets.filter(Boolean).some(s => contents.includes(s))) matches++;
    if (/^(?:\.local\/|exports\/)|\.(?:db|sqlite|har|log)$|^\.env(?:$|\.)/i.test(file)) matches++;
  }
  const ignored = execFileSync('git', ['check-ignore', '.local/dmmtv', '.local/anilist-client.json', '.local/tracker.sqlite', '.local/session.json'], { encoding: 'utf8' }).trim().split(/\r?\n/).length === 4;
  console.log(JSON.stringify({ checkedFiles: files.length, sensitiveFileOrSecretMatches: matches, privatePathsIgnored: ignored }));
  if (matches || !ignored) process.exitCode = 1;
} catch { console.error('PRIVACY_CHECK_FAILED_NO_VALUES_LOGGED'); process.exitCode = 1; }
