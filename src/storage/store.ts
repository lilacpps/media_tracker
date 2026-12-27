import { DatabaseSync } from 'node:sqlite';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SafeError, type Episode, type HistoryRow, type Mapping, type Plan, type SyncState } from '../core/model.js';

// All payloads below are allowlisted domain objects, never raw transport responses.
export class Store {
  db: DatabaseSync;
  constructor(public path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    const version = this.db.prepare('PRAGMA user_version').get()?.user_version as number;
    if (version > 1) { this.db.close(); throw new SafeError('DATABASE_VERSION_UNSUPPORTED'); }
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS run(id TEXT PRIMARY KEY,scope TEXT NOT NULL,status TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_history(scope TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,id));
      CREATE TABLE IF NOT EXISTS source_episode(scope TEXT NOT NULL,season TEXT NOT NULL,content TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,season,content));
      CREATE TABLE IF NOT EXISTS mapping(scope TEXT NOT NULL,season TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,season));
      CREATE TABLE IF NOT EXISTS mapping_audit(id INTEGER PRIMARY KEY,scope TEXT NOT NULL,season TEXT NOT NULL,old TEXT,new TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_state(user INTEGER NOT NULL,media INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(user,media));
      CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY,user INTEGER NOT NULL,media INTEGER NOT NULL,status TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plan(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
      PRAGMA user_version=1;`);
    // A stopped process cannot certify a run as a delta boundary.
    this.db.prepare("UPDATE run SET status='interrupted' WHERE status='running'").run();
    for (const row of this.db.prepare("SELECT key,value FROM meta WHERE key LIKE 'latestRun:%'").all()) {
      const value = JSON.parse(row.value as string);
      if (value.status === 'running') this.set(row.key as string, { ...value, status: 'interrupted', partial: true, error: 'PROCESS_INTERRUPTED' });
    }
  }
  close(): void { this.db.close(); }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  get<T>(key: string, fallback: T): T {
    const r = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
    return r ? JSON.parse(r.value as string) as T : fallback;
  }
  set(key: string, value: unknown): void { this.db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key, JSON.stringify(value)); }
  get revision(): number { return this.get('revision', 0); }
  bump(): void { this.set('revision', this.revision + 1); }
  baseline(scope: string): HistoryRow[] { return this.get(`baseline:${scope}`, []); }
  saveRows(scope: string, run: string, rows: HistoryRow[]): void {
    this.transaction(() => {
      for (const r of rows) {
        this.db.prepare('INSERT OR REPLACE INTO source_history VALUES (?,?,?)').run(scope, r.id, JSON.stringify(r));
        const found = this.db.prepare('SELECT payload FROM source_episode WHERE scope=? AND season=? AND content=?').get(scope, r.seasonId, r.contentId);
        const old = found ? JSON.parse(found.payload as string) as Episode : null;
        const everCompleted = !!old?.everCompleted || r.completion === 'complete';
        const generation = !old?.everCompleted && everCompleted ? this.revision + 1 : old?.generation ?? 0;
        const ep: Episode = { ...r, everCompleted, generation, lastRun: run };
        this.db.prepare('INSERT OR REPLACE INTO source_episode VALUES (?,?,?,?)').run(scope, r.seasonId, r.contentId, JSON.stringify(ep));
      }
      this.bump();
    });
  }
  episodes(scope: string): Episode[] { return this.db.prepare('SELECT payload FROM source_episode WHERE scope=?').all(scope).map(r => JSON.parse(r.payload as string)); }
  mappings(scope: string): Mapping[] { return this.db.prepare('SELECT payload FROM mapping WHERE scope=?').all(scope).map(r => JSON.parse(r.payload as string)); }
  putMapping(m: Mapping, initial = false): boolean {
    const old = this.db.prepare('SELECT payload FROM mapping WHERE scope=? AND season=?').get(m.scope, m.seasonId);
    if (initial && old) return false;
    this.transaction(() => {
      this.db.prepare('INSERT INTO mapping_audit(scope,season,old,new) VALUES (?,?,?,?)').run(m.scope, m.seasonId, old?.payload as string ?? null, JSON.stringify(m));
      this.db.prepare('INSERT OR REPLACE INTO mapping VALUES (?,?,?)').run(m.scope, m.seasonId, JSON.stringify(m));
      this.bump();
    }); return true;
  }
  state(user: number, media: number): SyncState | null {
    const r = this.db.prepare('SELECT payload FROM sync_state WHERE user=? AND media=?').get(user, media);
    return r ? JSON.parse(r.payload as string) : null;
  }
  states(user: number): { media: number; state: SyncState }[] {
    return this.db.prepare('SELECT media,payload FROM sync_state WHERE user=?').all(user).map(r => ({ media: r.media as number, state: JSON.parse(r.payload as string) }));
  }
  putState(user: number, media: number, state: SyncState): void {
    this.db.prepare('INSERT OR REPLACE INTO sync_state VALUES (?,?,?)').run(user, media, JSON.stringify(state));
  }
  savePlan(plan: Plan): void { this.db.prepare('INSERT INTO plan VALUES (?,?)').run(plan.id, JSON.stringify(plan)); }
  plan(id: string): Plan {
    const r = this.db.prepare('SELECT payload FROM plan WHERE id=?').get(id);
    if (!r) throw new SafeError('PLAN_NOT_FOUND');
    return JSON.parse(r.payload as string);
  }
  intent(user: number, media: number, payload: unknown): string {
    const id = randomUUID();
    this.db.prepare("INSERT INTO pending VALUES (?,?,?,'uncertain',?)").run(id, user, media, JSON.stringify(payload)); return id;
  }
  pending(user: number): { id: string; media: number; status: string; payload: any }[] {
    return this.db.prepare("SELECT * FROM pending WHERE user=? AND status!='verified' AND status!='superseded'").all(user).map(r => ({ id: r.id as string, media: r.media as number, status: r.status as string, payload: JSON.parse(r.payload as string) }));
  }
  finishIntent(id: string, status: string): void { this.db.prepare('UPDATE pending SET status=? WHERE id=?').run(status, id); }
  saveRun(scope: string, id: string, status: string, data: unknown): void {
    this.db.prepare('INSERT OR REPLACE INTO run VALUES (?,?,?,?)').run(id, scope, status, JSON.stringify(data));
    this.set(`latestRun:${scope}`, { id, status, ...data as object });
  }
  latestRun(scope: string): any { return this.get(`latestRun:${scope}`, null); }
}

export function acquireLock(path: string): () => void {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    let pid: number;
    try { pid = Number(readFileSync(path, 'utf8')); process.kill(pid, 0); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') unlinkSync(path);
      else throw new SafeError('ANOTHER_INSTANCE_OR_LOCK_REQUIRES_REVIEW');
    }
    if (existsSync(path)) throw new SafeError('ANOTHER_INSTANCE_RUNNING');
  }
  let fd: number;
  try { fd = openSync(path, 'wx'); } catch { throw new SafeError('ANOTHER_INSTANCE_RUNNING'); }
  writeFileSync(fd, String(process.pid));
  return () => { closeSync(fd); unlinkSync(path); };
}
