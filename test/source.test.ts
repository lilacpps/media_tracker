import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/storage/store.js';
import { completion, cursorDate, DeltaBoundary, episodeNumber } from '../src/core/normalize.js';
import { fetchHistory, parsePage, type Page } from '../src/sources/dmm_tv/index.js';
import type { HistoryRow } from '../src/core/model.js';
import { SafeError } from '../src/core/model.js';
export const row = (id: string, episode = 1): HistoryRow => ({ id, contentId: `content-${episode}`, seasonId: 'synthetic-season', title: '合成アニメ', season: '第1期', label: `第${episode}話`, episode, completion: 'complete', cursorTime: null, date: null });
test('explicit completion including point zero and missing parts', () => {
  assert.equal(completion([{ resume: { point: 0, isCompleted: true } }]), 'complete');
  assert.equal(completion([{ resume: { isCompleted: false } }, {}]), 'incomplete');
  for (const p of [[], null, undefined, [{}], [{ resume: { isCompleted: true } }, {}]]) assert.equal(completion(p), 'unknown');
});
test('episode labels and strict cursor JST date', () => {
  for (const s of ['第１２話', '#12', 'EP.12', 'PART.12', '第12ワ', '12', '第十二話']) assert.equal(episodeNumber(s), 12);
  for (const s of ['第0話', '特別編', '前編', '第1～3話', '第2話 予告']) assert.equal(episodeNumber(s), null);
  const cursor = Buffer.from(String(BigInt(Date.UTC(2025, 0, 1, 15)) * 1000n)).toString('base64');
  assert.equal(cursorDate(cursor).date, '2025-01-02');
  for (const s of ['invalid', Buffer.from('20250101').toString('base64')]) assert.throws(() => cursorDate(s));
});
test('three old rows in order, gaps allowed; new/changed/reversed reset', () => {
  const old = ['a','b','c','d','e'].map(x => row(x));
  const b = new DeltaBoundary(old);
  assert.equal(b.accept(old[0]!), false); assert.equal(b.accept(old[2]!), false); assert.equal(b.accept(old[4]!), true);
  for (const middle of [row('new'), { ...old[1]!, completion: 'incomplete' as const }, old[0]!]) {
    const d = new DeltaBoundary(old); d.accept(old[1]!); assert.equal(d.accept(middle), false);
    assert.equal(d.accept(old[2]!), false); assert.equal(d.accept(old[3]!), false); assert.equal(d.accept(old[4]!), true);
  }
});
test('page whitelist, 14/1 rows, auth/schema/GraphQL and empty end', () => {
  const make = (count: number) => ({ data: { viewer: { videoPlayHistories: { edges: Array.from({ length: count }, (_, i) => ({ node: { id: `r${i}`, seasonId: 's', contentId: `c${i}`, secret: 'discard', content: { episodeNumberName: `第${i+1}話`, playInfo: { parts: [{ resume: { isCompleted: true } }] } } } })), pageInfo: { hasNextPage: false, endCursor: count ? Buffer.from('1735743600000000').toString('base64') : null } } } } });
  assert.equal(parsePage(make(14), 14).rows.length, 14);
  assert.equal(parsePage(make(1), 1).rows[0]?.date, '2025-01-02');
  assert.equal(parsePage(make(0), 1).hasNext, false);
  assert.ok(!JSON.stringify(parsePage(make(1), 1)).includes('discard'));
  for (const value of [{ errors: [{}] }, { data: { viewer: null } }, { data: null }]) assert.throws(() => parsePage(value, 1));
});

