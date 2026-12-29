import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Store, acquireLock } from '../src/storage/store.js';
import { Service, parseMediaId } from '../src/core/service.js';
import type { Config } from '../src/config.js';
import { SafeError } from '../src/core/model.js';
import { fakeMedia, fakeEntry, MockTarget } from './helpers.js';
const config: Config = {cdp:'http://127.0.0.1:9222',scope:'test',profileLabel:'合成',profileConfirmed:true,newPrivate:true,dmmList:false};
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};}
function setup(path=':memory:') {
  const db=new Store(path), target=new MockTarget(), service=new Service(db,config,target,process.cwd(),true);
  db.putMapping({source:'dmm_tv',target:'anilist',scope:'test',seasonId:'s',mediaId:123,state:'accepted',rule:{kind:'identity'},title:'合成',reason:'合成'});
  db.saveRows('test','r',[1,2,3,4,5,6,7,8,9,10,11,12].map(n=>({id:`r${n}`,contentId:`c${n}`,seasonId:'s',title:'合成',season:'第1期',label:`第${n}話`,episode:n,completion:'complete',cursorTime:null,date:null})));
  db.saveRun('test','r','end',{count:12});return {db,target,service};
}

test('preview reports the active phase and completed/total counts, and a second request cannot overwrite them',async()=>{
  const {db,target,service}=setup();
  const first=deferred(),second=deferred(),releaseFirst=deferred(),releaseSecond=deferred();
  const original=target.media.bind(target);
  db.putMapping({...db.mappings('test')[0]!,seasonId:'second',mediaId:124});
  db.saveRows('test','r',[{id:'second',contentId:'second',seasonId:'second',title:'合成2',season:'合成2',label:'第1話',episode:1,completion:'complete',date:null,cursorTime:null}]);
  target.metadata.set(124,fakeMedia(124));
  target.media=async id=>{if(id===123){first.resolve();await releaseFirst.promise;}else{second.resolve();await releaseSecond.promise;}return original(id);};
  const running=service.plan();
  try{
    await first.promise;let status=service.status() as any;
    assert.equal(status.busy,true);assert.equal(status.progress.kind,'plan');assert.equal(status.progress.count,0);assert.equal(status.progress.total,2);assert.ok(status.progress.phase.includes('登録内容'));assert.ok(status.progress.elapsedMs>=0);
    const before=service.progress;await assert.rejects(service.plan(),/OPERATION_IN_PROGRESS/);assert.equal(service.progress,before);
    releaseFirst.resolve();await second.promise;status=service.status() as any;assert.equal(status.progress.count,1);assert.equal(status.progress.total,2);
    releaseSecond.resolve();const plan=await running;assert.equal(plan.items.length,2);assert.equal((service.status() as any).busy,false);assert.equal((service.status() as any).progress,null);assert.equal(target.writes.length,0);
  }finally{releaseFirst.resolve();releaseSecond.resolve();await running.catch(()=>{});db.close();}
});

test('failed preview clears progress and unlocks the next operation',async()=>{
  const {db,target,service}=setup();
  try{
    target.fail='list';await assert.rejects(service.plan(),/ANILIST_GRAPHQL_OR_HTTP_ERROR/);
    assert.equal((service.status() as any).busy,false);assert.equal((service.status() as any).progress,null);
    target.fail=null;assert.equal((await service.plan()).items.length,1);assert.equal(target.writes.length,0);
  }finally{db.close();}
});

test('registration progress distinguishes verification reads from a completed write',async()=>{
  const {db,target,service}=setup();const entered=deferred(),release=deferred();
  const plan=await service.plan(),original=target.media.bind(target);
  target.media=async id=>{if(target.writes.length){entered.resolve();await release.promise;}return original(id);};
  const running=service.apply(approved(plan));
  try{
    await entered.promise;const status=service.status() as any;
    assert.equal(status.progress.kind,'apply');assert.equal(status.progress.count,0);assert.equal(status.progress.total,1);assert.ok(status.progress.phase.includes('読み戻し'));assert.equal(target.writes.length,1);
    release.resolve();const result:any=await running;assert.equal(result.results[0].status,'verified');assert.equal((service.status() as any).progress,null);
  }finally{release.resolve();await running.catch(()=>{});db.close();}
});

