import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { contextualEpisodeNumber, episodeNumber } from '../src/core/normalize.js';
import { matchingQueries, proposeMapping, type MatchingSeason } from '../src/core/auto-mapping.js';
import { Service } from '../src/core/service.js';
import { Store } from '../src/storage/store.js';
import { SafeError } from '../src/core/model.js';
import { fakeMedia, MockTarget } from './helpers.js';
import { mergeDmmDetail } from '../src/sources/dmm_tv/details.js';
import { expandedMappings, mappedEvidence, mappingCoverage, validateRule } from '../src/core/mapping.js';

const season = (overrides: Partial<MatchingSeason> = {}): MatchingSeason => ({ seasonId:'synthetic-season',title:'合成アニメ 第2期',season:'合成アニメ 第2期',
  episodes:Array.from({length:12},(_,i)=>({label:`第${i+1}話`,number:i+1,completed:true})),...overrides });

test('episode labels support kanji and explicit prefixes without guessing trailers, ranges or blank labels',()=>{
  for(const [label,number] of [['第一話',1],['第十二話',12],['第三十六章',36],['第七夜',7],['第8条　',8],['Episode05',5],['EPISODE：10',10],['Epi.4',4],['Act.01',1],['3.',3],['12',12],['CODE:101',101],['CODE:X-2',2]] as const)assert.equal(episodeNumber(label),number);
  for(const label of ['','予告編','PV','Episode 1&2','特別編','十十二','第0話'])assert.equal(episodeNumber(label),null);
  assert.equal(contextualEpisodeNumber('最終話',13),13);assert.equal(contextualEpisodeNumber('最終話',null),null);
  assert.equal(contextualEpisodeNumber('前編',2),1);assert.equal(contextualEpisodeNumber('後編',2),2);assert.equal(contextualEpisodeNumber('後編',12),null);
});

test('auto mapping requires a unique season-specific title, valid episode coverage, and a released candidate',()=>{
  assert.equal(proposeMapping(season(),[fakeMedia()]).state,'ready');
  assert.equal(proposeMapping(season(),[fakeMedia(),fakeMedia(124)]).state,'review');
  assert.equal(proposeMapping(season({season:'第3期'}),[fakeMedia()]).state,'review');
  assert.equal(proposeMapping(season(),[fakeMedia(123,{episodes:11})]).state,'review');
  assert.equal(proposeMapping(season(),[fakeMedia(123,{status:'NOT_YET_RELEASED'})]).state,'review');
  assert.equal(proposeMapping(season({episodes:[{label:'',number:null,completed:true}]}),[fakeMedia()]).state,'review');
  const movie=fakeMedia(123,{episodes:1,format:'MOVIE'});
  assert.equal(proposeMapping(season({episodes:[{label:'',number:null,completed:true}]}),[movie]).state,'review');
  assert.equal(proposeMapping(season({episodes:[{label:'1',number:1,completed:true}]}),[{...movie,episodes:4}]).state,'review');
  const queries=matchingQueries(season({season:'第1・2期'}));
  assert.ok(queries.every(q=>q!=='第1・2期'));assert.ok(queries[0]?.includes('合成アニメ'));
});

test('a full contiguous offset is inferred but partial out-of-range history is never shifted to fit',()=>{
  const source=season({episodes:Array.from({length:10},(_,i)=>({label:`第${i+27}章`,number:null,completed:true}))});
  const result=proposeMapping(source,[fakeMedia(123,{episodes:10})]);
  assert.equal(result.state,'ready');assert.deepEqual(result.rule,{kind:'offset',offset:-26,min:27,max:36});
  assert.equal(proposeMapping({...source,episodes:source.episodes.slice(0,4)},[fakeMedia(123,{episodes:10})]).state,'review');
});

test('edition suffixes and Greek Z spelling normalize while distinct seasons and variants remain distinguishable',()=>{
  const source=season({title:'合成アニメ 第2期【オンエア版】',season:'合成アニメ 第2期【オンエア版】'});
  assert.equal(proposeMapping(source,[fakeMedia()]).state,'ready');
  const greek=season({title:'合成Zアニメ',season:'合成Zアニメ'});
  assert.equal(proposeMapping(greek,[fakeMedia(123,{title:{native:'合成Ζアニメ',romaji:null}})]).state,'ready');
});

