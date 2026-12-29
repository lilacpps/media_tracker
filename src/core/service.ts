import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import type { Config } from '../config.js';
import { Store } from '../storage/store.js';
import { connectDmm, fetchHistory } from '../sources/dmm_tv/index.js';
import { AniList } from '../targets/anilist/index.js';
import { SafeError, positiveId, statuses, type Entry, type FuzzyDate, type Mapping, type Patch, type Plan, type PlanItem, type Target, type Viewer } from './model.js';
import { expandedMappings, firstEpisodeSources, mappedEvidence, mappingCoverage, rankCandidates, sourceEpisodeTotal, validateRule } from './mapping.js';
import { automaticPlan, changedPatch, concurrentChange, detectManual, patchMatches } from './planner.js';
import { dateValue, earliestDate, hasDate } from './dates.js';
import { matchingQueries, proposeMapping, type MatchingSeason, type MappingProposal } from './auto-mapping.js';
import { contextualEpisodeNumber } from './normalize.js';
import { readDmmDetail, type DmmSeasonDetail } from '../sources/dmm_tv/details.js';

export class Service {
  private busy = false;
  private controller: AbortController | null = null;
  progress: Record<string, unknown> | null = null;
  private startedAt = 0;
  private searches = new Map<string, unknown>();
  constructor(public store: Store, public config: Config, public target: Target, public root: string, public writeEnabled = false, private detailReader = readDmmDetail) {}
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw new SafeError('OPERATION_IN_PROGRESS');
    this.busy = true; this.startedAt = Date.now();
    this.progress = {kind:'operation',phase:'処理を実行しています'};
    try { return await fn(); } finally { this.busy = false; this.progress = null; }
  }
  private report(phase: string, details: Record<string, unknown> = {}): void {
    this.progress = {kind:this.progress?.kind ?? 'operation',phase,...details};
  }
  status(): unknown { return { busy: this.busy, progress: this.busy && this.progress ? {...this.progress,elapsedMs:Date.now()-this.startedAt} : null, authenticated: this.target instanceof AniList ? this.target.authenticated : true, mutationCount: this.target instanceof AniList ? this.target.mutationCount : null, writeEnabled: this.writeEnabled, scope: this.config.scope, cdp: this.config.cdp, profileLabel: this.config.profileLabel, dmmList: this.config.dmmList, newPrivate: this.config.newPrivate, latestRun: this.store.latestRun(this.config.scope), revision: this.store.revision }; }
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
      this.progress = {kind:'fetch',phase:'DMMの履歴に接続しています',count:0};
      // The private query provides no stable, documented profile identity. Require
      // the human to check the fixed scope on every read, rather than silently mix it.
      if (options.confirmProfile !== true) throw new SafeError('DMM_PROFILE_CONFIRMATION_REQUIRED');
      const retryAt = this.store.get(`dmmRetryAt:${this.config.scope}`, 0);
      if (retryAt > Date.now()) throw new SafeError('DMM_RATE_LIMITED', retryAt - Date.now());
      this.controller = new AbortController();
      try {
        const source = await connectDmm({ ...this.config, profileConfirmed: true }, this.controller.signal, this.root);
        const dateEpisodes = expandedMappings(this.store.mappings(this.config.scope)).filter(m => m.state === 'accepted' && m.mediaId)
          .flatMap(m => firstEpisodeSources(m).map(episode => ({ seasonId: m.seasonId, episode })));
        const knownEpisodes = this.store.episodes(this.config.scope);
        const dateLabels = expandedMappings(this.store.mappings(this.config.scope)).filter(m => m.state === 'accepted' && m.mediaId).flatMap(m => {
          const first = firstEpisodeSources(m), total = sourceEpisodeTotal(m, m.expectedEpisodes ?? null);
          return knownEpisodes.filter(e => e.seasonId === m.seasonId && first.includes(e.episode ?? contextualEpisodeNumber(e.label, total) ?? -1))
            .map(e => ({ seasonId: e.seasonId, label: e.label }));
        });
        return await fetchHistory(this.store, this.config.scope, source, { full: options.full === true, fast: options.fast === true, dateEpisodes, dateLabels,
          limit: options.limit, maxMs: options.maxMs, signal: this.controller.signal, onProgress: p => { this.progress = {kind:'fetch',phase:'DMMの視聴履歴を取得しています',...p}; } });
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
    const pendingItems = this.store.pending(viewer.id).filter(p=>p.status!=='review');
    for (const [index,pending] of pendingItems.entries()) {
      this.report('前回の登録結果を確認しています',{count:index,total:pendingItems.length});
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
    this.report('AniListのアカウントを確認しています');
    const viewer = await this.target.viewer();
    await this.reconcile(viewer);
    this.report('AniListに登録済みの作品を取得しています');
    const list = await this.target.list(viewer.id);
    const byId = new Map(list.map(x => [x.media.id, x.entry]));
    // This only runs after a complete, successful collection read. A failed read
    // cannot turn previously existing entries into apparent deletions.
    for (const { media } of this.store.states(viewer.id)) this.observe(viewer.id, media, byId.get(media) ?? null);
    for (const x of list) this.observe(viewer.id, x.media.id, x.entry);
    return { viewer, list };
  }
  async list(): Promise<unknown> {
    return this.exclusive(async () => { this.progress={kind:'list'}; const { viewer, list } = await this.refresh(); return { viewer, list, holds: this.store.states(viewer.id).filter(x => x.state.hold), pending: this.store.pending(viewer.id).map(p => ({ id: p.id, media: p.media, status: p.status })) }; });
  }
  private makePlan(viewer: Viewer, items: PlanItem[], unresolved: string[], manual = false): Plan {
    const run = this.store.latestRun(this.config.scope);
    const plan: Plan = { id: randomUUID(), userId: viewer.id, accountName: viewer.name, revision: this.store.revision, createdAt: Date.now(), sourceRun: manual ? null : run?.id ?? null,
      partial: manual ? false : !run || !['end','matched'].includes(run.status), items, unresolved,
      warning: '適用直前に本人・現在値を再取得します。AniListに原子的な比較更新がないため、再取得と書き込みの間の短い競合窓は残ります。開始日が空欄なら第1話の完了済み履歴の日付（日本時間）を採用します。DMMの厳密な完了日時ではありません。完了日は自動転記しません。' };
    this.store.savePlan(plan); return plan;
  }
  async plan(): Promise<Plan> {
    return this.exclusive(async () => {
      this.progress={kind:'plan'};
      const { viewer, list } = await this.refresh();
      const episodes = this.store.episodes(this.config.scope), mappings = this.store.mappings(this.config.scope);
      const items: PlanItem[] = [], unresolved: string[] = [];
      const mapped = new Set(mappings.map(m => m.seasonId));
      for (const e of episodes) if (!mapped.has(e.seasonId)) unresolved.push(`${e.title} / ${e.season}: 対応未確認`);
      const effective = expandedMappings(mappings), groups = new Map<number, Mapping[]>();
      for (const m of effective) {
        const eps = episodes.filter(e => e.seasonId === m.seasonId);
        if (!eps.length || m.state === 'excluded') continue;
        if (m.state !== 'accepted' || !m.mediaId) { unresolved.push(`${m.title}: 名寄せ保留`); continue; }
        const group = groups.get(m.mediaId) ?? []; group.push(m); groups.set(m.mediaId, group);
      }
      for (const [index,[mediaId, group]] of [...groups].entries()) {
        const m = group[0]!;
        this.report('登録内容を確認しています',{count:index,total:groups.size,title:m.title});
        if (group.length > 1 && (!m.mergeKey || group.some(x=>x.mergeKey!==m.mergeKey))) { unresolved.push(`${m.title}: 複数シーズンの統合は未確認`); this.report('登録内容を確認しています',{count:index+1,total:groups.size}); continue; }
        try {
          const existing = list.find(x => x.media.id === mediaId);
          const data = existing ?? await this.target.media(mediaId);
          this.observe(viewer.id, mediaId, data.entry);
          const evidence = group.map(part=>mappedEvidence(episodes.filter(e=>e.seasonId===part.seasonId),part,data.media));
          const completed = new Set(evidence.flatMap(e=>[...e.completed]));
          const observed = new Set(evidence.flatMap(e=>[...e.observed])), incomplete = new Set(evidence.flatMap(e=>[...e.incomplete]));
          const problems = [...evidence.flatMap(e=>e.problems),...group.flatMap(part=>mappingCoverage(episodes.filter(e=>e.seasonId===part.seasonId),mappings.find(x=>x.seasonId===part.seasonId)!))];
          const item = automaticPlan(data.media, data.entry, completed, Math.max(...evidence.map(e=>e.generation)), this.store.state(viewer.id, mediaId)?.hold ?? null,
            { newPrivate: this.config.newPrivate, addDmmList: this.config.dmmList, listAvailable: viewer.customLists.includes('DMM TV'), firstEpisodeCompletedOn: earliestDate(...evidence.map(e=>e.firstEpisodeCompletedOn)), observedEpisodes:observed });
          const remaining = [...observed].filter(n=>!completed.has(n));
          item.evidence={total:data.media.episodes,completed:[...completed].sort((a,b)=>a-b),
            missingHistory:data.media.episodes===null?[]:Array.from({length:data.media.episodes},(_,i)=>i+1).filter(n=>!observed.has(n)),
            incomplete:remaining.filter(n=>incomplete.has(n)).sort((a,b)=>a-b),unknown:remaining.filter(n=>!incomplete.has(n)).sort((a,b)=>a-b)};
          if(item.evidence.incomplete.length)item.reasons.push(`DMMが未完了としている話: ${item.evidence.incomplete.join(', ')}`);
          if(item.evidence.missingHistory.length)item.reasons.push(`取得した履歴に見つからない話: ${item.evidence.missingHistory.join(', ')}`);
          if(item.evidence.unknown.length)item.reasons.push(`DMMの完了状態が不明な話: ${item.evidence.unknown.join(', ')}`);
          if (group.length>1) item.reasons.push(`確認済みの分割配信・別版 ${group.length}件の完了証拠を統合（${m.mergeKey}）`);
          if (problems.length) { item.blocked = true; item.patch = {}; item.reasons.push(...new Set(problems)); }
          const prior = this.store.state(viewer.id, mediaId);
          if (prior?.generation === -1) { item.reuseEvidence = true; item.reasons.push('明示解除: 保存済みの過去の完了証拠を再利用して再計算'); }
          items.push(item);
        } catch (e) {
          if (e instanceof SafeError && ['AUTH_REQUIRED', 'ANILIST_RATE_LIMITED'].includes(e.code)) throw e;
          unresolved.push(`${m.title}: 対象メタデータの読み取り失敗。書き込み保留`);
        }
        this.report('登録内容を確認しています',{count:index+1,total:groups.size});
      }
      this.report('登録内容をまとめています',{count:groups.size,total:groups.size});
      return this.makePlan(viewer, items, [...new Set(unresolved)]);
    });
  }
  async manualPlan(body: any): Promise<Plan> {
    return this.exclusive(async () => {
      this.progress={kind:'manual',phase:'手動入力の登録内容を確認しています'};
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
  async confirmedCompletionPlan(body: any): Promise<Plan> {
    return this.exclusive(async()=>{
      this.progress={kind:'manual',phase:'全話視聴済みの指定で登録内容を確認しています'};
      if(body.confirmWatched!==true || !Array.isArray(body.selected) || !body.selected.length || body.selected.length>200)throw new SafeError('WATCHED_ALL_CONFIRMATION_REQUIRED');
      const original=this.store.plan(body.planId);
      if(original.revision!==this.store.revision)throw new SafeError('STALE_PLAN_REPREVIEW_REQUIRED');
      const viewer=await this.target.viewer();
      if(viewer.id!==original.userId)throw new SafeError('ACCOUNT_CHANGED_REPREVIEW_REQUIRED');
      await this.reconcile(viewer);
      const ids=[...new Set<number>(body.selected.map(positiveId))],items:PlanItem[]=[];
      for(const [index,id] of ids.entries()){
        const previous=original.items.find(i=>i.media.id===id);if(!previous)throw new SafeError('INVALID_COMPLETION_SELECTION');
        this.report('全話視聴済みの登録内容を確認しています',{count:index,total:ids.length,title:previous.media.title.native??previous.media.title.romaji});
        const {media,entry}=await this.target.media(id);
        if(media.episodes===null||media.status!=='FINISHED'||media.episodes!==previous.media.episodes)throw new SafeError('COMPLETION_METADATA_REPREVIEW_REQUIRED');
        this.observe(viewer.id,id,entry);
        const desired:Patch={progress:media.episodes,status:'COMPLETED'};if(!entry)desired.private=this.config.newPrivate;
        if(previous.patch.startedAt&&!hasDate(entry?.startedAt)&&JSON.stringify(previous.before?.completedAt)===JSON.stringify(entry?.completedAt))desired.startedAt=previous.patch.startedAt;
        const reasons=['利用者がDMM TVで全話視聴済みと確認。DMMの現在の再開位置とは別の根拠による手動登録・訂正'];
        if(this.store.state(viewer.id,id)?.hold)reasons.push('手動優先の作品: この確認画面で今回のみ明示適用。自動同期の保留は継続');
        items.push({media,before:entry,patch:changedPatch(entry,desired),blocked:false,reasons,generation:0,manual:true,confirmedComplete:true,evidence:previous.evidence});
      }
      return this.makePlan(viewer,items,[],true);
    });
  }
  async apply(body: any): Promise<unknown> {
    return this.exclusive(async () => {
      this.progress={kind:'apply',phase:'登録前の確認をしています'};
      if (!this.writeEnabled) throw new SafeError('WRITE_DISABLED');
      const plan = this.store.plan(body.planId);
      if (body.confirm !== `APPLY ${plan.id}`) throw new SafeError('EXPLICIT_CONFIRMATION_REQUIRED');
      if (!Array.isArray(body.selected) || !body.selected.length || body.selected.some((id: any) => !Number.isInteger(id))) throw new SafeError('SELECT_ITEMS_EXPLICITLY');
      // Invalidate on changed inputs, not elapsed time. Preflight below still
      // rechecks the account, remote entries and catalogue before any mutation.
      if (plan.revision !== this.store.revision) throw new SafeError('STALE_PLAN_REPREVIEW_REQUIRED');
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
      for (const [index,item] of selected.entries()) {
        this.report('登録前の内容を確認しています',{count:index,total:selected.length,title:item.media.title.native??item.media.title.romaji});
        const current = await this.target.media(item.media.id);
        if (concurrentChange(item.before, current.entry, item.patch) || current.media.episodes !== item.media.episodes || current.media.status !== item.media.status) {
          this.observe(viewer.id, item.media.id, current.entry); this.store.bump(); throw new SafeError('REMOTE_CHANGED_REPREVIEW_REQUIRED');
        }
        if (!item.manual && this.store.state(viewer.id, item.media.id)?.hold) throw new SafeError('MANUAL_HOLD_REPREVIEW_REQUIRED');
      }
      for (const [index,item] of selected.entries()) {
        this.report('AniListへ登録・更新しています',{count:index,total:selected.length,title:item.media.title.native??item.media.title.romaji});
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
          this.report('登録結果を読み戻して確認しています',{count:index,total:selected.length,title:item.media.title.native??item.media.title.romaji});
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
        this.report('AniListへ登録・更新しています',{count:index+1,total:selected.length});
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
      return { seasonId: id, title: rows[0]!.title, season: rows[0]!.season, episodes: rows.map(e => ({ label: e.label, number: e.episode, completed: e.everCompleted, contentId: e.contentId, preview: e.preview })), mapping: mappings.find(m => m.seasonId === id) ?? null };
    });
    return { mappings, seasons, history: this.store.db.prepare('SELECT scope,season,old,new FROM mapping_audit ORDER BY id DESC LIMIT 50').all() };
  }
  async resolveMappings(body: any): Promise<unknown> {
    return this.exclusive(async () => {
      this.progress={kind:'matching',phase:'名寄せする作品を確認しています'};
      if (body.confirm !== true) throw new SafeError('MATCHING_SEARCH_CONSENT_REQUIRED');
      const retryAt = this.store.get(`dmmRetryAt:${this.config.scope}`,0);
      if (retryAt>Date.now()) throw new SafeError('DMM_RATE_LIMITED',retryAt-Date.now());
      const mappings = this.store.mappings(this.config.scope);
      const sources = (this.mappings() as { seasons: MatchingSeason[] }).seasons
        .filter(source => !mappings.some(mapping => mapping.seasonId === source.seasonId));
      const owners = new Map(expandedMappings(mappings).filter(m => m.state === 'accepted' && m.mediaId).map(m => [m.mediaId!, m.seasonId]));
      const resolved: Mapping[] = [], excluded: Mapping[] = [], review: MappingProposal[] = [];
      const errors: { seasonId: string; error: string }[] = [];
      this.controller = new AbortController();
      let cancelled = false;
      try {
        for (let index = 0; index < sources.length; index++) {
          if (this.controller.signal.aborted) { cancelled = true; break; }
          let source = sources[index]!;
          this.progress = { kind: 'matching', phase:'DMMとAniListの作品を照合しています', count: index, total: sources.length, title: source.title, resolved: resolved.length, review: review.length };
          try {
            let detail: DmmSeasonDetail | null = this.store.get<DmmSeasonDetail | null>(`dmmDetail:${source.seasonId}`, null);
            let detailError: string | null = null;
            if (!detail || Date.now()-detail.at>86400000) {
              try {
                const fresh = await this.detailReader(this.config.cdp, source.seasonId, this.controller.signal);
                if (!detail || JSON.stringify({...detail,at:0}) !== JSON.stringify({...fresh,at:0})) this.store.bump();
                detail = fresh; this.store.set(`dmmDetail:${source.seasonId}`, fresh);
              } catch (error) {
                if (error instanceof SafeError && error.code==='DMM_RATE_LIMITED') {
                  this.store.set(`dmmRetryAt:${this.config.scope}`,Date.now()+Math.max(60000,error.retryAfterMs));throw error;
                }
                detailError = error instanceof SafeError ? error.code : 'DMM_DETAIL_UNAVAILABLE'; detail = null;
              }
            }
            if (this.controller.signal.aborted) { cancelled = true; break; }
            if (detail) source = {...source,year:detail.year,isAnime:detail.categories.includes('アニメ'),singleEpisode:detail.type==='SINGLE_EPISODE',
              durationSeconds:detail.episodes.find(e=>!e.preview&&source.episodes.some(row=>row.contentId===e.contentId))?.duration,
              episodes:source.episodes.map(episode=>{
              const info=detail!.episodes.find(e=>e.contentId===episode.contentId);
              return {...episode,number:info?.number??episode.number,preview:info?.preview??episode.preview};
            })};
            const candidates = new Map<number, Awaited<ReturnType<Target['search']>>[number]>();
            let proposal: MappingProposal | undefined;
            if (source.isAnime === false) proposal = proposeMapping(source, []);
            for (const query of proposal?.state === 'excluded' ? [] : matchingQueries(source)) {
              if (this.controller.signal.aborted) break;
              const key = `matchingSearch:${JSON.stringify(query.normalize('NFKC').trim())}`;
              const cached = this.store.get<{ at: number; candidates: Awaited<ReturnType<Target['search']>> } | null>(key, null);
              const results = cached && Date.now() - cached.at < 86400000 ? cached.candidates : await this.target.search(query);
              if (!cached || results !== cached.candidates) this.store.set(key, { at: Date.now(), candidates: results });
              for (const candidate of results) candidates.set(candidate.id, candidate);
              proposal = proposeMapping(source, [...candidates.values()]);
              if (proposal.state === 'ready') break;
            }
            if (this.controller.signal.aborted) { cancelled = true; break; }
            proposal ??= proposeMapping(source, []);
            if (detailError) { proposal.state='review';proposal.reasons.push(`DMM公式の作品詳細を確認できない: ${detailError}`); }
            if (proposal.mediaId && owners.has(proposal.mediaId)) {
              proposal.state = 'review';
              proposal.reasons.push('同じAniList作品に別のDMMシーズンが対応済み。別版・分割配信の統合確認が必要');
            }
            if (proposal.state === 'excluded') {
              const mapping: Mapping = {source:'dmm_tv',target:'anilist',scope:this.config.scope,seasonId:source.seasonId,
                mediaId:null,state:'excluded',rule:{kind:'identity'},title:source.season||source.title,
                reason:`自動名寄せ: DMM公式の作品種別 ${detail!.categories.join('・')} を確認。${detail!.url}`};
              this.store.putMapping(mapping);excluded.push(mapping);
            } else if (proposal.state === 'ready' && proposal.media) {
              const mapping: Mapping = { source: 'dmm_tv', target: 'anilist', scope: this.config.scope,
                seasonId: source.seasonId, mediaId: proposal.media.id, state: 'accepted', rule: proposal.rule,
                title: source.season || source.title, reason: `自動名寄せ: ${proposal.reasons.join('。')}。https://anilist.co/anime/${proposal.media.id}`,
                expectedEpisodes: proposal.media.episodes ?? undefined };
              this.store.putMapping(mapping); owners.set(proposal.media.id, source.seasonId); resolved.push(mapping);
            } else review.push(proposal);
          } catch (error) {
            const code = error instanceof SafeError ? error.code : 'MATCHING_SEARCH_FAILED';
            errors.push({ seasonId: source.seasonId, error: code });
            if (['ANILIST_RATE_LIMITED','DMM_RATE_LIMITED','AUTH_REQUIRED'].includes(code)) break;
          }
        }
        const result = { resolved, excluded, review, errors, cancelled, total: sources.length,
          note: '作品名の公開検索とローカルの対応保存のみ。AniListリストへは同期プレビューから反映してください。' };
        writeFileSync(resolve(this.root, '.local/auto-matching-result.json'), JSON.stringify(result, null, 2));
        return result;
      } finally { this.controller = null; this.progress = null; }
    });
  }
  async setMapping(body: any): Promise<unknown> {
    return this.exclusive(async () => {
      if (body.confirm !== true || typeof body.seasonId !== 'string' || !body.seasonId || body.seasonId.length > 200 || !['accepted','held','excluded'].includes(body.state)) throw new SafeError('INVALID_MAPPING_CONFIRMATION');
      const mediaId = body.state === 'accepted' || body.state === 'held' && body.mediaId ? parseMediaId(body.mediaId) : null;
      const rule = validateRule(body.rule ?? { kind: 'identity' });
      const metadata = mediaId ? await this.target.media(mediaId) : null;
      const old = this.store.mappings(this.config.scope).find(m => m.seasonId === body.seasonId);
      let previousTarget: unknown = null;
      if (old?.mediaId && old.mediaId !== mediaId) {
        const viewer = await this.target.viewer();
        previousTarget = { mediaId: old.mediaId, lastObserved: this.store.state(viewer.id, old.mediaId)?.before ?? null,
          lastVerifiedPatch: this.store.state(viewer.id, old.mediaId)?.lastPatch ?? null };
      }
      const title = this.store.episodes(this.config.scope).find(e => e.seasonId === body.seasonId)?.season ?? old?.title ?? body.seasonId;
      const mapping: Mapping = { source: 'dmm_tv', target: 'anilist', scope: this.config.scope, seasonId: body.seasonId, mediaId, rule, state: body.state, title, reason: String(body.reason ?? '画面/CLIから明示確認'), expectedEpisodes: metadata?.media.episodes ?? undefined };
      if (body.additionalTargets !== undefined && body.state !== 'excluded') {
        if (!Array.isArray(body.additionalTargets) || body.additionalTargets.length>20 || body.additionalTargets.length && !mediaId) throw new SafeError('INVALID_ADDITIONAL_TARGETS');
        mapping.additionalTargets = [];
        for (const extra of body.additionalTargets) {
          const id = parseMediaId(extra.mediaId), extraRule = validateRule(extra.rule);
          const data = await this.target.media(id);
          mapping.additionalTargets.push({mediaId:id,rule:extraRule,expectedEpisodes:data.media.episodes});
        }
      } else if (old?.mediaId===mediaId && old.additionalTargets) mapping.additionalTargets=old.additionalTargets;
      if (body.mergeKey !== undefined && body.state !== 'excluded') {
        if (typeof body.mergeKey!=='string' || body.mergeKey.length>100 || !/^[\w-]*$/.test(body.mergeKey)) throw new SafeError('INVALID_MERGE_KEY');
        if (body.mergeKey) mapping.mergeKey=body.mergeKey;
      } else if (old?.mediaId===mediaId && old.mergeKey) mapping.mergeKey=old.mergeKey;
      const coverage = mappingCoverage(this.store.episodes(this.config.scope).filter(e=>e.seasonId===body.seasonId),mapping);
      if (coverage.length && body.state==='accepted') throw new SafeError('INVALID_SPLIT_COVERAGE');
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
  const date = dateValue(value);
  if (!date) throw new SafeError('INVALID_DATE');
  return date;
}