function incompleteFixture(){
  const db=new Store(':memory:'),target=new MockTarget(),service=new Service(db,config,target,process.cwd(),true);
  target.metadata.set(123,fakeMedia(123,{episodes:5}));target.entries.set(123,fakeEntry(2,{startedAt:{year:null,month:null,day:null}}));
  db.putMapping({source:'dmm_tv',target:'anilist',scope:'test',seasonId:'s',mediaId:123,state:'accepted',rule:{kind:'identity'},title:'合成',reason:'合成'});
  db.saveRows('test','r',[1,2,3,5].map(n=>({id:'r'+n,contentId:'c'+n,seasonId:'s',title:'合成',season:'合成',label:`第${n}話`,episode:n,completion:n===3?'incomplete' as const:n===5?'unknown' as const:'complete' as const,date:n===1?'2025-01-02':null,cursorTime:null})));
  db.saveRun('test','r','end',{count:4,partial:false});return {db,target,service};
}

test('preview separates DMM incomplete, unknown and missing history without claiming the user did not watch',async()=>{
  const {db,target,service}=incompleteFixture();
  try{const plan=await service.plan(),item=plan.items[0]!;
    assert.deepEqual(item.evidence,{total:5,completed:[1,2],missingHistory:[4],incomplete:[3],unknown:[5]});
    assert.equal(item.patch.progress,undefined);assert.equal(item.patch.status,undefined);assert.ok(item.reasons.some(r=>r.includes('DMMが未完了')));assert.equal(target.writes.length,0);
  }finally{db.close();}
});

test('automatic service completes all observed episodes including an incomplete first and last without rewriting DMM evidence',async()=>{
  const {db,target,service}=incompleteFixture();
  try{
    db.saveRows('test','r',[{id:'r4',contentId:'c4',seasonId:'s',title:'合成',season:'合成',label:'第4話',episode:4,completion:'incomplete',date:null,cursorTime:null}]);
    const before=JSON.stringify(db.episodes('test')),plan=await service.plan(),item=plan.items[0]!;
    assert.equal(item.historyComplete,true);assert.equal(item.manual,false);assert.equal(item.patch.progress,5);assert.equal(item.patch.status,'COMPLETED');
    assert.deepEqual(item.evidence!.incomplete,[3,4]);assert.deepEqual(item.evidence!.unknown,[5]);assert.equal(JSON.stringify(db.episodes('test')),before);assert.equal(target.writes.length,0);
  }finally{db.close();}
});

test('user-confirmed completion makes a reviewable manual plan while preserving DMM evidence and existing fields',async()=>{
  const {db,target,service}=incompleteFixture();
  try{const original=await service.plan(),before=JSON.stringify(db.episodes('test'));
    await assert.rejects(service.confirmedCompletionPlan({planId:original.id,selected:[123]}),/WATCHED_ALL_CONFIRMATION_REQUIRED/);
    const manual=await service.confirmedCompletionPlan({planId:original.id,selected:[123],confirmWatched:true});
    assert.equal(target.writes.length,0);assert.equal(manual.partial,false);assert.equal(manual.items[0]!.manual,true);assert.equal(manual.items[0]!.confirmedComplete,true);
    assert.equal(manual.items[0]!.patch.progress,5);assert.equal(manual.items[0]!.patch.status,'COMPLETED');assert.equal(manual.items[0]!.patch.private,undefined);
    assert.deepEqual(manual.items[0]!.patch.startedAt,{year:2025,month:1,day:2});assert.equal(JSON.stringify(db.episodes('test')),before);
    await service.apply(approved(manual));assert.equal(target.writes.length,1);assert.equal(target.entries.get(123)!.status,'COMPLETED');assert.equal(target.entries.get(123)!.score,8);assert.equal(JSON.stringify(db.episodes('test')),before);
    assert.ok(db.state(77,123)!.hold);assert.equal((await service.plan()).items[0]!.blocked,true);
  }finally{db.close();}
});

