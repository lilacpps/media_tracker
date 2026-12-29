// Read-only UI smoke check in the existing CDP Chrome. No account writes.
import { Cdp } from '../dist/src/sources/dmm_tv/cdp.js';
import { loadConfig } from '../dist/src/config.js';
import { setTimeout as delay } from 'node:timers/promises';
const config = loadConfig(process.cwd());
let cdp;
try {
  const created = await fetch(`${config.cdp}/json/new?${encodeURIComponent('http://127.0.0.1:53682/')}`, { method: 'PUT' });
  if (!created.ok) throw Error();
  const tab = await created.json();
  cdp = await Cdp.connect(tab.webSocketDebuggerUrl);
  let loaded = false;
  for (let i = 0; i < 40; i++) {
    const r = await cdp.send('Runtime.evaluate', { expression: `!!document.querySelector('#load-list') && document.querySelector('#status').textContent.includes('待機')`, returnByValue: true });
    if (r.result?.value) { loaded = true; break; }
    await delay(250);
  }
  if (!loaded) throw Error();
  const checks = await cdp.send('Runtime.evaluate', { expression: `JSON.stringify((()=>{
    const tabs=[...document.querySelectorAll('[data-tab]')];
    const visibility=tabs.map(b=>{b.click();return !document.getElementById(b.dataset.tab).hidden;});
    document.querySelector('[data-tab="history"]').click();
    return {title:document.title,tabCount:tabs.length,allTabsVisibleOnSelection:visibility.every(Boolean),
      tabLabels:tabs.map(b=>b.textContent),
      fetchTab:document.querySelector('#fetch').closest('main>section').id,
      registrationTab:document.querySelector('#plan').closest('main>section').id,
      manualTab:document.querySelector('#manual-form').closest('main>section').id,
      manualForm:!!document.querySelector('#manual-form'),mappingForm:!!document.querySelector('#mapping-form'),
      passwordInputs:document.querySelectorAll('input[type=password]').length,
      noTokenInDocument:!document.documentElement.textContent.includes('access_token')};
  })())`, returnByValue: true });
  console.log(checks.result.value);
  // Exercise GUI list rendering from the real, read-only service; print counts only.
  await cdp.send('Runtime.evaluate', { expression: `document.querySelector('[data-tab="registration"]').click();document.querySelector('#registered-list').open=true;document.querySelector('#load-list').click();` });
  let count = 0;
  for (let i = 0; i < 80; i++) {
    const r = await cdp.send('Runtime.evaluate', { expression: `document.querySelectorAll('#list .card').length`, returnByValue: true });
    count = r.result.value;
    if (count) break;
    await delay(250);
  }
  console.log(JSON.stringify({ realListCards: count, mutationRequested: false }));
} catch {
  console.error('LOCAL_GUI_SMOKE_FAILED'); process.exitCode = 1;
} finally { cdp?.close(); }
