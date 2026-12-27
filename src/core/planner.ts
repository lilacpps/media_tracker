import { equal, type Entry, type Patch, type PlanItem, type SyncState, type Media } from './model.js';
export function detectManual(previous: SyncState | null, current: Entry | null): string | null {
  if (previous?.hold) return previous.hold;
  const old = previous?.before;
  if (!old) return null;
  if (!current) return '公式側で削除されたため手動優先';
  if (current.id !== old.id) return '公式側で削除・再登録された可能性';
  if (current.progress < old.progress) return '公式側で進捗が減少したため手動優先';
  if (current.status !== old.status) return '公式側で状態が変更されたため手動優先';
  if (old.customLists.some(x => !current.customLists.includes(x))) return '公式側でカスタムリストが除去されたため手動優先';
  return null;
}
export function automaticPlan(media: Media, before: Entry | null, completed: Set<number>, generation: number, hold: string | null, options: { newPrivate: boolean; addDmmList: boolean; listAvailable: boolean }): PlanItem {
  const item: PlanItem = { media, before, patch: {}, reasons: [], blocked: false, generation, manual: false };
  if (hold) { item.blocked = true; item.reasons.push(hold); return item; }
  if (before?.status === 'COMPLETED' && media.episodes !== null && before.progress === media.episodes) {
    item.reasons.push('既に全話完了登録済み。既存値を保持（mutationなし）'); return item;
  }
  if (before && !['CURRENT', 'PLANNING'].includes(before.status)) {
    item.blocked = true; item.reasons.push(`既存${before.status}は個別の手動確認が必要`); return item;
  }
  let progress = before?.progress ?? 0;
  if (media.episodes !== null && progress > media.episodes) { item.blocked = true; item.reasons.push('公式進捗と総話数が矛盾'); return item; }
  while (completed.has(progress + 1)) progress++;
  if (media.episodes !== null && progress > media.episodes) { item.blocked = true; item.reasons.push('候補が総話数を超える'); return item; }
  const advances = progress > (before?.progress ?? 0);
  if (advances) {
    item.patch.progress = progress;
    const status = media.status === 'FINISHED' && media.episodes !== null && progress === media.episodes ? 'COMPLETED' : 'CURRENT';
    if (!before || before.status !== status) item.patch.status = status;
    if (!before) item.patch.private = options.newPrivate;
    item.reasons.push(`公式進捗${before?.progress ?? 0}から連続完了の証拠で${progress}へ前進`);
  } else item.reasons.push('連続する新しい完了証拠なし（巻き戻し・飛び越しなし）');
  if (options.addDmmList && completed.size > 0 && (before || advances)) {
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
  return [...keys].some(k => !equal(before[k as keyof Entry], now[k as keyof Entry]));
}
