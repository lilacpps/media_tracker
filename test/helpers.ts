import { SafeError, type Target, type Entry, type Media, type Patch, type Viewer } from '../src/core/model.js';
export const fakeMedia = (id = 123, overrides: Partial<Media> = {}): Media => ({ id, type: 'ANIME', title: { native: '合成アニメ 第2期', romaji: 'Synthetic Anime 2' }, episodes: 12, status: 'FINISHED', format: 'TV', seasonYear: 2025, ...overrides });
export const fakeEntry = (progress = 10, overrides: Partial<Entry> = {}): Entry => ({ id: 456, mediaId: 123, progress, status: 'CURRENT', private: false, customLists: ['お気に入り'], score: 8, startedAt: { year: 2025, month: 1, day: 1 }, completedAt: { year: null, month: null, day: null }, ...overrides });
export class MockTarget implements Target {
  user: Viewer = { id: 77, name: 'SyntheticUser', customLists: ['お気に入り', 'DMM TV'] };
  entries = new Map<number, Entry>();
  metadata = new Map<number, Media>([[123, fakeMedia()]]);
  writes: { mediaId: number; patch: Patch; before: Entry | null }[] = [];
  fail: string | null = null;
  afterWrite: (() => void) | null = null;
  beforeRead: (() => void) | null = null;
  async viewer(): Promise<Viewer> { return structuredClone(this.user); }
  async list(): Promise<{ media: Media; entry: Entry }[]> {
    if (this.fail === 'list') throw new SafeError('ANILIST_GRAPHQL_OR_HTTP_ERROR');
    return [...this.entries].map(([id, entry]) => structuredClone({ media: this.metadata.get(id)!, entry }));
  }
  async media(id: number): Promise<{ media: Media; entry: Entry | null }> {
    this.beforeRead?.();
    if (this.fail === 'read') throw new SafeError('ANILIST_NETWORK_UNCERTAIN');
    const media = this.metadata.get(id); if (!media) throw new SafeError('ANILIST_MEDIA_SCHEMA');
    return structuredClone({ media, entry: this.entries.get(id) ?? null });
  }
  async search(): Promise<Media[]> { return structuredClone([...this.metadata.values()]); }
  async patch(mediaId: number, before: Entry | null, patch: Patch): Promise<void> {
    this.writes.push(structuredClone({ mediaId, before, patch }));
    if (this.fail === 'write') throw new SafeError('ANILIST_NETWORK_UNCERTAIN');
    this.entries.set(mediaId, { ...(before ?? fakeEntry(0, { mediaId, id: mediaId+1000, private: true, customLists: [] })), ...structuredClone(patch) });
    this.afterWrite?.();
    if (this.fail === 'timeout-after-write') throw new SafeError('ANILIST_NETWORK_UNCERTAIN');
  }
}
