import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { positiveId, SafeError, type Episode, type Mapping, type Media, type Rule } from './model.js';
import { contextualEpisodeNumber, normalizeTitle } from './normalize.js';
import { earliestDate, episodeCompletionDate } from './dates.js';
import { Store } from '../storage/store.js';
export function validateRule(raw: any): Rule {
  if (raw?.kind === 'identity') return { kind: 'identity' };
  if (raw?.kind === 'bundle' && Number.isInteger(raw.total) && raw.total>=2 && raw.total<=100) return {kind:'bundle',total:raw.total};
  if (raw?.kind==='segment' && [raw.min,raw.max,raw.offset,raw.sourceTotal].every(Number.isSafeInteger) && raw.min>0 && raw.max>=raw.min && raw.sourceTotal>=raw.max && raw.sourceTotal<=10000 && raw.min+raw.offset>=1) return {kind:'segment',min:raw.min,max:raw.max,offset:raw.offset,sourceTotal:raw.sourceTotal};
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
// Source episode numbers needed to complete AniList episode 1.
export function firstEpisodeSources(mapping: Mapping): number[] {
  if (mapping.rule.kind === 'bundle') return [1];
  if (mapping.rule.kind === 'explicit') return mapping.rule.groups['1'] ?? [];
  if (mapping.rule.kind === 'identity') return [1];
  const source = 1 - mapping.rule.offset;
  return source >= mapping.rule.min && source <= mapping.rule.max ? [source] : [];
}
export function sourceEpisodeTotal(mapping: Mapping, targetTotal: number | null): number | null {
  if (mapping.rule.kind === 'bundle') return 1;
  if (mapping.rule.kind === 'offset') return mapping.rule.max;
  if (mapping.rule.kind === 'segment') return mapping.rule.sourceTotal;
  if (mapping.rule.kind === 'explicit') return Math.max(...Object.values(mapping.rule.groups).flat());
  return targetTotal;
}
export function expandedMappings(mappings: Mapping[]): Mapping[] {
  return mappings.flatMap(mapping => {
    const { additionalTargets, ...primary } = mapping;
    return [primary, ...(additionalTargets ?? []).map(target => ({ ...primary, ...target }))];
  });
}
// A split must cover every observed source episode exactly once. A later bonus
// episode invalidates the old split instead of silently disappearing from it.
export function mappingCoverage(episodes: Episode[], mapping: Mapping): string[] {
  const targets = expandedMappings([mapping]);
  if (!targets.some(m => m.rule.kind === 'segment')) return mapping.additionalTargets?.length ? ['複数対象にはsegment規則が必要'] : [];
  if (targets.some(m => m.rule.kind !== 'segment')) return ['分割規則の種類が不一致'];
  const rules = targets.map(m => m.rule).filter(r => r.kind === 'segment');
  if (new Set(rules.map(r => r.sourceTotal)).size !== 1) return ['分割元の総話数が不一致'];
  if (new Set(targets.map(m => m.mediaId)).size !== targets.length) return ['分割先が重複'];
  const problems: string[] = [];
  for (let n=1;n<=rules[0]!.sourceTotal;n++) {
    if (rules.filter(r => n>=r.min && n<=r.max).length !== 1) problems.push(`分割規則に欠落または重複: ${n}`);
  }
  for (const e of episodes.filter(e=>!e.preview)) {
    const n = e.episode ?? contextualEpisodeNumber(e.label,rules[0]!.sourceTotal);
    if (!n || rules.filter(r=>n>=r.min&&n<=r.max).length !== 1) problems.push(`分割元の話数対応が未確認: ${e.label}`);
  }
  return [...new Set(problems)];
}
export function mappedEvidence(episodes: Episode[], mapping: Mapping, media: Media): { completed: Set<number>; observed: Set<number>; incomplete: Set<number>; generation: number; problems: string[]; hasEvidence: boolean; firstEpisodeCompletedOn: string | null } {
  const complete = new Set<number>(), observed = new Set<number>(), incomplete = new Set<number>(), problems: string[] = [], byNumber = new Map<number, Episode[]>();
  let generation = 0;
  const sourceTotal = sourceEpisodeTotal(mapping, media.episodes);
  if (mapping.expectedEpisodes && media.episodes !== mapping.expectedEpisodes) problems.push('了承済み総話数と現在のメタデータが不一致');
  for (const e of episodes) {
    if (e.preview) continue;
    const number = e.episode ?? contextualEpisodeNumber(e.label, sourceTotal);
    if (!number) { problems.push(`未解析の話数表記: ${e.label}`); continue; }
    const group = byNumber.get(number) ?? []; group.push(e); byNumber.set(number, group);
    generation = Math.max(generation, e.generation);
  }
  for (const [n, list] of byNumber) if (new Set(list.map(e => e.contentId)).size > 1) problems.push(`同じ話数に異なる配信ID: ${n}`);
  const done = (n: number): boolean => byNumber.get(n)?.some(e => e.everCompleted) ?? false;
  const record = (target:number,source:number[]) => {
    if(source.every(n=>byNumber.has(n)))observed.add(target);
    if(!source.every(done)&&source.some(n=>!done(n)&&byNumber.get(n)?.some(e=>e.completion==='incomplete')))incomplete.add(target);
  };
  if (mapping.rule.kind === 'bundle') {
    if (media.format!=='MOVIE' || media.episodes!==mapping.rule.total || [...byNumber.keys()].some(n=>n!==1)) problems.push('映画全編と複数話の対応が一致しない');
    else for(let n=1;n<=mapping.rule.total;n++){record(n,[1]);if(done(1))complete.add(n);}
  } else if (mapping.rule.kind === 'explicit') {
    const covered = new Set(Object.values(mapping.rule.groups).flat());
    for (const n of byNumber.keys()) if (!covered.has(n)) problems.push(`対応範囲外: ${n}`);
    for (const [target, source] of Object.entries(mapping.rule.groups)){record(Number(target),source);if(source.every(done))complete.add(Number(target));}
  } else {
    for (const n of byNumber.keys()) {
      if (mapping.rule.kind === 'segment' && (n < mapping.rule.min || n > mapping.rule.max)) continue;
      if (mapping.rule.kind === 'offset' && (n < mapping.rule.min || n > mapping.rule.max)) { problems.push(`変換範囲外: ${n}`); continue; }
      const target = n + (mapping.rule.kind === 'offset'||mapping.rule.kind==='segment' ? mapping.rule.offset : 0);
      if (!Number.isSafeInteger(target) || target < 1 || target > 10000 || media.episodes !== null && target > media.episodes) problems.push(`対象の総話数範囲外: ${target}`);
      else {record(target,[n]);if(done(n))complete.add(target);}
    }
  }
  if ([...complete].some(n => n < 1 || media.episodes !== null && n > media.episodes)) problems.push('変換後の話数が総話数範囲外');
  if (media.format === 'MOVIE' && mapping.rule.kind!=='bundle' && (media.episodes !== 1 || [...byNumber.keys()].some(n => n !== 1))) problems.push('映画の1話対応が未確認');
  const firstSources = firstEpisodeSources(mapping);
  const dates = firstSources.map(n => earliestDate(...(byNumber.get(n) ?? []).filter(e => e.everCompleted).map(episodeCompletionDate)));
  // A grouped first episode is complete only when every required part is done.
  // The last of their first completion dates is the date the whole group finished.
  const firstEpisodeCompletedOn = complete.has(1) && dates.length && dates.every((d): d is string => d !== null)
    ? dates.sort().at(-1)! : null;
  return { completed: complete, observed, incomplete, generation, problems: [...new Set(problems)], hasEvidence: complete.size > 0, firstEpisodeCompletedOn };
}
export function rankCandidates(title: string, season: string, candidates: Media[], maxEpisode: number): (Media & { confidence: string; reasons: string[] })[] {
  const titles = [title, season].map(normalizeTitle).filter(Boolean);
  return candidates.map(m => {
    const exact = [m.title.native, m.title.romaji, m.title.english, ...(m.synonyms ?? [])].some(t => t && titles.includes(normalizeTitle(t)));
    const range = m.episodes === null || maxEpisode <= m.episodes;
    return { ...m, confidence: exact && range ? '候補・初回確認必須' : '要確認', reasons: [exact ? '正規化名が一致（期・篇・年は保持）' : '名称の一致を未確認', range ? '観測話数が範囲内または総話数不明' : '観測話数が候補の総話数を超える'] };
  }).sort((a,b) => a.confidence.localeCompare(b.confidence));
}
