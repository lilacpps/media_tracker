import { setTimeout as delay } from 'node:timers/promises';
import { SafeError, positiveId, type Entry, type Media, type Patch, type Target, type Viewer } from '../../core/model.js';
const mediaFields = `id type title { native romaji english } episodes duration status format seasonYear synonyms siteUrl`;
const entryFields = `id mediaId progress status private customLists updatedAt score startedAt { year month day } completedAt { year month day }`;
function entry(raw: any): Entry | null {
  if (!raw) return null;
  if (!Number.isSafeInteger(raw.id) || !Number.isSafeInteger(raw.progress) || raw.customLists != null && !Array.isArray(raw.customLists) && typeof raw.customLists !== 'object') throw new SafeError('ANILIST_ENTRY_SCHEMA');
  return { id: raw.id, mediaId: positiveId(raw.mediaId), progress: raw.progress, status: raw.status, private: raw.private,
    customLists: (raw.customLists == null ? [] : Array.isArray(raw.customLists) ? raw.customLists : Object.keys(raw.customLists).filter(k => raw.customLists[k] === true)).sort(),
    updatedAt: raw.updatedAt, score: raw.score, startedAt: raw.startedAt, completedAt: raw.completedAt };
}
function media(raw: any): Media {
  if (!raw || raw.type !== 'ANIME' || !raw.title || raw.episodes !== null && (!Number.isInteger(raw.episodes) || raw.episodes < 1)) throw new SafeError('ANILIST_MEDIA_SCHEMA');
  return { id: positiveId(raw.id), type: 'ANIME', title: raw.title, episodes: raw.episodes, status: raw.status, format: raw.format,
    seasonYear: raw.seasonYear, synonyms: raw.synonyms, siteUrl: raw.siteUrl, duration: Number.isFinite(raw.duration)&&raw.duration>0?raw.duration:undefined };
}
export class AniList implements Target {
  private token: string | null = null;
  private nextAt = 0;
  private queue: Promise<unknown> = Promise.resolve();
  mutationCount = 0;
  constructor(private transport: typeof fetch = fetch, private intervalMs = 2100) {}
  setToken(token: string): void { this.token = token; }
  clearToken(): void { this.token = null; }
  get authenticated(): boolean { return !!this.token; }
  private api(query: string, variables: object = {}, authenticated = true): Promise<any> {
    const job = this.queue.catch(() => {}).then(async () => {
      if (authenticated && !this.token) throw new SafeError('AUTH_REQUIRED');
      await delay(Math.max(0, this.nextAt - Date.now()));
      const started = Date.now();
      this.nextAt = started + this.intervalMs;
      let r: Response;
      try {
        r = await this.transport('https://graphql.anilist.co', { method: 'POST', signal: AbortSignal.timeout(20000),
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(authenticated ? { Authorization: `Bearer ${this.token}` } : {}) }, body: JSON.stringify({ query, variables }) });
      } catch { throw new SafeError('ANILIST_NETWORK_UNCERTAIN'); }
      const remaining = Number(r.headers.get('X-RateLimit-Remaining') ?? 1);
      const limit = Number(r.headers.get('X-RateLimit-Limit') ?? 0);
      if (this.intervalMs > 0 && limit > 0) this.nextAt = Math.max(this.nextAt, started + Math.ceil(60000 / limit) + 100);
      const reset = Number(r.headers.get('X-RateLimit-Reset') ?? 0) * 1000;
      const retryHeader = r.headers.get('Retry-After');
      const retry = retryHeader ? (/^\d+$/.test(retryHeader) ? Number(retryHeader) * 1000 : Math.max(0, Date.parse(retryHeader) - Date.now())) : 60000;
      if (remaining === 0 || r.status === 429) this.nextAt = Math.max(this.nextAt, reset, Date.now() + retry);
      if (r.status === 429) throw new SafeError('ANILIST_RATE_LIMITED', Math.max(0, this.nextAt - Date.now()));
      if (r.status === 401) { this.clearToken(); throw new SafeError('AUTH_REQUIRED'); }
      let b: any; try { b = await r.json(); } catch { throw new SafeError('ANILIST_INVALID_RESPONSE'); }
      if (b.errors?.some((e: any) => e.status === 401 || /invalid token|unauthorized|unauthenticated/i.test(e.message ?? ''))) { this.clearToken(); throw new SafeError('AUTH_REQUIRED'); }
      if (b.errors?.some((e: any) => e.status === 429)) { this.nextAt = Math.max(this.nextAt, Date.now() + retry); throw new SafeError('ANILIST_RATE_LIMITED', retry); }
      if (!r.ok || b.errors?.length || !b.data) throw new SafeError('ANILIST_GRAPHQL_OR_HTTP_ERROR');
      return b.data;
    });
    this.queue = job; return job;
  }
  async viewer(): Promise<Viewer> {
    const d = await this.api(`query { Viewer { id name mediaListOptions { animeList { customLists } } } }`);
    if (!d.Viewer?.id || typeof d.Viewer.name !== 'string') throw new SafeError('AUTH_REQUIRED');
    return { id: d.Viewer.id, name: d.Viewer.name, customLists: d.Viewer.mediaListOptions?.animeList?.customLists ?? [] };
  }
  async list(userId: number): Promise<{ media: Media; entry: Entry }[]> {
    const all = new Map<number, { media: Media; entry: Entry }>();
    for (let chunk = 1; chunk <= 100; chunk++) {
      const d = await this.api(`query($user: Int!, $chunk: Int!) { MediaListCollection(userId:$user,type:ANIME,chunk:$chunk,perChunk:500) { hasNextChunk lists { entries { ${entryFields} media { ${mediaFields} } } } } }`, { user: userId, chunk });
      const c = d.MediaListCollection;
      if (!c || !Array.isArray(c.lists) || typeof c.hasNextChunk !== 'boolean') throw new SafeError('ANILIST_LIST_INCOMPLETE');
      for (const list of c.lists) for (const raw of list.entries ?? []) {
        const e = entry(raw)!; const m = media(raw.media); all.set(m.id, { media: m, entry: e });
      }
      if (!c.hasNextChunk) return [...all.values()];
    }
    throw new SafeError('ANILIST_LIST_LIMIT');
  }
  async media(id: number): Promise<{ media: Media; entry: Entry | null }> {
    const d = await this.api(`query($id:Int!) { Media(id:$id,type:ANIME) { ${mediaFields} mediaListEntry { ${entryFields} } } }`, { id: positiveId(id) });
    return { media: media(d.Media), entry: entry(d.Media?.mediaListEntry) };
  }
  async search(query: string): Promise<Media[]> {
    if (!query.trim() || query.length > 250) throw new SafeError('INVALID_SEARCH');
    const d = await this.api(`query($search:String!) { Page(perPage:20) { media(search:$search,type:ANIME) { ${mediaFields} relations { edges { relationType node { id type title { native romaji } } } } } } }`, { search: query }, false);
    if (!Array.isArray(d.Page?.media)) throw new SafeError('ANILIST_SEARCH_SCHEMA');
    return d.Page.media.map((raw: any) => ({ ...media(raw), relations: raw.relations }));
  }
  async patch(mediaId: number, before: Entry | null, patch: Patch): Promise<void> {
    const allowed: Record<keyof Patch, string> = { progress: 'Int', status: 'MediaListStatus', private: 'Boolean', customLists: '[String]', startedAt: 'FuzzyDateInput', completedAt: 'FuzzyDateInput', score: 'Float' };
    const keys = Object.keys(patch) as (keyof Patch)[];
    if (!keys.length) return;
    if (keys.some(k => !(k in allowed) || patch[k] === undefined || patch[k] === null)) throw new SafeError('INVALID_PATCH');
    const variables = { mediaId: positiveId(mediaId), ...(before ? { id: before.id } : {}), ...patch };
    const declaration = ['$mediaId:Int!', ...(before ? ['$id:Int!'] : []), ...keys.map(k => `$${k}:${allowed[k]}`)].join(',');
    const args = ['mediaId:$mediaId', ...(before ? ['id:$id'] : []), ...keys.map(k => `${k}:$${k}`)].join(',');
    this.mutationCount++;
    const result = await this.api(`mutation(${declaration}) { SaveMediaListEntry(${args}) { id } }`, variables);
    if (!result.SaveMediaListEntry?.id) throw new SafeError('ANILIST_WRITE_UNCERTAIN');
  }
}