test('mixed Japanese/Latin titles and OVA/TV labels match without confusing adaptations or extra seasons',()=>{
  const hybrid=season({title:'合成作品 XENOGLOSSIA',season:'合成作品 XENOGLOSSIA'});
  assert.equal(proposeMapping(hybrid,[fakeMedia(123,{title:{native:'合成作品 ゼノグラシア',romaji:'Synthetic XENOGLOSSIA'}})]).state,'ready');
  const ova=season({title:'合成 OVA',season:'合成 OVA2',episodes:[1,2,3,4].map(n=>({label:`第${n}話`,number:n,completed:true}))});
  const variants=[fakeMedia(123,{episodes:4,format:'OVA',title:{native:'合成2',romaji:'Synthetic 2'}}),fakeMedia(124,{episodes:26,format:'TV',title:{native:'合成 (TV)',romaji:'Synthetic TV'}})];
  assert.equal(proposeMapping(ova,variants).mediaId,123);
  assert.equal(proposeMapping({...hybrid,isAnime:false},[fakeMedia()]).state,'excluded');
  assert.equal(proposeMapping({...season(),year:2010},[fakeMedia()]).state,'review');
});

test('DMM metadata uses the episode number rather than part number and strips unrelated account fields',()=>{
  const empty={seasonId:'source',title:'',season:'',year:null,categories:[],episodes:[],url:'https://example.invalid',at:0};
  const detail=mergeDmmDetail(empty,{id:'source',titleName:'合成',productionYear:2025,categories:[{name:'アニメ'}],hasBookmark:true,
    episodes:{edges:[{node:{id:'main',seasonId:'source',episodeTitle:'本編',episodeNumberName:'',episodeNumber:3,playInfo:{parts:[{number:1}],token:'synthetic-private'}}},
      {node:{id:'preview',seasonId:'source',episodeTitle:'予告編',episodeNumber:1}}]}});
  assert.equal(detail.episodes[0]?.number,3);assert.equal(detail.episodes[1]?.preview,true);
  assert.ok(!JSON.stringify(detail).includes('synthetic-private'));assert.ok(!JSON.stringify(detail).includes('hasBookmark'));
  assert.deepEqual(mergeDmmDetail(empty,{id:'different',titleName:'wrong'}),empty);
  const db=new Store(':memory:');
  try{
    db.saveRows('test','r',[{id:'r',contentId:'main',seasonId:'source',title:'合成',season:'合成',label:'',episode:null,completion:'complete',date:null,cursorTime:null}]);
    db.set('dmmDetail:source',detail);assert.equal(db.episodes('test')[0]?.episode,3);
  }finally{db.close();}
});

test('a whole anthology movie maps to all catalogue episodes only when its full runtime matches',()=>{
  const source=season({singleEpisode:true,durationSeconds:3600,episodes:[{label:'',number:1,completed:true}]});
  const media=fakeMedia(123,{format:'MOVIE',episodes:3,duration:20});
  const proposal=proposeMapping(source,[media]);assert.equal(proposal.state,'ready');assert.deepEqual(proposal.rule,{kind:'bundle',total:3});
  assert.equal(proposeMapping({...source,durationSeconds:120},[media]).state,'review');
  assert.equal(proposeMapping({...source,singleEpisode:false},[media]).state,'review');
  const mapping={source:'dmm_tv' as const,target:'anilist' as const,scope:'test',seasonId:'synthetic-season',mediaId:123,state:'accepted' as const,rule:proposal.rule,title:'合成',reason:'合成'};
  const episode={id:'row',contentId:'content',seasonId:'synthetic-season',title:'合成',season:'合成',label:'',episode:1,completion:'complete' as const,everCompleted:true,generation:1,lastRun:'run',cursorTime:null,date:'2025-01-02'};
  const evidence=mappedEvidence([episode],mapping,media);assert.deepEqual([...evidence.completed],[1,2,3]);assert.equal(evidence.problems.length,0);assert.equal(evidence.firstEpisodeCompletedOn,'2025-01-02');
  assert.equal(mappedEvidence([{...episode,everCompleted:false,completion:'incomplete'}],mapping,media).completed.size,0);
  assert.throws(()=>validateRule({kind:'bundle',total:1}));
});

function fixture() {
  const root=mkdtempSync(resolve(tmpdir(),'media-tracker-auto-match-'));mkdirSync(resolve(root,'.local'));
  const db=new Store(':memory:'),target=new MockTarget();
  const service=new Service(db,{cdp:'http://127.0.0.1:9222',scope:'test',profileLabel:'合成',profileConfirmed:true,newPrivate:true,dmmList:false},target,root,false,
    async(_origin,seasonId)=>({seasonId,title:'合成アニメ 第2期',season:'合成アニメ 第2期',year:2025,categories:['アニメ'],episodes:[],url:'https://example.invalid',at:Date.now()}));
  function rows(id:string,title='合成アニメ 第2期') {
    db.saveRows('test','synthetic-run',Array.from({length:12},(_,i)=>({id:`${id}-${i}`,contentId:`${id}-content-${i}`,seasonId:id,title,season:title,label:`第${i+1}話`,episode:i+1,completion:'complete' as const,cursorTime:null,date:null})));
  }
  const cleanup=()=>{db.close();if(!resolve(root).startsWith(resolve(tmpdir())+sep))throw Error('Unexpected test directory');rmSync(root,{recursive:true,force:true});};
  return {root,db,target,service,rows,cleanup};
}