test('an actual terminal row with an empty cursor is kept without inventing its date',async()=>{
  const node={id:'terminal',seasonId:'s',contentId:'c',content:{episodeNumberName:'第1話',playInfo:{parts:[{resume:{isCompleted:true}}]}}};
  const body={data:{viewer:{videoPlayHistories:{edges:[{node}],pageInfo:{hasNextPage:false,endCursor:''}}}}};
  const page=parsePage(body,1);assert.equal(page.rows.length,1);assert.equal(page.rows[0]!.date,null);assert.equal(page.rows[0]!.completion,'complete');
  const db=new Store(':memory:');try{const result=await fetchHistory(db,'test',{page:async()=>page,close:async()=>{}},{full:true,intervalMs:0});assert.equal(result.status,'end');assert.equal(result.partial,false);assert.equal(db.episodes('test').length,1);}finally{db.close();}
  body.data.viewer.videoPlayHistories.pageInfo.hasNextPage=true;assert.throws(()=>parsePage(body,1));
  body.data.viewer.videoPlayHistories.pageInfo.hasNextPage=false;body.data.viewer.videoPlayHistories.pageInfo.endCursor='invalid';assert.throws(()=>parsePage(body,1));
});

test('fast first-episode replay accepts the terminal row without a cursor or fabricated date',async()=>{
  const rows=Array.from({length:14},(_,i)=>row('r'+i,i+1));let calls=0;const db=new Store(':memory:');
  try{const result=await fetchHistory(db,'test',{page:async(_after,first)=>first===14?{rows,hasNext:false,cursor:''}:{rows:[rows[calls++]!],hasNext:calls<14,cursor:calls<14?'cursor'+calls:''},close:async()=>{}},{full:true,fast:true,intervalMs:0,dateEpisodes:[{seasonId:'synthetic-season',episode:14}]});
    assert.equal(result.status,'end');assert.equal(calls,14);assert.equal(db.episodes('test').length,14);assert.equal(db.episodes('test')[13]!.date,null);
  }finally{db.close();}
});
test('fetch limits are partial; partial evidence durable and never baseline', async () => {
  const db = new Store(':memory:'); let closed = false;
  const result = await fetchHistory(db, 'test', { page: async () => ({ rows: [row('a')], cursor: 'x', hasNext: true }), close: async () => { closed = true; } }, { limit: 1, intervalMs: 0 });
  assert.equal(result.status, 'limited'); assert.equal(result.partial, true); assert.equal(db.baseline('test').length, 0); assert.equal(db.episodes('test').length, 1); assert.ok(closed); db.close();
});
test('normal full/delta, new rows not old, stagnation, cancellation, errors and rewatch', async () => {
  const db = new Store(':memory:'); const old = ['a','b','c','d'].map((x,i) => row(x,i+1)); db.set('baseline:test', old);
  async function run(pages: Page[], options: object = {}) { let i = 0; return fetchHistory(db, 'test', { page: async () => { if (!pages[i]) throw Error(); return pages[i++]!; }, close: async () => {} }, { intervalMs: 0, ...options }); }
  assert.equal((await run(old.map((r,i) => ({ rows: [r], cursor: String(i), hasNext: true })))).status, 'matched');
  assert.equal((await run(old.map((r,i) => ({ rows: [r], cursor: String(i), hasNext: i < 3 })), { full: true })).count, 4);
  assert.equal((await run([{ rows: [row('z')], cursor: 'x', hasNext: true }, { rows: [row('y')], cursor: 'x', hasNext: true }])).error, 'DMM_CURSOR_STALLED');
  const aborted = new AbortController(); aborted.abort(); assert.equal((await run([], { signal: aborted.signal })).status, 'cancelled');
  assert.equal((await run([])).status, 'failed');
  db.saveRows('test', 'r', [{ ...old[0]!, completion: 'incomplete' }]);
  assert.equal(db.episodes('test').find(e => e.contentId === old[0]!.contentId)?.everCompleted, true); db.close();
});
test('only committed baseline counts: fresh rows do not create boundary; latest page is clipped at match',async()=>{
  const db=new Store(':memory:');const old=Array.from({length:20},(_,i)=>row(`old${i}`,i+1));db.set('baseline:test',old);
  let calls=0;const result=await fetchHistory(db,'test',{page:async()=>({rows:old.slice(0,14),cursor:String(++calls),hasNext:false}),close:async()=>{}},{fast:true,intervalMs:0});
  assert.equal(result.status,'matched');assert.equal(result.count,3);assert.equal(db.baseline('test').length,20);
  assert.equal(db.episodes('test').length,3);db.close();
});
test('uncommitted previous runs, cleanup failure, authentication/error/cancel never promote boundary',async()=>{
  for(const error of ['DMM_AUTH_OR_SCHEMA_CHANGED','DMM_GRAPHQL_ERROR','DMM_NEXT_PAGE_MISSING']) {
    const db=new Store(':memory:');const old=[row('old')];db.set('baseline:test',old);
    const result=await fetchHistory(db,'test',{page:async()=>{throw new SafeError(error);},close:async()=>{}},{intervalMs:0});
    assert.equal(result.status,'failed');assert.equal(result.error,error);assert.deepEqual(db.baseline('test'),old);db.close();
  }
  const db=new Store(':memory:');const result=await fetchHistory(db,'test',{page:async()=>({rows:[row('new')],cursor:'a',hasNext:false}),close:async()=>{throw Error();}},{intervalMs:0});
  assert.equal(result.error,'DMM_CLEANUP_FAILED');assert.deepEqual(db.baseline('test'),[]);db.close();
});
test('DMM 429 persists retry time and timeout cap is distinct from end',async()=>{
  const db=new Store(':memory:');
  const result=await fetchHistory(db,'test',{page:async()=>{throw new SafeError('DMM_RATE_LIMITED',60000);},close:async()=>{}},{intervalMs:0});
  assert.equal(result.status,'failed');assert.ok(db.get('dmmRetryAt:test',0)>Date.now());
  const timed=await fetchHistory(db,'test',{page:async()=>{await new Promise(r=>setTimeout(r,5));return {rows:[row('a')],cursor:'x',hasNext:true};},close:async()=>{}},{maxMs:1,intervalMs:0});
  assert.equal(timed.status,'limited');db.close();
});
test('episode aggregation keeps confirmed completion through duplicates, false first is no past proof',()=>{
  const db=new Store(':memory:');db.saveRows('test','first',[{...row('a'),completion:'incomplete'}]);assert.equal(db.episodes('test')[0]?.everCompleted,false);
  db.saveRows('test','second',[row('b')]);assert.equal(db.episodes('test').length,1);assert.equal(db.episodes('test')[0]?.everCompleted,true);
  db.saveRows('test','third',[{...row('c'),completion:'unknown'}]);assert.equal(db.episodes('test')[0]?.everCompleted,true);db.close();
});

