import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import type { Config } from '../config.js';
import { Store } from '../storage/store.js';
import { connectDmm, fetchHistory } from '../sources/dmm_tv/index.js';
import { AniList } from '../targets/anilist/index.js';
import { SafeError, positiveId, statuses, type Entry, type FuzzyDate, type Mapping, type Patch, type Plan, type PlanItem, type Target, type Viewer } from './model.js';
import { mappedEvidence, rankCandidates, validateRule } from './mapping.js';
import { automaticPlan, changedPatch, concurrentChange, detectManual, patchMatches } from './planner.js';

export class Service {
  private busy = false;
  private controller: AbortController | null = null;
  progress: unknown = null;
  private searches = new Map<string, unknown>();
  constructor(public store: Store, public config: Config, public target: Target, public root: string, public writeEnabled = false) {}
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw new SafeError('OPERATION_IN_PROGRESS');
    this.busy = true; try { return await fn(); } finally { this.busy = false; }
  }
  status(): unknown { return { busy: this.busy, progress: this.progress, authenticated: this.target instanceof AniList ? this.target.authenticated : true, mutationCount: this.target instanceof AniList ? this.target.mutationCount : null, writeEnabled: this.writeEnabled, scope: this.config.scope, cdp: this.config.cdp, profileLabel: this.config.profileLabel, dmmList: this.config.dmmList, newPrivate: this.config.newPrivate, latestRun: this.store.latestRun(this.config.scope), revision: this.store.revision }; }
  async preferences(body: any): Promise<unknown> {
    return this.exclusive(async () => {
      if (body.confirm !== true || typeof body.dmmList !== 'boolean' || typeof body.newPrivate !== 'boolean') throw new SafeError('INVALID_PREFERENCES');
      this.config.dmmList = body.dmmList; this.config.newPrivate = body.newPrivate;
      writeFileSync(resolve(this.root, '.local/config.json'), JSON.stringify(this.config, null, 2));
      this.store.bump(); return { saved: true, note: '既存の公開設定は変更しません。DMM TV未作成時は公式設定から作成してください。' };
    });
  }
  cancel(): void { this.controller?.abort(); }
  async fetch(options: any): Promise<unknown> {
    return this.exclusive(async () => {
      // The private query provides no stable, documented profile identity. Require
      // the human to check the fixed scope on every read, rather than silently mix it.
      if (options.confirmProfile !== true) throw new SafeError('DMM_PROFILE_CONFIRMATION_REQUIRED');
      const retryAt = this.store.get(`dmmRetryAt:${this.config.scope}`, 0);
      if (retryAt > Date.now()) throw new SafeError('DMM_RATE_LIMITED', retryAt - Date.now());
      this.controller = new AbortController();
      try {
        const source = await connectDmm({ ...this.config, profileConfirmed: true }, this.controller.signal, this.root);
        return await fetchHistory(this.store, this.config.scope, source, { full: options.full === true, fast: options.fast === true, limit: options.limit, maxMs: options.maxMs, signal: this.controller.signal, onProgress: p => { this.progress = p; } });
      } catch (e) {
        const id = randomUUID();
        this.store.saveRun(this.config.scope, id, 'failed', { count: 0, partial: true, error: e instanceof SafeError ? e.code : 'DMM_CONNECT_FAILED' });
        throw e;
      } finally { this.controller = null; }
    });
  }
  private observe(user: number, id: number, entry: Entry | null): void {
    const old = this.store.state(user, id);
    const hold = detectManual(old, entry);
    if (hold !== (old?.hold ?? null)) this.store.bump();
    this.store.putState(user, id, { ...old, before: entry, hold, generation: old?.generation ?? 0 });
  }
  private async reconcile(viewer: Viewer): Promise<void> {
    for (const pending of this.store.pending(viewer.id)) {
      if (pending.status === 'review') continue;
      const now = await this.target.media(pending.media);
      const { patch, before, generation, manual } = pending.payload;
      if (patchMatches(now.entry, patch)) {
        const old = this.store.state(viewer.id, pending.media);
        this.store.putState(viewer.id, pending.media, { before: now.entry, hold: manual ? '手動操作の結果を保護' : old?.hold ?? null, generation, lastPatch: patch });
        this.store.finishIntent(pending.id, 'verified');
      } else {
        // A read has resolved the remote's current state, but an ambiguous write
        // still needs a fresh, explicitly approved plan. Never replay its payload.
        this.observe(viewer.id, pending.media, now.entry);
        const state = this.store.state(viewer.id, pending.media)!;
        state.hold = concurrentChange(before, now.entry, patch) ? '成否不明の書き込み後に外部変更: 再確認が必要' : '未確認書き込み: 読み戻し済み・再プレビューと明示解除が必要';
        this.store.putState(viewer.id, pending.media, state);
        this.store.finishIntent(pending.id, 'review');
      }
      this.store.bump();
    }
  }
  private async refresh(): Promise<{ viewer: Viewer; list: Awaited<ReturnType<Target['list']>> }> {
    const viewer = await this.target.viewer();
    await this.reconcile(viewer);
    const list = await this.target.list(viewer.id);
    const byId = new Map(list.map(x => [x.media.id, x.entry]));
    // This only runs after a complete, successful collection read. A failed read
    // cannot turn previously existing entries into apparent deletions.
    for (const { media } of this.store.states(viewer.id)) this.observe(viewer.id, media, byId.get(media) ?? null);
    for (const x of list) this.observe(viewer.id, x.media.id, x.entry);
    return { viewer, list };
  }
  async list(): Promise<unknown> {
    return this.exclusive(async () => { const { viewer, list } = await this.refresh(); return { viewer, list, holds: this.store.states(viewer.id).filter(x => x.state.hold), pending: this.store.pending(viewer.id).map(p => ({ id: p.id, media: p.media, status: p.status })) }; });
  }
  private makePlan(viewer: Viewer, items: PlanItem[], unresolved: string[], manual = false): Plan {
    const run = this.store.latestRun(this.config.scope);
    const plan: Plan = { id: randomUUID(), userId: viewer.id, accountName: viewer.name, revision: this.store.revision, createdAt: Date.now(), sourceRun: manual ? null : run?.id ?? null,
      partial: manual ? false : !run || !['end','matched'].includes(run.status), items, unresolved,
      warning: '適用直前に本人・現在値を再取得します。AniListに原子的な比較更新がないため、再取得と書き込みの間の短い競合窓は残ります。履歴のカーソル日付は開始日・完了日に転記しません。' };
    this.store.savePlan(plan); return plan;
  }
  async plan(): Promise<Plan> {
    return this.exclusive(async () => {
      const { viewer, list } = await this.refresh();
      const episodes = this.store.episodes(this.config.scope), mappings = this.store.mappings(this.config.scope);
      const items: PlanItem[] = [], unresolved: string[] = [];
      const mapped = new Set(mappings.map(m => m.seasonId));
      for (const e of episodes) if (!mapped.has(e.seasonId)) unresolved.push(`${e.title} / ${e.season}: 対応未確認`);
      for (const m of mappings) {
        const eps = episodes.filter(e => e.seasonId === m.seasonId);
        if (!eps.length || m.state === 'excluded') continue;
        if (m.state !== 'accepted' || !m.mediaId) { unresolved.push(`${m.title}: 名寄せ保留`); continue; }
        if (mappings.some(x => x.seasonId !== m.seasonId && x.state === 'accepted' && x.mediaId === m.mediaId)) { unresolved.push(`${m.title}: 複数シーズンの統合は未確認`); continue; }
        try {
          const existing = list.find(x => x.media.id === m.mediaId);
          const data = existing ?? await this.target.media(m.mediaId);
          this.observe(viewer.id, m.mediaId, data.entry);
          const evidence = mappedEvidence(eps, m, data.media);
          const item = automaticPlan(data.media, data.entry, evidence.completed, evidence.generation, this.store.state(viewer.id, m.mediaId)?.hold ?? null,
            { newPrivate: this.config.newPrivate, addDmmList: this.config.dmmList, listAvailable: viewer.customLists.includes('DMM TV') });
          if (evidence.problems.length) { item.blocked = true; item.patch = {}; item.reasons.push(...evidence.problems); }
          const prior = this.store.state(viewer.id, m.mediaId);
          if (prior?.generation === -1) { item.reuseEvidence = true; item.reasons.push('明示解除: 保存済みの過去の完了証拠を再利用して再計算'); }
          items.push(item);
        } catch (e) {
          if (e instanceof SafeError && ['AUTH_REQUIRED', 'ANILIST_RATE_LIMITED'].includes(e.code)) throw e;
          unresolved.push(`${m.title}: 対象メタデータの読み取り失敗。書き込み保留`);
        }
      }
      return this.makePlan(viewer, items, [...new Set(unresolved)]);
    });
  }
  async manualPlan(body: any): Promise<Plan> {
    return this.exclusive(async () => {
      const viewer = await this.target.viewer();
      await this.reconcile(viewer);
      const id = parseMediaId(body.mediaId);
      const { media, entry } = await this.target.media(id);
      this.observe(viewer.id, id, entry);
      const desired: Patch = {};
      if (!Number.isSafeInteger(body.progress) || body.progress < 0 || body.progress > 10000 || media.episodes !== null && body.progress > media.episodes) throw new SafeError('INVALID_MANUAL_PROGRESS');
      if (!statuses.includes(body.status)) throw new SafeError('INVALID_STATUS');
      desired.progress = body.progress; desired.status = body.status;
      if (!entry) desired.private = this.config.newPrivate;
      if (body.customLists !== undefined) {
        if (!Array.isArray(body.customLists) || body.customLists.some((s: any) => typeof s !== 'string' || !viewer.customLists.includes(s))) throw new SafeError('CUSTOM_LIST_NOT_CONFIGURED');
        desired.customLists = [...new Set([...(entry?.customLists ?? []), ...body.customLists as string[]])].sort();
      }
      for (const field of ['startedAt', 'completedAt'] as const) if (body[field]) desired[field] = parseDate(body[field]);
      if (body.score !== undefined) {
        if (!Number.isFinite(body.score) || body.score < 0 || body.score > 100) throw new SafeError('INVALID_SCORE');
        desired.score = body.score;
      }
      const patch = changedPatch(entry, desired);
      const reasons = ['明示的な手動入力。DMM履歴なしでも登録・訂正可能'];
      if (entry && (body.progress < entry.progress || body.status !== entry.status)) reasons.push('進捗減少・状態変更後は手動優先として同期を保留');
      if (this.store.state(viewer.id, id)?.hold) reasons.push('手動優先の作品: この手動プレビューで今回のみ明示適用。自動同期の保留は継続');
      return this.makePlan(viewer, [{ media, before: entry, patch, blocked: false, reasons, generation: 0, manual: true }], [], true);
    });
  }
  async apply(body: any): Promise<unknown> {
    return this.exclusive(async () => {
      if (!this.writeEnabled) throw new SafeError('WRITE_DISABLED');
      const plan = this.store.plan(body.planId);
      if (body.confirm !== `APPLY ${plan.id}`) throw new SafeError('EXPLICIT_CONFIRMATION_REQUIRED');
      if (!Array.isArray(body.selected) || !body.selected.length || body.selected.some((id: any) => !Number.isInteger(id))) throw new SafeError('SELECT_ITEMS_EXPLICITLY');
      if (plan.revision !== this.store.revision || Date.now() - plan.createdAt > 1800000) throw new SafeError('STALE_PLAN_REPREVIEW_REQUIRED');
      if (plan.partial && body.allowPartial !== true) throw new SafeError('PARTIAL_FETCH_EXPLICIT_SELECTION_REQUIRED');
      const viewer = await this.target.viewer();
      if (viewer.id !== plan.userId) throw new SafeError('ACCOUNT_CHANGED_REPREVIEW_REQUIRED');
      const selected = [...new Set<number>(body.selected)].map(id => {
        const item = plan.items.find(x => x.media.id === id);
        if (!item || item.blocked) throw new SafeError('INVALID_OR_BLOCKED_SELECTION'); return item;
      });
      const results: any[] = [];
      // Preflight every selected entry before writing anything, avoiding a half-batch
      // where another selected entry was already known to be stale.
      for (const item of selected) {
        const current = await this.target.media(item.media.id);
        if (concurrentChange(item.before, current.entry, item.patch) || current.media.episodes !== item.media.episodes || current.media.status !== item.media.status) {
          this.observe(viewer.id, item.media.id, current.entry); this.store.bump(); throw new SafeError('REMOTE_CHANGED_REPREVIEW_REQUIRED');
        }
        if (!item.manual && this.store.state(viewer.id, item.media.id)?.hold) throw new SafeError('MANUAL_HOLD_REPREVIEW_REQUIRED');
      }
      for (const item of selected) {
        if (!Object.keys(item.patch).length) { results.push({ mediaId: item.media.id, status: 'noop' }); continue; }
        let intent: string | null = null;
        try {
          // Check again immediately before each mutation, after other batch entries.
          const currentViewer = await this.target.viewer();
          if (currentViewer.id !== plan.userId) throw new SafeError('ACCOUNT_CHANGED_REPREVIEW_REQUIRED');
          const current = await this.target.media(item.media.id);
          if (concurrentChange(item.before, current.entry, item.patch)) { this.observe(viewer.id, item.media.id, current.entry); throw new SafeError('REMOTE_CHANGED_REPREVIEW_REQUIRED'); }
          intent = this.store.intent(viewer.id, item.media.id, { before: current.entry, patch: item.patch, generation: item.generation, manual: item.manual, planId: plan.id });
          await this.target.patch(item.media.id, current.entry, item.patch);
          const after = await this.target.media(item.media.id);
          if (!patchMatches(after.entry, item.patch)) throw new SafeError('READBACK_MISMATCH');
          this.recordVerified(viewer.id, item, after.entry, intent);
          results.push({ mediaId: item.media.id, status: 'verified' });
        } catch (e) {
          const code = e instanceof SafeError ? e.code : 'WRITE_UNCERTAIN';
          let verified = false;
          if (intent && !['AUTH_REQUIRED','ANILIST_RATE_LIMITED'].includes(code)) {
            try {
              const after = await this.target.media(item.media.id);
              if (patchMatches(after.entry, item.patch)) { this.recordVerified(viewer.id, item, after.entry, intent); verified = true; }
            } catch { /* Persistent intent is intentionally retained. */ }
          }
          results.push({ mediaId: item.media.id, status: verified ? 'verified-after-readback' : intent ? 'uncertain' : 'failed', error: verified ? null : code });
          if (['AUTH_REQUIRED','ANILIST_RATE_LIMITED','ACCOUNT_CHANGED_REPREVIEW_REQUIRED'].includes(code)) break;
        }
      }
      // A plan is single-use even after partial failure. retry always reads and plans.
      this.store.bump();
      return { planId: plan.id, results, retry: 'retry は読み戻しと新しいプレビューのみ。古いpatchの自動再送はしません。' };
    });
  }
  private recordVerified(user: number, item: PlanItem, after: Entry | null, intent: string): void {
    this.store.transaction(() => {
      const old = this.store.state(user, item.media.id);
      const correction = item.manual && item.before && (after!.progress < item.before.progress || after!.status !== item.before.status);
      this.store.putState(user, item.media.id, { before: after, hold: correction ? 'ツールからの手動訂正を保護' : old?.hold ?? null, generation: item.generation, lastPatch: item.patch });
      this.store.finishIntent(intent, 'verified');
    });
  }
  async resume(body: any): Promise<unknown> {
    return this.exclusive(async () => {
      if (body.confirm !== true) throw new SafeError('EXPLICIT_CONFIRMATION_REQUIRED');
      const viewer = await this.target.viewer(), id = positiveId(body.mediaId);
      const now = await this.target.media(id);
      this.store.putState(viewer.id, id, { before: now.entry, hold: null, generation: -1 });
      for (const p of this.store.pending(viewer.id).filter(x => x.media === id)) this.store.finishIntent(p.id, 'superseded');
      this.store.bump();
      return { resumed: id, next: '必ず再プレビュー。過去の完了証拠を再利用する差分を確認してから明示適用してください。' };
    });
  }
  mappings(): unknown {
    const eps = this.store.episodes(this.config.scope);
    const mappings = this.store.mappings(this.config.scope);
    const seasons = [...new Set(eps.map(e => e.seasonId))].map(id => {
      const rows = eps.filter(e => e.seasonId === id);
      return { seasonId: id, title: rows[0]!.title, season: rows[0]!.season, episodes: rows.map(e => ({ label: e.label, number: e.episode, completed: e.everCompleted })), mapping: mappings.find(m => m.seasonId === id) ?? null };
    });
    return { mappings, seasons, history: this.store.db.prepare('SELECT scope,season,old,new FROM mapping_audit ORDER BY id DESC LIMIT 50').all() };
  }
  async setMapping(body: any): Promise<unknown> {
    return this.exclusive(async () => {
      if (body.confirm !== true || typeof body.seasonId !== 'string' || !body.seasonId || body.seasonId.length > 200 || !['accepted','held','excluded'].includes(body.state)) throw new SafeError('INVALID_MAPPING_CONFIRMATION');
      const mediaId = body.state === 'accepted' ? parseMediaId(body.mediaId) : null;
      const rule = validateRule(body.rule ?? { kind: 'identity' });
      if (mediaId) await this.target.media(mediaId);
      const old = this.store.mappings(this.config.scope).find(m => m.seasonId === body.seasonId);
      let previousTarget: unknown = null;
      if (old?.mediaId && old.mediaId !== mediaId) {
        const viewer = await this.target.viewer();
        previousTarget = { mediaId: old.mediaId, lastObserved: this.store.state(viewer.id, old.mediaId)?.before ?? null,
          lastVerifiedPatch: this.store.state(viewer.id, old.mediaId)?.lastPatch ?? null };
      }
      const title = this.store.episodes(this.config.scope).find(e => e.seasonId === body.seasonId)?.season ?? old?.title ?? body.seasonId;
      const mapping: Mapping = { source: 'dmm_tv', target: 'anilist', scope: this.config.scope, seasonId: body.seasonId, mediaId, rule, state: body.state, title, reason: String(body.reason ?? '画面/CLIから明示確認') };
      this.store.putMapping(mapping);
      return { mapping, previous: old ?? null, previousTarget, warning: old?.mediaId && old.mediaId !== mediaId ? '旧対象のAniList進捗は戻していません。表示された旧対象・既反映値を確認し、必要な訂正は手動プレビューから行ってください。' : null };
    });
  }
  async search(body: any): Promise<unknown> {
    return this.exclusive(async () => {
      const query = String(body.query ?? '').trim(), cacheKey = `${body.seasonId ?? ''}:${query}`;
      if (!body.force && this.searches.has(cacheKey)) return this.searches.get(cacheKey);
      const eps = this.store.episodes(this.config.scope).filter(e => e.seasonId === body.seasonId);
      const queries = [...new Set([query, ...((body.aliases ?? []) as string[]), ...(eps[0]?.title && eps[0].title !== query ? [eps[0].title] : [])])].slice(0, 5);
      const found = new Map<number, any>();
      for (const q of queries) for (const m of await this.target.search(q)) found.set(m.id, m);
      const result = rankCandidates(eps[0]?.title ?? query, eps[0]?.season ?? query, [...found.values()], Math.max(0, ...eps.map(e => e.episode ?? 0)));
      this.searches.set(cacheKey, result); return result;
    });
  }
  exportUnresolved(): unknown {
    const data = this.mappings() as any;
    const result = { format: 'media-tracker-mappings-v1', scope: this.config.scope, seasons: data.seasons.filter((x: any) => !x.mapping || x.mapping.state === 'held'), instructions: '公式等の根拠と対応案を記録し、GUI/CLIのmappingで各設定を確認して取り込んでください。' };
    writeFileSync(resolve(this.root, '.local/unresolved.json'), JSON.stringify(result, null, 2)); return { path: '.local/unresolved.json', count: result.seasons.length };
  }
}
export function parseMediaId(value: unknown): number {
  if (typeof value === 'string' && value.startsWith('https://')) {
    const u = new URL(value); if (u.hostname !== 'anilist.co' || !/^\/anime\/(\d+)(?:\/.*)?$/.test(u.pathname)) throw new SafeError('INVALID_ANILIST_URL');
    return positiveId(u.pathname.split('/')[2]);
  }
  return positiveId(value);
}
function parseDate(value: unknown): FuzzyDate {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new SafeError('INVALID_DATE');
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const d = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== month || d.getUTCDate() !== day) throw new SafeError('INVALID_DATE');
  return { year, month, day };
}
