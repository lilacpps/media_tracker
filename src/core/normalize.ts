import { SafeError, type Completion, type HistoryRow } from './model.js';

export function completion(parts: unknown): Completion {
  if (!Array.isArray(parts) || !parts.length) return 'unknown';
  const flags = parts.map(p => p?.resume?.isCompleted);
  if (flags.some(x => x === false)) return 'incomplete';
  return flags.every(x => x === true) ? 'complete' : 'unknown';
}
export const normalizeTitle = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '');
function labelNumber(text: string): number | null {
  if (/^\d+$/.test(text)) return Number(text);
  if (!/^[〇零一二三四五六七八九十百千]+$/.test(text)) return null;
  const digits: Record<string, number> = {〇:0,零:0,一:1,二:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9};
  if (!/[十百千]/.test(text)) return Number([...text].map(c=>digits[c]).join(''));
  let total = 0, digit = 0, lastUnit = 10000;
  for (const c of text) {
    if (Object.hasOwn(digits, c)) { if (digit) return null; digit = digits[c]!; }
    else {
      const unit = ({十:10,百:100,千:1000} as Record<string,number>)[c]!;
      if (unit >= lastUnit) return null;
      total += (digit || 1) * unit; digit = 0; lastUnit = unit;
    }
  }
  return total + digit;
}
export function episodeNumber(s: string): number | null {
  const text = s.normalize('NFKC').trim();
  // Only an episode label is parsed; playInfo.parts[].number is never used here.
  const match = /^(?:第\s*([\d〇零一二三四五六七八九十百千]+)\s*[話ワ章夜条]|#\s*(\d+)|(?:EP(?:ISODE)?|EPI|ACT|PART|CODE(?:\s*:\s*X-)?)[.\s:]*([\d]+)|(\d+)\.?)$/i.exec(text);
  const n = match ? labelNumber(match.slice(1).find(Boolean)!) : null;
  return Number.isSafeInteger(n) && n! > 0 && n! <= 10000 ? n : null;
}
export function contextualEpisodeNumber(label: string, total: number | null): number | null {
  const parsed = episodeNumber(label);
  if (parsed !== null) return parsed;
  const text = label.normalize('NFKC').trim();
  if (text === '最終話' && total !== null && Number.isInteger(total) && total > 0) return total;
  if (total === 2 && text === '前編') return 1;
  if (total === 2 && text === '後編') return 2;
  return null;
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