test('confirmed completion refuses unknown selections, changed totals, accounts and stale previews',async()=>{
  const {db,target,service}=incompleteFixture();
  try{const original=await service.plan(),body={planId:original.id,selected:[123],confirmWatched:true};
    await assert.rejects(service.confirmedCompletionPlan({...body,selected:[999]}),/INVALID_COMPLETION_SELECTION/);
    target.metadata.set(123,fakeMedia(123,{episodes:6}));await assert.rejects(service.confirmedCompletionPlan(body),/COMPLETION_METADATA_REPREVIEW_REQUIRED/);
    target.user.id=78;await assert.rejects(service.confirmedCompletionPlan(body),/ACCOUNT_CHANGED_REPREVIEW_REQUIRED/);target.user.id=77;
    db.bump();await assert.rejects(service.confirmedCompletionPlan(body),/STALE_PLAN_REPREVIEW_REQUIRED/);assert.equal(target.writes.length,0);
  }finally{db.close();}
});
const approved = (p:any, selected=[123]) => ({planId:p.id,selected,confirm:`APPLY ${p.id}`});

function agePlan(db:Store,plan:any){plan.createdAt=Date.now()-7*86400000;db.db.prepare('UPDATE plan SET payload=? WHERE id=?').run(JSON.stringify(plan),plan.id);return plan;}

test('unchanged previews can be applied after a week and still verify the actual write',async()=>{
  const {db,target,service}=setup();
  try{const plan=agePlan(db,await service.plan());const result:any=await service.apply(approved(plan));assert.equal(result.results[0].status,'verified');assert.equal(target.writes.length,1);assert.equal(target.entries.get(123)!.status,'COMPLETED');}finally{db.close();}
});

test('user-confirmed completion also accepts old unchanged base previews',async()=>{
  const {db,target,service}=incompleteFixture();
  try{const original=agePlan(db,await service.plan());const plan=await service.confirmedCompletionPlan({planId:original.id,selected:[123],confirmWatched:true});assert.equal(plan.items[0]!.patch.status,'COMPLETED');assert.equal(target.writes.length,0);}finally{db.close();}
});