test('fast fetch gets mapped first-episode dates from verified singleton reads, including a grouped prefix',async()=>{
  const db=new Store(':memory:');
  const all=Array.from({length:14},(_,i)=>({...row(`fast-${i}`,i+1),date:null}));
  const calls:{after:string|null;first:number}[]=[];
  const result=await fetchHistory(db,'test',{
    page:async(after,first)=>{
      calls.push({after,first});
      if(first===14)return {rows:structuredClone(all),cursor:'cursor-14',hasNext:false};
      const index=after===null?0:Number(after.split('-')[1]);
      return {rows:[{...all[index]!,date:`2025-01-${String(index+1).padStart(2,'0')}`}],cursor:`cursor-${index+1}`,hasNext:index<13};
    },close:async()=>{},
  },{fast:true,full:true,intervalMs:0,dateEpisodes:[{seasonId:'synthetic-season',episode:1},{seasonId:'synthetic-season',episode:3}]});
  assert.equal(result.status,'end');assert.equal(result.count,14);assert.equal(calls.length,4);
  assert.equal(db.episodes('test').find(e=>e.episode===3)?.firstCompletedDate,'2025-01-03');
  assert.equal(db.episodes('test').find(e=>e.episode===4)?.date,null);db.close();
});

test('fast date lookup refuses shifted history instead of attributing a different row date',async()=>{
  const db=new Store(':memory:');
  const result=await fetchHistory(db,'test',{
    page:async(_after,first)=>({rows:[row(first===14?'expected':'shifted')],cursor:'cursor',hasNext:false}),close:async()=>{},
  },{fast:true,intervalMs:0,dateEpisodes:[{seasonId:'synthetic-season',episode:1}]});
  assert.equal(result.error,'DMM_HISTORY_CHANGED_DURING_DATES');assert.deepEqual(db.baseline('test'),[]);db.close();
});