test('automatic resolution requires search consent, preserves manual states and never writes AniList entries',async()=>{
  const f=fixture();
  try {
    for(const id of ['accepted','held','excluded','new'])f.rows(id);
    for(const state of ['accepted','held','excluded'] as const)f.db.putMapping({source:'dmm_tv',target:'anilist',scope:'test',seasonId:state,mediaId:state==='accepted'?999:null,state,rule:{kind:'identity'},title:'手動設定',reason:'保存済み'});
    let searches=0;const original=f.target.search.bind(f.target);f.target.search=async()=>{searches++;return original();};
    await assert.rejects(f.service.resolveMappings({}),/MATCHING_SEARCH_CONSENT_REQUIRED/);assert.equal(searches,0);
    const result:any=await f.service.resolveMappings({confirm:true});
    assert.equal(result.resolved.length,1);assert.equal(result.resolved[0].seasonId,'new');assert.equal(searches,1);
    assert.equal(f.db.mappings('test').length,4);assert.equal(f.target.writes.length,0);
    const again:any=await f.service.resolveMappings({confirm:true});assert.equal(again.total,0);assert.equal(searches,1);
  } finally { f.cleanup(); }
});

test('duplicate source editions are held, and a new series can reuse a cached public search',async()=>{
  const f=fixture();
  try {
    f.rows('first');f.rows('second');let searches=0;f.target.search=async()=>{searches++;return [fakeMedia()];};
    const result:any=await f.service.resolveMappings({confirm:true});
    assert.equal(result.resolved.length,1);assert.equal(result.review.length,1);assert.equal(searches,1);
    assert.ok(result.review[0].reasons.some((r:string)=>r.includes('別のDMMシーズン')));assert.equal(f.target.writes.length,0);
  } finally { f.cleanup(); }
});

test('cancellation and rate limits stop resolution without inventing mappings or replaying writes',async()=>{
  for(const mode of ['cancel','rate']){
    const f=fixture();
    try{
      f.rows('first');f.rows('second');let searches=0;
      f.target.search=async()=>{searches++;if(mode==='rate')throw new SafeError('ANILIST_RATE_LIMITED');f.service.cancel();return [fakeMedia()];};
      const result:any=await f.service.resolveMappings({confirm:true});
      assert.equal(searches,1);assert.equal(f.db.mappings('test').length,0);assert.equal(f.target.writes.length,0);
      assert.equal(result.cancelled,mode==='cancel');assert.equal(result.errors.length,mode==='rate'?1:0);
    }finally{f.cleanup();}
  }
});

test('official non-anime classification excludes a source without sending its title to AniList',async()=>{
  const f=fixture();
  try{
    f.rows('drama');let searched=false;f.target.search=async()=>{searched=true;return [fakeMedia()];};
    const service=new Service(f.db,f.service.config,f.target,f.root,false,async(_origin,seasonId)=>({seasonId,title:'合成',season:'合成',year:2025,categories:['国内ドラマ'],episodes:[],url:'https://example.invalid',at:Date.now()}));
    const result:any=await service.resolveMappings({confirm:true});assert.equal(result.excluded.length,1);assert.equal(searched,false);assert.equal(f.target.writes.length,0);
  }finally{f.cleanup();}
});

test('DMM metadata rate limiting stops subsequent lookups and persists the retry time',async()=>{
  const f=fixture();
  try{
    f.rows('first');f.rows('second');let requests=0;
    const service=new Service(f.db,f.service.config,f.target,f.root,false,async()=>{requests++;throw new SafeError('DMM_RATE_LIMITED',60000);});
    const result:any=await service.resolveMappings({confirm:true});assert.equal(requests,1);assert.equal(result.errors[0].error,'DMM_RATE_LIMITED');
    assert.ok(f.db.get('dmmRetryAt:test',0)>Date.now());await assert.rejects(service.resolveMappings({confirm:true}),/DMM_RATE_LIMITED/);
  }finally{f.cleanup();}
});

