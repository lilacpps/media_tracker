import { equal, type Entry, type Patch, type PlanItem, type SyncState, type Media } from './model.js';
import { dateValue, hasDate } from './dates.js';
export function detectManual(previous: SyncState | null, current: Entry | null): string | null {
  if (previous?.hold) return previous.hold;
  const old = previous?.before;
  if (!old) return null;
  if (!current) return '公式側で削除されたため手動優先';
  if (current.id !== old.id) return '公式側で削除・再登録された可能性';
  if (current.progress < old.progress) return '公式側で進捗が減少したため手動優先';
  if (current.status !== old.status) return '公式側で状態が変更されたため手動優先';
  if (old.customLists.some(x => !current.customLists.includes(x))) return '公式側でカスタムリストが除去されたため手動優先';
  if (hasDate(old.startedAt) && !hasDate(current.startedAt)) return '公式側で開始日が削除されたため手動優先';
  return null;
}
export function automaticPlan(media: Media, before: Entry | null, completed: Set<number>, generation: number, hold: string | null, options: { newPrivate: boolean; addDmmList: boolean; listAvailable: boolean; firstEpisodeCompletedOn?: string | null; observedEpisodes?: ReadonlySet<number> }): PlanItem {
  const item: PlanItem = { media, before, patch: {}, reasons: [], blocked: false, generation, manual: false };
  // Partial rewatches can reset DMM's resume flag. The user's completion rule
  // accepts full episode-history coverage for finished series, while retaining
  // the raw completion/date evidence and the manual holds checked below.
  const historyComplete=media.status==='FINISHED'&&media.episodes!==null&&Array.from({length:media.episodes},(_,i)=>i+1).every(n=>options.observedEpisodes?.has(n));
  if(historyComplete)item.historyComplete=true;
  if (hold) { item.blocked = true; item.reasons.push(hold); return item; }
  const alreadyCompleted = before?.status === 'COMPLETED' && media.episodes !== null && before.progress === media.episodes;
  if (before && !['CURRENT', 'PLANNING'].includes(before.status) && !alreadyCompleted) {
    item.blocked = true; item.reasons.push(`既存${before.status}は個別の手動確認が必要`); return item;
  }
  let progress = before?.progress ?? 0;
  if (media.episodes !== null && progress > media.episodes) { item.blocked = true; item.reasons.push('公式進捗と総話数が矛盾'); return item; }
  if(historyComplete)progress=media.episodes!;
  else while (completed.has(progress + 1)) progress++;
  if (media.episodes !== null && progress > media.episodes) { item.blocked = true; item.reasons.push('候補が総話数を超える'); return item; }
  const advances = progress > (before?.progress ?? 0);
  if (advances || historyComplete && before?.status!=='COMPLETED') {
    if(advances)item.patch.progress = progress;
    const status = media.status === 'FINISHED' && media.episodes !== null && progress === media.episodes ? 'COMPLETED' : 'CURRENT';
    if (!before || before.status !== status) item.patch.status = status;
    if (!before) item.patch.private = options.newPrivate;
    item.reasons.push(historyComplete?`全${media.episodes}話分の視聴履歴がそろっているため、DMMの完了フラグにかかわらず全話・COMPLETEDと判定`:`公式進捗${before?.progress ?? 0}から連続完了の証拠で${progress}へ前進`);
  } else item.reasons.push(alreadyCompleted ? '既に全話完了登録済み。進捗・状態を保持' : '連続する新しい完了証拠なし（巻き戻し・飛び越しなし）');
  if (completed.has(1) && !hasDate(before?.startedAt) && (before || advances)) {
    const start = dateValue(options.firstEpisodeCompletedOn);
    const end = before?.completedAt;
    const endText = end?.year && end.month && end.day ? `${String(end.year).padStart(4, '0')}-${String(end.month).padStart(2, '0')}-${String(end.day).padStart(2, '0')}` : null;
    if (start && (!endText || options.firstEpisodeCompletedOn! <= endText)) {
      item.patch.startedAt = start;
      item.reasons.push(`開始日未設定: 第1話の完了済み履歴日 ${options.firstEpisodeCompletedOn}（日本時間）を設定`);
    } else item.reasons.push(start ? '第1話の履歴日が既存の完了日より後のため開始日は未設定のまま' : '第1話の完了済み履歴の日付がないため開始日は未設定のまま');
  }
  if (!alreadyCompleted && options.addDmmList && (completed.size > 0 || historyComplete) && (before || advances)) {
    if (options.listAvailable) {
      const lists = [...new Set([...(before?.customLists ?? []), 'DMM TV'])].sort();
      if (!equal(lists, [...(before?.customLists ?? [])].sort())) item.patch.customLists = lists;
    } else item.reasons.push('DMM TVリスト未作成: AniList公式設定から作成後に再プレビュー');
  }
  return item;
}
export function patchMatches(current: Entry | null, patch: Patch): boolean {
  if (!current) return false;
  return Object.entries(patch).every(([key, value]) => key === 'customLists' ? equal([...current.customLists].sort(), [...value as string[]].sort()) : equal(current[key as keyof Entry], value));
}
export function changedPatch(before: Entry | null, desired: Patch): Patch {
  return Object.fromEntries(Object.entries(desired).filter(([k,v]) => !before || !equal(before[k as keyof Entry], v))) as Patch;
}
export function concurrentChange(before: Entry | null, now: Entry | null, patch: Patch): boolean {
  if (!before || !now) return before !== now;
  const keys = new Set(['id','progress','status','private','customLists', ...Object.keys(patch)]);
  if (patch.startedAt) keys.add('completedAt');
  return [...keys].some(k => !equal(before[k as keyof Entry], now[k as keyof Entry]));
}
