import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Store } from '../src/storage/store.js';
import { automaticPlan, detectManual } from '../src/core/planner.js';
import { importAccepted, mappedEvidence, rankCandidates, validateRule } from '../src/core/mapping.js';
import { normalizeTitle } from '../src/core/normalize.js';
import type { Episode, Mapping } from '../src/core/model.js';
import { fakeMedia, fakeEntry } from './helpers.js';
const config: Mapping = { source: 'dmm_tv', target: 'anilist', scope: 'test', seasonId: 'synthetic', mediaId: 123, title: '合成', state: 'accepted', reason: '合成テスト', rule: { kind: 'identity' } };
const ep = (n: number, completed = true): Episode => ({ id: `row-${n}`, contentId: `content-${n}`, seasonId: 'synthetic', title: '合成', season: '第2期', label: `第${n}話`, episode: n, completion: completed ? 'complete' : 'incomplete', everCompleted: completed, generation: completed ? 1 : 0, lastRun: 'synthetic-run', cursorTime: null, date: null });
const options = { newPrivate: true, addDmmList: false, listAvailable: false };
test('progress uses the remote prefix and continuous evidence only', () => {
  const m = fakeMedia();
  assert.deepEqual(automaticPlan(m,null,new Set([1,2,3]),1,null,options).patch,{ progress:3,status:'CURRENT',private:true });
  assert.deepEqual(automaticPlan(m,fakeEntry(10),new Set([11,12]),1,null,options).patch,{progress:12,status:'COMPLETED'});
  assert.deepEqual(automaticPlan(m,fakeEntry(10),new Set([12]),1,null,options).patch,{});
  assert.deepEqual(automaticPlan(m,fakeEntry(10),new Set([1,2,3]),1,null,options).patch,{});
  assert.deepEqual(automaticPlan(m,null,new Set([2,3]),1,null,options).patch,{});
});

test('all episode histories complete a finished series even when the first, middle or final episode is incomplete',()=>{
  for(const stopped of [1,6,12]){
    const media=fakeMedia(),rows=Array.from({length:12},(_,i)=>ep(i+1,i+1!==stopped));
    const evidence=mappedEvidence(rows,config,media);
    const plan=automaticPlan(media,null,evidence.completed,evidence.generation,null,{...options,observedEpisodes:evidence.observed});
    assert.equal(plan.historyComplete,true);assert.deepEqual(plan.patch,{progress:12,status:'COMPLETED',private:true});
    assert.equal(evidence.completed.size,11);assert.equal(rows[stopped-1]!.completion,'incomplete');
  }
  const observed=new Set(Array.from({length:12},(_,i)=>i+1));
  assert.equal(automaticPlan(fakeMedia(),null,new Set(),0,null,{...options,observedEpisodes:observed}).patch.status,'COMPLETED');
});

test('missing episodes, duplicates, airing series and unknown totals do not qualify as full history',()=>{
  const rows=[...Array.from({length:12},(_,i)=>i+1).filter(n=>n!==6).map(n=>ep(n)),ep(5)];
  const evidence=mappedEvidence(rows,config,fakeMedia());
  const plan=automaticPlan(fakeMedia(),null,evidence.completed,evidence.generation,null,{...options,observedEpisodes:evidence.observed});
  assert.equal(plan.patch.progress,5);assert.equal(plan.patch.status,'CURRENT');assert.notEqual(plan.historyComplete,true);
  for(const media of [fakeMedia(123,{status:'RELEASING'}),fakeMedia(123,{episodes:null})]){
    const item=automaticPlan(media,null,new Set([1,2]),1,null,{...options,observedEpisodes:new Set(Array.from({length:12},(_,i)=>i+1))});
    assert.notEqual(item.patch.status,'COMPLETED');assert.notEqual(item.historyComplete,true);
  }
});

test('full-history rules respect offsets, grouped parts, segments and full-movie bundles',()=>{
  const cases:[Mapping,Episode[],ReturnType<typeof fakeMedia>][]=[
    [{...config,rule:{kind:'offset',min:7,max:12,offset:-6}},Array.from({length:6},(_,i)=>ep(i+7,false)),fakeMedia(123,{episodes:6})],
    [{...config,rule:{kind:'explicit',groups:{1:[1,2,3],2:[4]}}},[1,2,3,4].map(n=>ep(n,false)),fakeMedia(123,{episodes:2})],
    [{...config,rule:{kind:'segment',min:4,max:6,offset:-3,sourceTotal:6}},[1,2,3,4,5,6].map(n=>ep(n,false)),fakeMedia(123,{episodes:3})],
    [{...config,rule:{kind:'bundle',total:3}},[ep(1,false)],fakeMedia(123,{episodes:3,format:'MOVIE'})]
  ];
  for(const [mapping,rows,media] of cases){const e=mappedEvidence(rows,mapping,media);assert.equal(e.problems.length,0);
    assert.equal(automaticPlan(media,null,e.completed,e.generation,null,{...options,observedEpisodes:e.observed}).patch.status,'COMPLETED');
  }
  const group=cases[1]!,missing=mappedEvidence(group[1].filter(e=>e.episode!==2),group[0],group[2]);
  assert.notEqual(automaticPlan(group[2],null,missing.completed,0,null,{...options,observedEpisodes:missing.observed}).patch.status,'COMPLETED');
});

