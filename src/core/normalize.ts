import { SafeError, type Completion, type HistoryRow } from './model.js';

export function completion(parts: unknown): Completion {
  if (!Array.isArray(parts) || !parts.length) return 'unknown';
  const flags = parts.map(p => p?.resume?.isCompleted);
  if (flags.some(x => x === false)) return 'incomplete';
  return flags.every(x => x === true) ? 'complete' : 'unknown';
}
export const normalizeTitle = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '');
export function episodeNumber(s: string): number | null {
  const text = s.normalize('NFKC').trim();
  // Only an episode label is parsed; playInfo.parts[].number is never used here.
  const match = /^(?:第\s*(\d+)\s*[話ワ]|#\s*(\d+)|EP\.?\s*(\d+)|PART\.?\s*(\d+))$/i.exec(text);
  const n = match ? Number(match.slice(1).find(Boolean)) : 0;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
export function cursorDate(cursor: string): { time: string; date: string } {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cursor)) throw new SafeError('INVALID_CURSOR_DATE');
  const raw = Buffer.from(cursor, 'base64').toString('ascii');
  if (!/^\d{16}$/.test(raw) || Buffer.from(raw).toString('base64') !== cursor) throw new SafeError('INVALID_CURSOR_DATE');
  const ms = Number(BigInt(raw) / 1000n);
  if (ms < Date.UTC(2000, 0, 1) || ms > Date.now() + 86400000) throw new SafeError('INVALID_CURSOR_DATE');
  const time = new Date(ms).toISOString();
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
  return { time, date };
}
export const historySignature = (r: HistoryRow): string => JSON.stringify([r.id, r.seasonId, r.contentId, r.cursorTime, r.completion]);
export class DeltaBoundary {
  private known: Map<string, { signature: string; index: number }>;
  private count = 0;
  private last = -1;
  constructor(rows: HistoryRow[]) { this.known = new Map(rows.map((r, index) => [r.id, { signature: historySignature(r), index }])); }
  accept(row: HistoryRow): boolean {
    const old = this.known.get(row.id);
    if (!old || old.signature !== historySignature(row) || old.index <= this.last) {
      this.count = 0; this.last = -1; return false;
    }
    this.last = old.index;
    return ++this.count >= 3;
  }
}
