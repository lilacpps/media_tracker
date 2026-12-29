import type { Episode, FuzzyDate } from './model.js';

export function dateValue(value: unknown): FuzzyDate | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) return null;
  return { year, month, day };
}
export function earliestDate(...values: (string | null | undefined)[]): string | null {
  return values.filter((value): value is string => dateValue(value) !== null).sort()[0] ?? null;
}
export function episodeCompletionDate(episode: Episode): string | null {
  return earliestDate(episode.firstCompletedDate, episode.completion === 'complete' ? episode.date : null);
}
export function hasDate(date: FuzzyDate | undefined): boolean {
  return !!date && [date.year, date.month, date.day].some(value => value != null);
}
