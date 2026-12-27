import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SafeError } from '../../core/model.js';
import { Cdp } from './cdp.js';

function credentials(root: string): { mail: string; pass: string } {
  // Never return this object to the service/UI or serialize an exception containing it.
  try {
    const text = readFileSync(resolve(root, '.local/dmmtv'), 'utf8').replace(/^\uFEFF/, '');
    let value: any;
    try { value = JSON.parse(text); } catch {
      value = {};
      for (const line of text.split(/\r?\n/)) {
        const m = /^\s*(mail|pass)\s*[:=]\s*(.*?)\s*$/.exec(line);
        if (m) value[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, '$2');
      }
    }
    if (typeof value.mail !== 'string' || !value.mail.includes('@') || typeof value.pass !== 'string' || !value.pass) throw 0;
    return { mail: value.mail, pass: value.pass };
  } catch { throw new SafeError('DMM_LOCAL_CREDENTIALS_INVALID'); }
}
async function evaluate(cdp: Cdp, expression: string): Promise<any> {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
  if (r.exceptionDetails) throw new SafeError('DMM_LOGIN_PAGE_CHANGED');
  return r.result?.value;
}
export async function waitForPage(cdp: Cdp, predicate: string, signal?: AbortSignal): Promise<any> {
  for (let i = 0; i < 80; i++) {
    if (signal?.aborted) throw new SafeError('CANCELLED');
    const value = await evaluate(cdp, `(()=>{try{return (${predicate})}catch{return null}})()`);
    if (value) return value;
    await delay(250, undefined, { signal });
  }
  throw new SafeError('DMM_LOGIN_OR_PAGE_TIMEOUT');
}
export async function ensureDmmLogin(cdp: Cdp, root: string, signal?: AbortSignal): Promise<{ usedCredentials: boolean }> {
  await cdp.send('Page.enable');
  await cdp.send('Page.navigate', { url: 'https://tv.dmm.com/vod/' });
  const state = await waitForPage(cdp, `location.origin==='https://tv.dmm.com' && document.readyState==='complete' && (()=>{
    const login=[...document.querySelectorAll('a,button')].find(e=>/ログインはこちら|^ログイン$/.test(e.textContent?.trim()||''));
    if(login)return 'login';
    const history=[...document.querySelectorAll('a')].some(e=>e.href?.includes('/my/history'));
    const recommendation=document.body?.innerText?.includes('おすすめ');
    return history||recommendation?'possibly-authenticated':null;
  })()`, signal);
  if (state === 'possibly-authenticated') {
    // Recommendations alone are not a reliable authentication guarantee. The
    // authenticated history query below is the final, fail-closed check.
    return { usedCredentials: false };
  }
  if (!existsSync(resolve(root, '.local/dmmtv'))) throw new SafeError('DMM_LOGIN_REQUIRED');
  const clicked = await evaluate(cdp, `(()=>{
    if(location.origin!=='https://tv.dmm.com')return false;
    const e=[...document.querySelectorAll('a,button')].find(e=>/ログインはこちら|^ログイン$/.test(e.textContent?.trim()||''));
    if(!e)return false;e.click();return true;
  })()`);
  if (!clicked) throw new SafeError('DMM_LOGIN_LINK_NOT_FOUND');
  await waitForPage(cdp, `location.origin==='https://accounts.dmm.com' && location.pathname==='/service/login/password' && !!document.querySelector('input#login_id') && document.querySelector('input#password')?.type==='password'`, signal);
  const c = credentials(root);
  try {
    const submitted = await evaluate(cdp, `(()=>{
      if(location.origin!=='https://accounts.dmm.com'||location.pathname!=='/service/login/password')return false;
      if(document.querySelector('iframe[src*="recaptcha"],iframe[src*="hcaptcha"],input[autocomplete="one-time-code"]'))return false;
      const mail=document.querySelector('input#login_id'),pass=document.querySelector('input#password');
      const button=[...document.querySelectorAll('button,input[type="submit"]')].find(e=>(e.textContent||e.value||'').trim()==='ログイン');
      if(!mail||!pass||pass.type!=='password'||!button)return false;
      const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
      setter.call(mail,${JSON.stringify(c.mail)});mail.dispatchEvent(new Event('input',{bubbles:true}));mail.dispatchEvent(new Event('change',{bubbles:true}));
      setter.call(pass,${JSON.stringify(c.pass)});pass.dispatchEvent(new Event('input',{bubbles:true}));pass.dispatchEvent(new Event('change',{bubbles:true}));
      button.click();return true;
    })()`);
    if (!submitted) throw new SafeError('DMM_ADDITIONAL_AUTH_OR_FORM_CHANGED');
  } finally { c.mail = ''; c.pass = ''; }
  try { await waitForPage(cdp, `location.origin==='https://tv.dmm.com' && document.readyState==='complete'`, signal); }
  catch { throw new SafeError('DMM_LOGIN_FAILED_OR_ADDITIONAL_AUTH'); }
  return { usedCredentials: true };
}
