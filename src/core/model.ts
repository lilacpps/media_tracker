export type Completion = 'complete' | 'incomplete' | 'unknown';
// Namespaces and units are explicit at the integration boundary. Only anime
// episode progress has an adapter in v1; no conversion between units is implied.
export type MediaKind = 'ANIME' | 'MANGA' | 'NOVEL';
export type ProgressUnit = 'episode' | 'chapter' | 'volume';
export interface ExternalId { service: string; id: string }
export interface ProgressValue { kind: MediaKind; unit: ProgressUnit; value: number }
export type Status = 'CURRENT' | 'PLANNING' | 'COMPLETED' | 'PAUSED' | 'DROPPED' | 'REPEATING';
export const statuses: Status[] = ['CURRENT', 'PLANNING', 'COMPLETED', 'PAUSED', 'DROPPED', 'REPEATING'];
export interface HistoryRow {
  id: string; seasonId: string; contentId: string; title: string; season: string;
  label: string; episode: number | null; completion: Completion;
  cursorTime: string | null; date: string | null;
}
export interface Episode extends HistoryRow {
  everCompleted: boolean; generation: number; lastRun: string;
  // Earliest dated, completed history evidence; never the time we fetched the row.
  firstCompletedDate?: string | null;
  preview?: boolean;
}
export type Rule = { kind: 'identity' } | { kind: 'offset'; offset: number; min: number; max: number }
  | { kind: 'explicit'; groups: Record<string, number[]> } | { kind:'bundle'; total:number }
  | { kind:'segment';min:number;max:number;offset:number;sourceTotal:number };
export interface Mapping {
  source: 'dmm_tv'; scope: string; seasonId: string; target: 'anilist';
  mediaId: number | null; state: 'accepted' | 'excluded' | 'held'; rule: Rule;
  title: string; reason: string; expectedEpisodes?: number | null;
  additionalTargets?: {mediaId:number;rule:Rule;expectedEpisodes?:number|null}[];
  mergeKey?: string;
}
export interface Media {
  id: number; type: 'ANIME'; title: { native: string | null; romaji: string | null; english?: string | null };
  episodes: number | null; status: string; format: string; seasonYear: number | null;
  synonyms?: string[]; siteUrl?: string; relations?: unknown;
  duration?: number;
}
export interface Entry {
  id: number; mediaId: number; progress: number; status: Status; private: boolean;
  customLists: string[]; updatedAt?: number; score?: number;
  startedAt?: FuzzyDate; completedAt?: FuzzyDate;
}
export interface FuzzyDate { year: number | null; month: number | null; day: number | null }
export interface Patch { progress?: number; status?: Status; private?: boolean; customLists?: string[];
  startedAt?: FuzzyDate; completedAt?: FuzzyDate; score?: number }
export interface Viewer { id: number; name: string; customLists: string[] }
export interface Target {
  viewer(): Promise<Viewer>;
  list(userId: number): Promise<{ media: Media; entry: Entry }[]>;
  media(id: number): Promise<{ media: Media; entry: Entry | null }>;
  search(query: string): Promise<Media[]>;
  patch(mediaId: number, before: Entry | null, patch: Patch): Promise<void>;
}
export interface SyncState {
  before: Entry | null; hold: string | null; generation: number; lastPatch?: Patch;
}
export interface PlanItem {
  media: Media; before: Entry | null; patch: Patch; reasons: string[]; blocked: boolean;
  generation: number; manual: boolean; reuseEvidence?: boolean;
  evidence?: {total:number|null;completed:number[];missingHistory:number[];incomplete:number[];unknown:number[]};
  confirmedComplete?: boolean;
  historyComplete?: boolean;
}
export interface Plan {
  id: string; userId: number; accountName: string; revision: number; createdAt: number;
  sourceRun: string | null; partial: boolean; items: PlanItem[]; unresolved: string[];
  warning: string;
}
export class SafeError extends Error {
  constructor(public code: string, public retryAfterMs = 0) { super(code); }
}
export const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
export function positiveId(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) throw new SafeError('INVALID_MEDIA_ID');
  return id;
}