test('a combined season splits into separate targets with independent progress and episode-one dates',async()=>{
  const f=fixture();
  try{
    f.rows('combined');f.target.metadata.set(123,fakeMedia(123,{episodes:10}));f.target.metadata.set(124,fakeMedia(124,{episodes:2,format:'OVA'}));
    f.db.saveRows('test','dated',[{id:'date-11',contentId:'combined-content-10',seasonId:'combined',title:'合成',season:'合成',label:'第11話',episode:11,completion:'complete',date:'2025-02-03',cursorTime:null}]);
    await f.service.setMapping({seasonId:'combined',mediaId:123,state:'accepted',confirm:true,rule:{kind:'segment',min:1,max:10,offset:0,sourceTotal:12},
      additionalTargets:[{mediaId:124,rule:{kind:'segment',min:11,max:12,offset:-10,sourceTotal:12}}]});
    const plan=await f.service.plan();assert.equal(plan.items.length,2);
    assert.deepEqual(plan.items.map(i=>[i.media.id,i.patch.progress,i.blocked]),[[123,10,false],[124,2,false]]);
    assert.deepEqual(plan.items[1]!.patch.startedAt,{year:2025,month:2,day:3});assert.equal(f.target.writes.length,0);
    const mapping=f.db.mappings('test')[0]!;assert.equal(expandedMappings([mapping]).length,2);
    assert.deepEqual(mappingCoverage(f.db.episodes('test'),mapping),[]);
    f.db.saveRows('test','new',[{id:'bonus',contentId:'bonus',seasonId:'combined',title:'合成',season:'合成',label:'第13話',episode:13,completion:'complete',date:null,cursorTime:null}]);
    const blocked=await f.service.plan();assert.ok(blocked.items.every(i=>i.blocked&&Object.keys(i.patch).length===0));
    await assert.rejects(f.service.setMapping({...mapping,confirm:true}),/INVALID_SPLIT_COVERAGE/);
  }finally{f.cleanup();}
});

test('only explicitly confirmed source merges combine completion and the earliest first-episode date',async()=>{
  const f=fixture();
  try{
    f.rows('first');f.rows('second');f.target.metadata.set(123,fakeMedia(123,{episodes:24}));
    for(const [id,date] of [['first','2025-02-03'],['second','2025-01-02']]) f.db.saveRows('test','dated',[
      {id:`${id}-date`,contentId:`${id}-content-0`,seasonId:id!,title:'合成',season:'合成',label:'第1話',episode:1,completion:'complete',date:date!,cursorTime:null}]);
    const base={mediaId:123,state:'accepted',confirm:true};
    await f.service.setMapping({...base,seasonId:'first',rule:{kind:'identity'}});
    await f.service.setMapping({...base,seasonId:'second',rule:{kind:'offset',min:1,max:12,offset:12}});
    assert.equal((await f.service.plan()).items.length,0);
    for(const mapping of f.db.mappings('test'))f.db.putMapping({...mapping,mergeKey:'synthetic-merge'});
    const plan=await f.service.plan();assert.equal(plan.items.length,1);assert.equal(plan.items[0]!.patch.progress,24);assert.equal(plan.items[0]!.blocked,false);
    assert.deepEqual(plan.items[0]!.patch.startedAt,{year:2025,month:2,day:3});
    // A different delivery edition may repeat episode numbers, but its evidence
    // is merged only after each individual source has passed validation.
    for(const mapping of f.db.mappings('test'))f.db.putMapping({...mapping,rule:{kind:'identity'},expectedEpisodes:12});
    f.target.metadata.set(123,fakeMedia());
    const editions=await f.service.plan();assert.equal(editions.items.length,1);assert.equal(editions.items[0]!.patch.progress,12);assert.equal(editions.items[0]!.blocked,false);
    assert.deepEqual(editions.items[0]!.patch.startedAt,{year:2025,month:1,day:2});
    assert.equal(f.target.writes.length,0);
  }finally{f.cleanup();}
});

test('split validation rejects gaps, overlaps, duplicate targets and mismatched source totals',async()=>{
  const f=fixture();
  try{
    f.rows('combined');f.target.metadata.set(124,fakeMedia(124,{episodes:2}));
    const primary={kind:'segment',min:1,max:10,offset:0,sourceTotal:12};
    for(const [id,rule] of [[124,{kind:'segment',min:10,max:12,offset:-9,sourceTotal:12}],[124,{kind:'segment',min:12,max:12,offset:-11,sourceTotal:12}],
      [123,{kind:'segment',min:11,max:12,offset:-10,sourceTotal:12}],[124,{kind:'segment',min:11,max:12,offset:-10,sourceTotal:13}]] as const){
      await assert.rejects(f.service.setMapping({seasonId:'combined',mediaId:123,state:'accepted',confirm:true,rule:primary,additionalTargets:[{mediaId:id,rule}]}),/INVALID_SPLIT_COVERAGE/);
    }
    await f.service.setMapping({seasonId:'combined',state:'excluded',confirm:true,additionalTargets:[],mergeKey:''});
    assert.equal(f.db.mappings('test')[0]!.state,'excluded');
  }finally{f.cleanup();}
});
