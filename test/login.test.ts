import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { Cdp } from '../src/sources/dmm_tv/cdp.js';
import { ensureDmmLogin } from '../src/sources/dmm_tv/login.js';
function fixture(text?:string) {const root=mkdtempSync(resolve(tmpdir(),'media-tracker-login-'));mkdirSync(resolve(root,'.local'));if(text!==undefined)writeFileSync(resolve(root,'.local/dmmtv'),text);return root;}
function browser(login: boolean, canSubmit=true) {
  const expressions:string[]=[];const navigations:string[]=[];
  const cdp = {async send(method:string,params:any){
    if(method==='Page.navigate')navigations.push(params.url);
    if(method!=='Runtime.evaluate')return {};
    const s=params.expression;expressions.push(s);
    if(s.includes("return 'login'"))return {result:{value:login?'login':'possibly-authenticated'}};
    if(s.includes('const setter='))return {result:{value:canSubmit}};
    return {result:{value:true}};
  }} as unknown as Cdp;
  return {cdp,expressions,navigations};
}
test('automatic login reads mail/pass inside program and only fills guarded DMM form',async()=>{
  for(const contents of ['{"mail":"example@example.invalid","pass":"synthetic-password"}','mail: example@example.invalid\npass: synthetic-password','mail=example@example.invalid\npass=synthetic-password']) {
    const b=browser(true);const r=await ensureDmmLogin(b.cdp,fixture(contents));assert.equal(r.usedCredentials,true);assert.deepEqual(b.navigations,['https://tv.dmm.com/vod/']);
    const submit=b.expressions.find(s=>s.includes('const setter='))!;assert.ok(submit.includes("location.origin!=='https://accounts.dmm.com'"));assert.ok(submit.includes("pass.type!=='password'"));assert.ok(submit.includes('example@example.invalid'));
    assert.ok(!JSON.stringify(r).includes('synthetic-password'));
  }
});
test('already logged-in route does not need a credential file; additional auth and invalid file stop',async()=>{
  const b=browser(false);assert.equal((await ensureDmmLogin(b.cdp,fixture())).usedCredentials,false);
  await assert.rejects(ensureDmmLogin(browser(true).cdp,fixture()),/DMM_LOGIN_REQUIRED/);
  await assert.rejects(ensureDmmLogin(browser(true).cdp,fixture('{broken invalid synthetic-password}')),e=>String(e)==='Error: DMM_LOCAL_CREDENTIALS_INVALID');
  await assert.rejects(ensureDmmLogin(browser(true,false).cdp,fixture('{"mail":"example@example.invalid","pass":"synthetic-password"}')),/DMM_ADDITIONAL_AUTH/);
});
