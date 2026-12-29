import type { Mapping, Media } from './model.js';
import { contextualEpisodeNumber, normalizeTitle } from './normalize.js';

export interface MatchingSeason {
  seasonId: string; title: string; season: string;
  year?: number | null; isAnime?: boolean;
  singleEpisode?: boolean; durationSeconds?:number|null;
  episodes: { label: string; number: number | null; completed: boolean; contentId?: string; preview?: boolean }[];
}
export interface MappingProposal {
  seasonId: string; sourceTitle: string; sourceSeason: string;
  state: 'ready' | 'review' | 'excluded'; mediaId: number | null; media: Media | null;
  rule: Mapping['rule']; reasons: string[]; candidates: Media[];
}
// These labels describe delivery editions, rather than a different season.
export const matchingTitle = (value: string): string => value.normalize('NFKC')
  .replace(/【(?:完全)?(?:デレギュラ版|オンエア版|無修正版|規制解除版)】/g, '')
  .replace(/^アニサン[「『](.*)[」』]$/, '$1').trim();
const matchingKey = (value: string) => normalizeTitle(matchingTitle(value)).replace(/ζ/g, 'z');
const withoutFormat = (value: string) => matchingTitle(value).replace(/\s*\(?\b(?:OVA|TV)\)?\s*(\d*)$/i,'$1').trim();
function bilingualMatch(value: string, media: Media): boolean {
  const text = matchingTitle(value);
  const japanese = text.replace(/[A-Za-z0-9\s\p{P}\p{S}]/gu,'');
  const latin = matchingKey((text.match(/[A-Za-z][A-Za-z0-9@. -]*/g)??[]).join(' '));
  if (!japanese || latin.length < 6 || !media.title.native || !media.title.romaji) return false;
  return matchingKey(media.title.native).startsWith(matchingKey(japanese)) && matchingKey(media.title.romaji).endsWith(latin);
}

export function matchingQueries(source: MatchingSeason): string[] {
  const title = matchingTitle(source.title), season = matchingTitle(source.season);
  const same = matchingKey(title) === matchingKey(season);
  const first = /^(?:シーズン\s*1(?:\([^)]*\))?|第[1一]期)$/i.test(season);
  const generic = /^(?:シーズン\s*\d+|第[\d一二三四五六七八九十・]+期|OVA|-[\w-]+-)/i.test(season);
  const primary = !season || same || first ? title : generic ? `${title} ${season}` : season;
  const greekVariant = title.replace(/Z(?=\p{Script=Katakana})/gu, 'Ζ');
  const latin = (primary.match(/[A-Za-z][A-Za-z0-9@.-]{5,}/g)??[]).filter(word=>!['season','special','episode','series'].includes(word.toLowerCase()));
  return [...new Set([primary,title,withoutFormat(primary),greekVariant,...latin].filter(Boolean))].slice(0,5);
}