test('full-history completion fixes a full-progress CURRENT entry while preserving manual holds and unrelated fields',()=>{
  const complete={...options,observedEpisodes:new Set(Array.from({length:12},(_,i)=>i+1))};
  assert.deepEqual(automaticPlan(fakeMedia(),fakeEntry(12),new Set(),0,null,complete).patch,{status:'COMPLETED'});
  assert.deepEqual(automaticPlan(fakeMedia(),fakeEntry(12,{status:'COMPLETED'}),new Set(),0,null,complete).patch,{});
  for(const status of ['PAUSED','DROPPED','REPEATING'] as const)assert.equal(automaticPlan(fakeMedia(),fakeEntry(3,{status}),new Set(),0,null,complete).blocked,true);
  assert.equal(automaticPlan(fakeMedia(),fakeEntry(3),new Set(),0,'manual hold',complete).blocked,true);
  const lists=automaticPlan(fakeMedia(),null,new Set(),0,null,{...complete,addDmmList:true,listAvailable:true}).patch;
  assert.deepEqual(lists.customLists,['DMM TV']);assert.equal(lists.startedAt,undefined);assert.equal(lists.completedAt,undefined);
});
test('airing / unknown totals never auto-complete; planning advances; protected statuses hold', () => {
  for (const m of [fakeMedia(123,{status:'RELEASING'}),fakeMedia(123,{episodes:null})]) assert.equal(automaticPlan(m,null,new Set(Array.from({length:12},(_,i)=>i+1)),1,null,options).patch.status,'CURRENT');
  assert.equal(automaticPlan(fakeMedia(),fakeEntry(0,{status:'PLANNING'}),new Set([1]),1,null,options).patch.status,'CURRENT');
  for (const status of ['PAUSED','DROPPED','REPEATING','COMPLETED'] as const) assert.equal(automaticPlan(fakeMedia(),fakeEntry(10,{status}),new Set([11,12]),1,null,options).blocked,true);
  assert.ok(automaticPlan(fakeMedia(),fakeEntry(13),new Set([14]),1,null,options).blocked);
});
test('custom lists union, existing privacy untouched and no incidental fields', () => {
  const p = automaticPlan(fakeMedia(),fakeEntry(),new Set([11]),1,null,{...options,addDmmList:true,listAvailable:true}).patch;
  assert.deepEqual(p,{progress:11,customLists:['DMM TV','お気に入り']});
  for(const k of ['private','score','notes','repeat','startedAt','completedAt']) assert.ok(!(k in p));
  const absent = automaticPlan(fakeMedia(),null,new Set(),1,null,{...options,addDmmList:true,listAvailable:true});assert.deepEqual(absent.patch,{});
});
test('manual edit detection: creation/increase accepted, decreases/status/deletion/list removal protected', () => {
  const state = {before:fakeEntry(),hold:null,generation:1};
  assert.equal(detectManual(null,fakeEntry()),null);
  assert.equal(detectManual(state,fakeEntry(11)),null);
  assert.equal(detectManual(state,fakeEntry(11,{score:9})),null);
  for(const entry of [null,fakeEntry(9),fakeEntry(10,{status:'PAUSED'}),fakeEntry(10,{customLists:[]}),fakeEntry(10,{id:999})]) assert.ok(detectManual(state,entry));
  assert.equal(detectManual({...state,hold:'persistent'},fakeEntry(12)),'persistent');
});
test('offset -6, explicit grouped completion requires all split episodes', () => {
  const offset: Mapping = {...config,rule:{kind:'offset',offset:-6,min:7,max:12}};
  const e = mappedEvidence(Array.from({length:6},(_,i)=>ep(i+7)),offset,fakeMedia(123,{episodes:6}));
  assert.deepEqual([...e.completed],[1,2,3,4,5,6]);assert.equal(e.problems.length,0);
  const group: Mapping = {...config,rule:{kind:'explicit',groups:{1:[1,2,3],2:[4]}}};
  assert.deepEqual([...mappedEvidence([ep(1),ep(2),ep(3,false),ep(4)],group,fakeMedia()).completed],[2]);
  assert.deepEqual([...mappedEvidence([ep(1),ep(2),ep(3),ep(4)],group,fakeMedia()).completed],[1,2]);
});
test('unparsed/out-of-range/duplicate content numbers and metadata contradictions held', () => {
  for(const [episodes,mapping] of [ [[{...ep(1),episode:null,label:'特別編'}],config], [[ep(13)],config], [[ep(1),{...ep(1),contentId:'different'}],config], [[ep(1)],{...config,expectedEpisodes:6}] ] as [Episode[],Mapping][]) assert.ok(mappedEvidence(episodes,mapping,fakeMedia()).problems.length);
  assert.throws(()=>validateRule({kind:'explicit',groups:{1:[1],2:[1]}}));
  assert.throws(()=>validateRule({kind:'offset',offset:1,min:0,max:2}));
});
test('normalization retains season/year/arc and all candidates require confirmation', () => {
  assert.equal(normalizeTitle('ＡＢＣ　-第２期-'),normalizeTitle('ABC第2期'));
  assert.notEqual(normalizeTitle('合成 第1期'),normalizeTitle('合成 第2期'));
  assert.notEqual(normalizeTitle('合成 2020'),normalizeTitle('合成 2025'));
  const candidates=rankCandidates('合成アニメ 第2期','英都篇',[fakeMedia(),fakeMedia(124,{title:{native:'合成アニメ 第1期',romaji:null}})],12);
  assert.ok(candidates.every(c=>c.confidence.includes('確認')));
});
test('accepted 12 seed mappings are imported once, only mappings, never overwrite edits', () => {
  const root=mkdtempSync(resolve(tmpdir(),'media-tracker-seed-'));mkdirSync(resolve(root,'docs'));
  const mappings=Array.from({length:12},(_,i)=>({seasonId:`synthetic-${i}`,season:'合成作品',anilistId:i===11?null:100+i,anilistEpisodes:12,rule:i===11?'ignore':'normalized_exact_title'}));
  writeFileSync(resolve(root,'docs/anilist-match-100.json'),JSON.stringify({mappingReview:{status:'accepted_by_user'},mappings,rawHistory:'must not copy'}));
  const db=new Store(':memory:');assert.equal(importAccepted(db,root,'test'),12);assert.equal(db.mappings('test').filter(m=>m.state==='excluded').length,1);
  const m=db.mappings('test')[0]!;db.putMapping({...m,state:'held'});assert.equal(importAccepted(db,root,'test'),0);assert.equal(db.mappings('test')[0]?.state,'held');assert.equal(db.episodes('test').length,0);db.close();
});

