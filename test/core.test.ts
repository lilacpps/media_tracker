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