export function proposeMapping(source: MatchingSeason, candidates: Media[]): MappingProposal {
  if (source.isAnime === false) return {seasonId:source.seasonId,sourceTitle:source.title,sourceSeason:source.season,state:'excluded',
    mediaId:null,media:null,rule:{kind:'identity'},reasons:['DMM公式の作品種別がアニメ以外のため、このアニメ同期の対象外'],candidates:[]};
  source = {...source,episodes:source.episodes.filter(e=>!e.preview)};
  const title = matchingKey(source.title);
  const seasonTitle = matchingTitle(source.season);
  const normalizedSeason = matchingKey(seasonTitle);
  // A generic first-season label may use the series name. Later seasons, OVAs,
  // and a named second cour must match their own title, not just the parent show.
  const firstSeason = /^(?:シーズン\s*1|第[1一]期)$/i.test(seasonTitle);
  const specific = normalizedSeason && normalizedSeason !== title && !firstSeason;
  const names = specific ? [seasonTitle, `${source.title} ${seasonTitle}`] : [source.title, seasonTitle];
  const formatText = `${source.title} ${seasonTitle}`.normalize('NFKC');
  const format = /(?:^|\s|\()OVA(?:\s*\d+)?(?:\)|\s|$)/i.test(formatText) ? 'OVA' : /(?:^|\s|\()TV(?:\)|\s|$)/i.test(formatText) ? 'TV' : null;
  const keys = [...new Set(names.flatMap(value=>[matchingKey(value),...(format?[matchingKey(withoutFormat(value))]:[])]))];
  const exact = candidates.filter(media => media.type === 'ANIME' && (!format || (format==='TV'?['TV','TV_SHORT'].includes(media.format):media.format==='OVA')) &&
    ([media.title.native,media.title.romaji,media.title.english,...(media.synonyms ?? [])]
      .some(value => value && (keys.includes(matchingKey(value)) || format && keys.includes(matchingKey(withoutFormat(value))))) || names.some(value=>bilingualMatch(value,media))));
  const ruleFor = (media: Media): Mapping['rule'] | null => {
    const numbers = source.episodes.map(e => e.number ?? contextualEpisodeNumber(e.label, media.episodes));
    if (media.format==='MOVIE' && media.episodes!==null && media.episodes>1 && source.singleEpisode &&
      numbers.length===1 && numbers[0]===1 && media.duration && source.durationSeconds) {
      const expected=media.duration*media.episodes*60;
      if (Math.abs(source.durationSeconds-expected)<=Math.max(300,expected*0.15)) return {kind:'bundle',total:media.episodes};
    }
    if (media.episodes === null || numbers.every(n => n === null || n <= media.episodes!)) return {kind:'identity'};
    const known = numbers.filter((n): n is number => n !== null);
    const min = Math.min(...known), max = Math.max(...known);
    if (known.length === source.episodes.length && new Set(known).size === media.episodes && known.length === media.episodes &&
      min > 1 && max - min + 1 === media.episodes) return {kind:'offset',offset:1-min,min,max};
    return null;
  };
  const viable = exact.filter(media => ruleFor(media) !== null);
  const media = viable.length === 1 ? viable[0]! : null;
  const parsed = source.episodes.map(e => e.number ?? contextualEpisodeNumber(e.label, media?.episodes ?? null));
  const known = parsed.filter((n): n is number => n !== null);
  const reasons: string[] = [];
  if (!media) reasons.push(viable.length > 1 ? '同名の候補が複数あるため確認が必要' : exact.length ? '観測話数と候補の総話数が一致しない' : '作品名・期・篇が完全一致する候補を確認できない');
  if (parsed.some(n => n === null)) reasons.push('番号なし・特別編などの話数対応を確認する必要がある');
  if (known.length !== new Set(known).size) reasons.push('同じ話数の配信が複数あり対応確認が必要');
  if (!source.episodes.length) reasons.push('視聴履歴がない');
  if (media?.format === 'MOVIE' && ruleFor(media)?.kind!=='bundle' && (media.episodes !== 1 || source.episodes.length !== 1 || parsed[0] !== 1)) reasons.push('映画本編とAniListの話数の対応を確認する必要がある');
  if (media?.episodes === null) reasons.push('候補の総話数が不明のため確認が必要');
  if (media?.status === 'NOT_YET_RELEASED') reasons.push('未公開の候補は過去の視聴作品として自動確定しない');
  if (media && source.year && media.seasonYear && Math.abs(source.year-media.seasonYear)>1) reasons.push('DMMの制作年と候補の公開年に差があるため確認が必要');
  const rule = media ? ruleFor(media)! : {kind:'identity'} as const;
  const ready = !!media && !reasons.length;
  if (ready) reasons.push(rule.kind === 'bundle' ? `DMMの映画全編とAniList全${rule.total}話の合計時間を確認` : rule.kind === 'offset' ? `作品名・期が一致し、全${media!.episodes}話分の連続番号に${rule.offset}を適用` : '作品名・期の一致と観測話数の範囲を確認');
  return {seasonId:source.seasonId,sourceTitle:source.title,sourceSeason:source.season,state:ready?'ready':'review',
    mediaId:media?.id??null,media,rule,reasons,candidates:viable.length?viable:candidates};
}
