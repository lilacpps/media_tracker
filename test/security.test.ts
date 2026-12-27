import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { OAuth } from '../src/targets/anilist/oauth.js';
import { Store } from '../src/storage/store.js';
import { Service } from '../src/core/service.js';
import { makeServer } from '../src/server.js';
import { MockTarget } from './helpers.js';
function authFixture(){const root=mkdtempSync(resolve(tmpdir(),'media-tracker-oauth-'));mkdirSync(resolve(root,'.local'));writeFileSync(resolve(root,'.local/anilist-client.json'),JSON.stringify({clientId:'123',clientSecret:'synthetic-secret',clientName:'MediaTracker',redirectUri:'http://127.0.0.1:53682/oauth/callback'}));return root;}
test('OAuth per-attempt state, invalid/reused/expired state and one-time code exchange',async()=>{
  const root=authFixture();let calls=0;const oauth=new OAuth(root,(async()=>{calls++;return new Response(JSON.stringify({access_token:'synthetic-token'}));}) as typeof fetch);
  const first=new URL(oauth.authorize()).searchParams.get('state');const second=new URL(oauth.authorize()).searchParams.get('state');assert.notEqual(first,second);
  await assert.rejects(oauth.receive(first,'synthetic-code'),/OAUTH_STATE_INVALID/);await assert.rejects(oauth.receive('wrong','synthetic-code'),/OAUTH_STATE_INVALID/);assert.equal(calls,0);
  assert.equal(await oauth.receive(second,'synthetic-code'),'synthetic-token');await assert.rejects(oauth.receive(second,'synthetic-code'),/OAUTH_STATE_INVALID/);assert.equal(calls,1);
  const state=new URL(oauth.authorize()).searchParams.get('state');(oauth as any).attempt.expires=0;await assert.rejects(oauth.receive(state,'synthetic-code'),/OAUTH_STATE_INVALID/);
});
test('GUI/CLI HTTP E2E: sessions, Host/Origin/CSRF, preview and approval gate',async()=>{
  const db=new Store(':memory:'),target=new MockTarget();
  const service=new Service(db,{cdp:'http://127.0.0.1:9222',scope:'synthetic',profileLabel:'合成',profileConfirmed:true,newPrivate:true,dmmList:false},target,process.cwd(),true);
  const {server,csrf}=makeServer(service,new OAuth(authFixture()));
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const port=(server.address() as any).port;
  async function http(path:string,method='GET',body:unknown={},headers:Record<string,string>={}){return new Promise<{status:number;body:any;headers:any}>((ok,fail)=>{const req=request({hostname:'127.0.0.1',port,path,method,headers:{Host:'127.0.0.1:53682',...(method==='POST'?{'Content-Type':'application/json'}:{}),...headers}},r=>{let raw='';r.on('data',c=>{raw+=c;});r.on('end',()=>{let body:any;try{body=JSON.parse(raw);}catch{body=raw;}ok({status:r.statusCode!,body,headers:r.headers});});});req.on('error',fail);if(method==='POST')req.write(JSON.stringify(body));req.end();});}
  try{
    assert.equal((await http('/api/status')).status,403);
    assert.equal((await http('/','GET',{}, {Host:'evil.invalid'})).status,403);
    const home=await http('/');assert.equal(home.status,200);assert.ok(home.headers['content-security-policy'].includes("script-src 'self'"));
    const cookie=home.headers['set-cookie'][0].split(';')[0];
    const session=await http('/api/session','GET',{}, {Cookie:cookie});assert.equal(session.body.csrf,csrf);
    assert.equal((await http('/api/plan','POST',{}, {Cookie:cookie,Origin:'https://evil.invalid','x-csrf-token':csrf})).status,403);
    assert.equal((await http('/api/plan','POST',{}, {Cookie:cookie,Origin:'http://127.0.0.1:53682'})).status,403);
    const browser={Cookie:cookie,Origin:'http://127.0.0.1:53682','x-csrf-token':csrf};
    const manual=await http('/api/manual','POST',{mediaId:123,progress:3,status:'CURRENT'},browser);assert.equal(manual.status,200);assert.equal(target.writes.length,0);
    assert.equal((await http('/api/apply','POST',{planId:manual.body.id,selected:[123],confirm:'yes'},browser)).status,409);
    const applied=await http('/api/apply','POST',{planId:manual.body.id,selected:[123],confirm:`APPLY ${manual.body.id}`},browser);assert.equal(applied.body.results[0].status,'verified');
    const cli={'x-media-tracker-session':csrf,'x-csrf-token':csrf};assert.equal((await http('/api/list','POST',{},cli)).body.list[0].entry.progress,3);
    let finish!:()=>void;const running=service.exclusive(()=>new Promise<void>(resolve=>{finish=resolve;}));
    assert.equal((await http('/api/auth','POST',{},cli)).status,409);finish();await running;
    const noOp=await http('/api/manual','POST',{mediaId:123,progress:3,status:'CURRENT'},cli);await http('/api/apply','POST',{planId:noOp.body.id,selected:[123],confirm:`APPLY ${noOp.body.id}`},cli);assert.equal(target.writes.length,1);
    assert.equal((await http('/oauth/callback?state=wrong&code=synthetic-code')).status,303);
  }finally{await new Promise<void>(r=>server.close(()=>r()));db.close();}
});
