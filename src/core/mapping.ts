import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { positiveId, SafeError, type Episode, type Mapping, type Media, type Rule } from './model.js';
import { normalizeTitle } from './normalize.js';
import { Store } from '../storage/store.js';
export function validateRule(raw: any): Rule {
  if (raw?.kind === 'identity') return { kind: 'identity' };
  if (raw?.kind === 'offset' && [raw.offset, raw.min, raw.max].every(Number.isSafeInteger) && raw.min > 0 && raw.max >= raw.min && raw.max <= 10000) return { kind: 'offset', offset: raw.offset, min: raw.min, max: raw.max };
  if (raw?.kind === 'explicit' && raw.groups && typeof raw.groups === 'object' && !Array.isArray(raw.groups)) {
    const groups: Record<string, number[]> = {}; const used = new Set<number>();
    for (const [target, source] of Object.entries(raw.groups)) {
      if (!/^\d+$/.test(target) || Number(target) < 1 || Number(target) > 10000 || !Array.isArray(source) || !source.length) throw new SafeError('INVALID_GROUP_RULE');
      if (Object.hasOwn(groups, String(Number(target)))) throw new SafeError('DUPLICATE_TARGET_GROUP');
      for (const n of source) {
        if (!Number.isSafeInteger(n) || n < 1 || n > 10000 || used.has(n)) throw new SafeError('UNKNOWN_ONE_TO_MANY_RULE');
        used.add(n);
      }
      groups[String(Number(target))] = source;
    }
    if (!Object.keys(groups).length) throw new SafeError('EMPTY_GROUP_RULE');
    return { kind: 'explicit', groups };
  }
  throw new SafeError('INVALID_EPISODE_RULE');
}
export function importAccepted(store: Store, root: string, scope: string): number {
  if (store.get(`seed:${scope}`, false)) return 0;
  const j = JSON.parse(readFileSync(resolve(root, 'docs/anilist-match-100.json'), 'utf8'));
  if (j.mappingReview?.status !== 'accepted_by_user' || j.mappings?.length !== 12) throw new SafeError('ACCEPTED_MAPPING_SCHEMA_CHANGED');
  const imported: Mapping[] = j.mappings.map((m: any): Mapping => {
    let rule: Rule = { kind: 'identity' };
    if (m.rule === 'offset_minus_6' && m.anilistId === 182877) rule = { kind: 'offset', offset: -6, min: 7, max: 12 };
    else if (m.rule === 'group_first_3' && m.anilistId === 170166) rule = { kind: 'explicit', groups: { 1: [1,2,3], 2: [4], 3: [5], 4: [6], 5: [7], 6: [8] } };
    else if (!['normalized_exact_title', 'alias', 'ignore'].includes(m.rule)) throw new SafeError('UNRECOGNIZED_ACCEPTED_RULE');
    if (typeof m.seasonId !== 'string' || !m.seasonId) throw new SafeError('INVALID_SEASON_ID');
    return { source: 'dmm_tv', target: 'anilist', scope, seasonId: m.seasonId, mediaId: m.rule === 'ignore' ? null : positiveId(m.anilistId), state: m.rule === 'ignore' ? 'excluded' : 'accepted', title: m.season ?? m.title, reason: m.note ?? '利用者了承済み調査', rule, expectedEpisodes: m.anilistEpisodes };
  });
  let count = 0;
  for (const m of imported) if (store.putMapping(m, true)) count++;
  store.set(`seed:${scope}`, true); return count;
}
export function mappedEvidence(episodes: Episode[], mapping: Mapping, media: Media): { completed: Set<number>; generation: number; problems: string[]; hasEvidence: boolean } {
  const complete = new Set<number>(), problems: string[] = [], byNumber = new Map<number, Episode[]>();
  let generation = 0;
  if (mapping.expectedEpisodes && media.episodes !== mapping.expectedEpisodes) problems.push('了承済み総話数と現在のメタデータが不一致');
  for (const e of episodes) {
    if (!e.episode) { problems.push(`未解析の話数表記: ${e.label}`); continue; }
    const group = byNumber.get(e.episode) ?? []; group.push(e); byNumber.set(e.episode, group);
    generation = Math.max(generation, e.generation);
  }
  for (const [n, list] of byNumber) if (new Set(list.map(e => e.contentId)).size > 1) problems.push(`同じ話数に異なる配信ID: ${n}`);
  const done = (n: number): boolean => byNumber.get(n)?.some(e => e.everCompleted) ?? false;
  if (mapping.rule.kind === 'explicit') {
    const covered = new Set(Object.values(mapping.rule.groups).flat());
    for (const n of byNumber.keys()) if (!covered.has(n)) problems.push(`対応範囲外: ${n}`);
    for (const [target, source] of Object.entries(mapping.rule.groups)) if (source.every(done)) complete.add(Number(target));
  } else {
    for (const n of byNumber.keys()) {
      if (mapping.rule.kind === 'offset' && (n < mapping.rule.min || n > mapping.rule.max)) { problems.push(`変換範囲外: ${n}`); continue; }
      const target = n + (mapping.rule.kind === 'offset' ? mapping.rule.offset : 0);
      if (!Number.isSafeInteger(target) || target < 1 || target > 10000 || media.episodes !== null && target > media.episodes) problems.push(`対象の総話数範囲外: ${target}`);
      else if (done(n)) complete.add(target);
    }
  }
  if ([...complete].some(n => n < 1 || media.episodes !== null && n > media.episodes)) problems.push('変換後の話数が総話数範囲外');
  if (media.format === 'MOVIE' && (media.episodes !== 1 || [...byNumber.keys()].some(n => n !== 1))) problems.push('映画の1話対応が未確認');
  return { completed: complete, generation, problems: [...new Set(problems)], hasEvidence: complete.size > 0 };
}
export function rankCandidates(title: string, season: string, candidates: Media[], maxEpisode: number): (Media & { confidence: string; reasons: string[] })[] {
  const titles = [title, season].map(normalizeTitle).filter(Boolean);
  return candidates.map(m => {
    const exact = [m.title.native, m.title.romaji, m.title.english, ...(m.synonyms ?? [])].some(t => t && titles.includes(normalizeTitle(t)));
    const range = m.episodes === null || maxEpisode <= m.episodes;
    return { ...m, confidence: exact && range ? '候補・初回確認必須' : '要確認', reasons: [exact ? '正規化名が一致（期・篇・年は保持）' : '名称の一致を未確認', range ? '観測話数が範囲内または総話数不明' : '観測話数が候補の総話数を超える'] };
  }).sort((a,b) => a.confidence.localeCompare(b.confidence));
}