test('old previews still refuse changed local data, accounts, remote values and episode totals',async()=>{
  for(const change of ['revision','account','remote','metadata']){
    const {db,target,service}=setup();
    try{target.entries.set(123,fakeEntry(10));const plan=agePlan(db,await service.plan());
      if(change==='revision')db.bump();if(change==='account')target.user.id=78;if(change==='remote')target.entries.set(123,fakeEntry(11));if(change==='metadata')target.metadata.set(123,fakeMedia(123,{episodes:13}));
      await assert.rejects(service.apply(approved(plan)),change==='revision'?/STALE_PLAN/:change==='account'?/ACCOUNT_CHANGED/:/REMOTE_CHANGED/);assert.equal(target.writes.length,0);
    }finally{db.close();}
  }
});
test('new entry, existing advancement, readback verification, re-run no-op and no duplicate',async()=>{
  for(const exists of [false,true]) {
    const {db,target,service}=setup();if(exists)target.entries.set(123,fakeEntry());
    const p=await service.plan();assert.equal(p.items[0]?.patch.progress,12);
    const result:any=await service.apply(approved(p));assert.equal(result.results[0].status,'verified');assert.equal(target.writes.length,1);
    assert.equal(target.entries.get(123)?.progress,12);assert.equal(target.entries.get(123)?.private,exists?false:true);
    assert.deepEqual((await service.plan()).items[0]?.patch,{});
    await assert.rejects(service.apply(approved(p)),/STALE_PLAN/);db.close();
  }
});
test('official manual registration/increase adopted and unrelated list entry kept',async()=>{
  const {db,target,service}=setup();target.entries.set(123,fakeEntry(10));target.metadata.set(999,fakeMedia(999));target.entries.set(999,fakeEntry(5,{mediaId:999,id:998}));
  await service.list();target.entries.set(123,fakeEntry(11));const p=await service.plan();assert.equal(p.items[0]?.before?.progress,11);assert.equal(p.items[0]?.patch.progress,12);
  await service.apply(approved(p));assert.equal(target.entries.get(999)?.progress,5);assert.equal(target.writes.length,1);db.close();
});
test('external decrease/status/delete/custom-list removal persists across restart and stale pending never restores',async()=>{
  for(const change of ['decrease','status','delete','custom'] as const){
    const path=resolve(mkdtempSync(resolve(tmpdir(),'media-tracker-state-')),'test.sqlite');let {db,target,service}=setup(path);
    target.entries.set(123,fakeEntry(10,{customLists:['DMM TV','お気に入り']}));await service.plan();
    if(change==='delete')target.entries.delete(123);
    else target.entries.set(123,fakeEntry(change==='decrease'?9:10,{status:change==='status'?'PAUSED':'CURRENT',customLists:change==='custom'?['お気に入り']:['DMM TV','お気に入り']}));
    const p=await service.plan();assert.equal(p.items[0]?.blocked,true);assert.ok(db.state(77,123)?.hold);db.close();
    db=new Store(path);service=new Service(db,config,target,process.cwd(),true);assert.ok((await service.plan()).items[0]?.blocked);
    await service.resume({mediaId:123,confirm:true});const next=await service.plan();assert.equal(next.items[0]?.reuseEvidence,true);
    if(change!=='status')assert.equal(next.items[0]?.patch.progress,12);assert.equal(target.writes.length,0);db.close();
  }
});
test('list read failure cannot be interpreted as deletion',async()=>{
  const {db,target,service}=setup();target.entries.set(123,fakeEntry());await service.plan();target.fail='list';await assert.rejects(service.plan());assert.equal(db.state(77,123)?.hold,null);db.close();
});
test('preview-to-apply remote change blocks writes and requires repreview',async()=>{
  const {db,target,service}=setup();target.entries.set(123,fakeEntry());const p=await service.plan();target.entries.set(123,fakeEntry(11));await assert.rejects(service.apply(approved(p)),/REMOTE_CHANGED/);assert.equal(target.writes.length,0);db.close();
});
test('account isolation and mapping/source revision invalidates old plans',async()=>{
  const {db,target,service}=setup();const p=await service.plan();target.user.id=78;await assert.rejects(service.apply(approved(p)),/ACCOUNT_CHANGED/);assert.equal(db.state(78,123),null);
  target.user.id=77;db.bump();await assert.rejects(service.apply(approved(p)),/STALE_PLAN/);db.close();
});
test('writes disabled/unapproved/blocked and partial fetch cannot write implicitly',async()=>{
  const {db,target,service}=setup();const p=await service.plan();service.writeEnabled=false;await assert.rejects(service.apply(approved(p)),/WRITE_DISABLED/);service.writeEnabled=true;
  await assert.rejects(service.apply({...approved(p),confirm:'yes'}),/EXPLICIT_CONFIRMATION/);
  await assert.rejects(service.apply(approved(p,[])),/SELECT_ITEMS/);
  db.saveRun('test','partial','limited',{count:5});const partial=await service.plan();assert.ok(partial.partial);await assert.rejects(service.apply(approved(partial)),/PARTIAL_FETCH/);assert.equal(target.writes.length,0);db.close();
});
test('timeout after successful mutation is verified by readback, not resent',async()=>{
  const {db,target,service}=setup();target.fail='timeout-after-write';const p=await service.plan();const r:any=await service.apply(approved(p));assert.equal(r.results[0].status,'verified-after-readback');assert.equal(target.writes.length,1);assert.equal(db.pending(77).length,0);db.close();
});
test('failed/uncertain write persists, retry reads and holds until explicit resume',async()=>{
  const {db,target,service}=setup();target.fail='write';const p=await service.plan();const r:any=await service.apply(approved(p));assert.equal(r.results[0].status,'uncertain');assert.equal(db.pending(77).length,1);
  target.fail=null;const retry=await service.plan();assert.equal(retry.items[0]?.blocked,true);assert.equal(target.writes.length,1);
  await service.resume({mediaId:123,confirm:true});const next=await service.plan();await service.apply(approved(next));assert.equal(target.writes.length,2);assert.equal(db.pending(77).length,0);db.close();
});
test('manual creation/correction without mappings, optional dates and no automatic DMM list',async()=>{
  const db=new Store(':memory:'),target=new MockTarget(),service=new Service(db,config,target,process.cwd(),true);
  let p=await service.manualPlan({mediaId:'https://anilist.co/anime/123',progress:4,status:'CURRENT'});assert.equal(p.items[0]?.patch.customLists,undefined);await service.apply(approved(p));
  p=await service.manualPlan({mediaId:123,progress:2,status:'PAUSED',startedAt:'2025-01-02',score:9});await service.apply(approved(p));
  assert.equal(target.entries.get(123)?.progress,2);assert.ok(db.state(77,123)?.hold);assert.deepEqual(target.entries.get(123)?.startedAt,{year:2025,month:1,day:2});
  await assert.rejects(service.manualPlan({mediaId:123,progress:1,status:'CURRENT',startedAt:'2025-02-30'}),/INVALID_DATE/);db.close();
});
test('complete equality produces zero mutations and holds are not bypassed by old preview',async()=>{
  const {db,target,service}=setup();target.entries.set(123,fakeEntry(12,{status:'COMPLETED'}));
  const p=await service.manualPlan({mediaId:123,progress:12,status:'COMPLETED'});const r:any=await service.apply(approved(p));assert.equal(r.results[0].status,'noop');assert.equal(target.writes.length,0);db.close();
});
test('single instance lock and per-service concurrent operation exclusion',async()=>{
  const {db,service}=setup();let unlock!:()=>void;const blocked=new Promise<void>(resolve=>{unlock=resolve;});const task=service.exclusive(()=>blocked);await assert.rejects(service.plan(),/OPERATION_IN_PROGRESS/);unlock();await task;
  const path=resolve(mkdtempSync(resolve(tmpdir(),'media-tracker-lock-')),'lock');const release=acquireLock(path);assert.throws(()=>acquireLock(path),/ANOTHER_INSTANCE/);release();const again=acquireLock(path);again();db.close();
});
test('mapping ID/URL and rule validation, exclusion distinct from unsuccessful search',async()=>{
  assert.equal(parseMediaId('https://anilist.co/anime/123/synthetic/'),123);assert.throws(()=>parseMediaId('https://evil.invalid/anime/123'));
  const {db,target,service}=setup();await service.setMapping({seasonId:'s',mediaId:123,state:'accepted',rule:{kind:'offset',offset:-6,min:7,max:12},confirm:true});
  assert.equal(db.mappings('test')[0]?.rule.kind,'offset');target.metadata.clear();assert.deepEqual(await service.search({query:'合成'}),[]);assert.equal(db.mappings('test')[0]?.state,'accepted');
  await service.setMapping({seasonId:'s',state:'excluded',reason:'明示除外',confirm:true});assert.equal(db.mappings('test')[0]?.state,'excluded');db.close();
});
test('batch continues after one independent failure, but authentication/rate limit stops remaining writes',async()=>{
  for(const error of ['ANILIST_NETWORK_UNCERTAIN','AUTH_REQUIRED','ANILIST_RATE_LIMITED']){
    const {db,target,service}=setup();target.metadata.set(124,fakeMedia(124));
    db.putMapping({source:'dmm_tv',target:'anilist',scope:'test',seasonId:'second',mediaId:124,state:'accepted',rule:{kind:'identity'},title:'合成2',reason:'合成'});
    db.saveRows('test','r2',[{id:'second-row',contentId:'second-content',seasonId:'second',title:'合成2',season:'合成2',label:'第1話',episode:1,completion:'complete',cursorTime:null,date:null}]);
    const original=target.patch.bind(target);let attempts=0;
    target.patch=async(id,before,patch)=>{attempts++;if(id===123)throw new SafeError(error);await original(id,before,patch);};
    const p=await service.plan();const result:any=await service.apply(approved(p,[123,124]));
    assert.equal(result.results[0].status,'uncertain');assert.equal(attempts,error==='ANILIST_NETWORK_UNCERTAIN'?2:1);
    if(error==='ANILIST_NETWORK_UNCERTAIN')assert.equal(target.entries.get(124)?.progress,1);db.close();
  }
});
test('external custom-list removal is not restored, even when list evidence exists',async()=>{
  const {db,target,service}=setup();service.config={...config,dmmList:true};target.entries.set(123,fakeEntry(10,{customLists:['DMM TV','お気に入り']}));await service.plan();
  target.entries.set(123,fakeEntry(10,{customLists:['お気に入り']}));const p=await service.plan();assert.ok(p.items[0]?.blocked);assert.deepEqual(p.items[0]?.patch,{});db.close();
});
test('uncertain intent can resolve as verified after process restart without resending',async()=>{
  const path=resolve(mkdtempSync(resolve(tmpdir(),'media-tracker-intent-')),'state.sqlite');let {db,target,service}=setup(path);
  const p=await service.plan();const item=p.items[0]!;
  db.intent(77,123,{before:null,patch:item.patch,generation:1,manual:false});target.entries.set(123,fakeEntry(12,{status:'COMPLETED',private:true,customLists:[]}));db.close();
  db=new Store(path);service=new Service(db,config,target,process.cwd(),true);await service.plan();assert.equal(db.pending(77).length,0);assert.equal(target.writes.length,0);db.close();
});