test('start date comes from the mapped first episode, including offsets and grouped parts', () => {
  const dated = (n: number, date: string | null, complete = true) => ({ ...ep(n, complete), date });
  assert.equal(mappedEvidence([dated(1,'2025-01-02'),dated(2,'2025-01-01')],config,fakeMedia()).firstEpisodeCompletedOn,'2025-01-02');
  const offset: Mapping = {...config,rule:{kind:'offset',offset:-6,min:7,max:12}};
  assert.equal(mappedEvidence([dated(7,'2025-02-03')],offset,fakeMedia()).firstEpisodeCompletedOn,'2025-02-03');
  const group: Mapping = {...config,rule:{kind:'explicit',groups:{1:[1,2,3]}}};
  assert.equal(mappedEvidence([dated(1,'2025-01-01'),dated(2,'2025-01-03'),dated(3,'2025-01-02')],group,fakeMedia()).firstEpisodeCompletedOn,'2025-01-03');
  for(const rows of [[dated(1,'2025-01-01'),dated(2,null),dated(3,'2025-01-02')],[dated(1,'2025-01-01'),dated(2,'2025-01-03',false),dated(3,'2025-01-02')]]) {
    assert.equal(mappedEvidence(rows,group,fakeMedia()).firstEpisodeCompletedOn,null);
  }
  assert.equal(mappedEvidence([dated(1,'2025-02-30')],config,fakeMedia()).firstEpisodeCompletedOn,null);
});

test('automatic sync fills empty start dates, backfills completed entries, and preserves existing/partial dates and protected states', () => {
  const dates = {...options,firstEpisodeCompletedOn:'2025-01-02'};
  const blank = {year:null,month:null,day:null};
  assert.deepEqual(automaticPlan(fakeMedia(),null,new Set([1]),1,null,dates).patch.startedAt,{year:2025,month:1,day:2});
  const done = fakeEntry(12,{status:'COMPLETED',startedAt:blank});
  assert.deepEqual(automaticPlan(fakeMedia(),done,new Set([1]),1,null,dates).patch,{startedAt:{year:2025,month:1,day:2}});
  assert.ok(!('startedAt' in automaticPlan(fakeMedia(),fakeEntry(),new Set([1,11]),1,null,dates).patch));
  assert.ok(!('startedAt' in automaticPlan(fakeMedia(),fakeEntry(10,{startedAt:{year:2025,month:null,day:null}}),new Set([1]),1,null,dates).patch));
  assert.ok(!('startedAt' in automaticPlan(fakeMedia(),fakeEntry(10,{startedAt:blank}),new Set([2]),1,null,dates).patch));
  assert.ok(!('startedAt' in automaticPlan(fakeMedia(),done,new Set([1]),1,null,{...dates,firstEpisodeCompletedOn:null}).patch));
  assert.ok(!('startedAt' in automaticPlan(fakeMedia(),{...done,completedAt:{year:2024,month:12,day:31}},new Set([1]),1,null,dates).patch));
  assert.ok(automaticPlan(fakeMedia(),fakeEntry(10,{status:'PAUSED',startedAt:blank}),new Set([1]),1,null,dates).blocked);
  assert.ok(detectManual({before:fakeEntry(),hold:null,generation:1},fakeEntry(10,{startedAt:blank})));
});
