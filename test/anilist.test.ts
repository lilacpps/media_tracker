import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AniList } from '../src/targets/anilist/index.js';
import { fakeEntry, fakeMedia } from './helpers.js';
const response = (body: unknown, status=200, headers: Record<string,string>={}) => new Response(JSON.stringify(body),{status,headers});
test('adapter sends precise update patch with entry id; no scores/notes/private/date defaults',async()=>{
  const requests:any[]=[];
  const api=new AniList((async(_url,init)=>{requests.push(JSON.parse(init!.body as string));return response({data:{SaveMediaListEntry:{id:456}}});}) as typeof fetch,0);api.setToken('synthetic-token');
  await api.patch(123,fakeEntry(),{progress:11});
  assert.deepEqual(requests[0].variables,{mediaId:123,id:456,progress:11});
  assert.ok(!/score|private|notes|repeat|startedAt|completedAt/.test(requests[0].query));
  await api.patch(123,null,{});assert.equal(requests.length,1);
});

test('start-date-only backfill sends FuzzyDateInput without progress, status or completion date',async()=>{
  let body:any;
  const api=new AniList((async(_url,init)=>{body=JSON.parse(init!.body as string);return response({data:{SaveMediaListEntry:{id:456}}});}) as typeof fetch,0);
  api.setToken('synthetic-token');
  await api.patch(123,fakeEntry(12,{status:'COMPLETED'}),{startedAt:{year:2025,month:1,day:2}});
  assert.deepEqual(body.variables,{mediaId:123,id:456,startedAt:{year:2025,month:1,day:2}});
  assert.ok(body.query.includes('$startedAt:FuzzyDateInput'));
  assert.ok(!/\$(?:progress|status|completedAt|private|score)/.test(body.query));
});
test('HTTP 200 GraphQL errors, 401, invalid token, network, null data and 429 are failures',async()=>{
  for(const [r,code] of [
    [response({errors:[{message:'synthetic'}],data:{Viewer:{id:77}}}),'ANILIST_GRAPHQL'],
    [response({},401),'AUTH_REQUIRED'],
    [response({errors:[{message:'Invalid token',status:400}]}),'AUTH_REQUIRED'],
    [response({data:null}),'ANILIST_GRAPHQL'],
    [response({},429,{'Retry-After':'3','X-RateLimit-Remaining':'0'}),'ANILIST_RATE_LIMITED'],
  ] as [Response,string][]) {
    const api=new AniList((async()=>r) as typeof fetch,0);api.setToken('synthetic-token');
    await assert.rejects(api.viewer(),new RegExp(code));
    if(code==='AUTH_REQUIRED')assert.equal(api.authenticated,false);
  }
  const api=new AniList((async()=>{throw Error('must never leak transport body');}) as typeof fetch,0);api.setToken('synthetic-token');await assert.rejects(api.viewer(),/ANILIST_NETWORK_UNCERTAIN/);
});
test('complete user collection includes custom-only entries, pagination and deduplication',async()=>{
  let calls=0;
  const raw={...fakeEntry(),customLists:{'お気に入り':true,'DMM TV':false},media:fakeMedia()};
  const api=new AniList((async()=>response({data:{MediaListCollection:{hasNextChunk:++calls===1,lists:[{entries:[raw]},{entries:[raw]}]}}})) as typeof fetch,0);api.setToken('synthetic-token');
  const entries=await api.list(77);assert.equal(calls,2);assert.equal(entries.length,1);assert.deepEqual(entries[0]?.entry.customLists,['お気に入り']);
});
test('absent authenticated mediaListEntry differs from missing/broken list response',async()=>{
  const api=new AniList((async()=>response({data:{Media:{...fakeMedia(),mediaListEntry:null}}})) as typeof fetch,0);api.setToken('synthetic-token');assert.equal((await api.media(123)).entry,null);
  const broken=new AniList((async()=>response({data:{MediaListCollection:null}})) as typeof fetch,0);broken.setToken('synthetic-token');await assert.rejects(broken.list(77),/ANILIST_LIST_INCOMPLETE/);
});
test('no configured custom lists can be returned as null and means empty membership',async()=>{
  const api=new AniList((async()=>response({data:{Media:{...fakeMedia(),mediaListEntry:{...fakeEntry(),customLists:null}}}})) as typeof fetch,0);api.setToken('synthetic-token');assert.deepEqual((await api.media(123)).entry?.customLists,[]);
});
test('public search never includes credentials and returns anime candidates with relations',async()=>{
  let headers:any;
  const api=new AniList((async(_u,init)=>{headers=init?.headers;return response({data:{Page:{media:[{...fakeMedia(),relations:{edges:[]}}]}}});}) as typeof fetch,0);api.setToken('synthetic-token');
  assert.equal((await api.search('合成'))[0]?.id,123);assert.ok(!headers.Authorization);
});