test('dated first completion survives rewatches/fast reads, backfills completed entries, and is idempotent',async()=>{
  const {db,target,service}=setup();
  const base = db.episodes('test').find(e=>e.episode===1)!;
  db.saveRows('test','dated',[{...base,date:'2025-01-05',completion:'incomplete'}]);
  assert.equal(db.episodes('test').find(e=>e.episode===1)?.firstCompletedDate,null);
  db.saveRows('test','dated',[{...base,date:'2025-01-07',completion:'complete'}]);
  db.saveRows('test','older',[{...base,id:'older-first',date:'2025-01-06',completion:'complete'}]);
  db.saveRows('test','rewatch',[{...base,id:'rewatch-first',date:'2025-02-01',completion:'complete'}]);
  db.saveRows('test','fast',[{...base,date:null,completion:'incomplete'}]);
  assert.equal(db.episodes('test').find(e=>e.episode===1)?.firstCompletedDate,'2025-01-06');
  target.entries.set(123,fakeEntry(12,{status:'COMPLETED',startedAt:{year:null,month:null,day:null}}));
  let p=await service.plan();
  assert.deepEqual(p.items[0]?.patch,{startedAt:{year:2025,month:1,day:6}});
  await service.apply(approved(p));
  assert.deepEqual(target.entries.get(123)?.startedAt,{year:2025,month:1,day:6});
  assert.equal(target.entries.get(123)?.status,'COMPLETED');
  p=await service.plan(); assert.deepEqual(p.items[0]?.patch,{}); assert.equal(target.writes.length,1);
  target.entries.set(123,{...target.entries.get(123)!,startedAt:{year:null,month:null,day:null}});
  assert.ok((await service.plan()).items[0]?.blocked); db.close();
});

test('legacy dated history recovers a start date and remote date edits invalidate its preview',async()=>{
  const {db,target,service}=setup();
  const first=db.episodes('test').find(e=>e.episode===1)!;
  // Simulate a DB written by the previous version: raw history has a date, the aggregate does not.
  db.db.prepare('UPDATE source_history SET payload=? WHERE scope=? AND id=?').run(JSON.stringify({...first,date:'2025-01-02'}),'test',first.id);
  target.entries.set(123,fakeEntry(12,{status:'COMPLETED',startedAt:{year:null,month:null,day:null}}));
  const p=await service.plan(); assert.deepEqual(p.items[0]?.patch.startedAt,{year:2025,month:1,day:2});
  target.entries.set(123,{...target.entries.get(123)!,startedAt:{year:2025,month:1,day:3}});
  await assert.rejects(service.apply(approved(p)),/REMOTE_CHANGED/);assert.equal(target.writes.length,0);db.close();
});
