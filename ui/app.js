const $ = s => document.querySelector(s);
let csrf, plan, status, listData;
const errors = { AUTH_REQUIRED:'AniListの認証が必要です。', WRITE_DISABLED:'現在は書き込み無効です。内容を確認後、--allow-writeでGUIを起動してください。', DMM_PROFILE_CONFIRMATION_REQUIRED:'アカウント・プロフィールを確認し、チェックを入れてください。', REMOTE_CHANGED_REPREVIEW_REQUIRED:'公式側の値が変わりました。最新のプレビューを作り直してください。', STALE_PLAN_REPREVIEW_REQUIRED:'取得・対応・保留が変更されたか有効期限切れです。再プレビューしてください。', OPERATION_IN_PROGRESS:'処理中です。進行状況を確認してください。', PARTIAL_FETCH_EXPLICIT_SELECTION_REQUIRED:'部分取得の利用に明示的な確認が必要です。' };
function message(text) { $('#message').textContent = text; }
async function api(action, body={}) {
  const r = await fetch(`/api/${action}`, {method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':csrf},body:JSON.stringify(body)});
  const data = await r.json(); if (!r.ok) throw Error((errors[data.error] || data.error || '処理に失敗しました') + (data.retryAfterMs ? ` / ${Math.ceil(data.retryAfterMs/1000)}秒後に再試行` : '')); return data;
}
function element(tag, text, cls) { const e=document.createElement(tag); if(text!==undefined)e.textContent=text; if(cls)e.className=cls; return e; }
function button(label, fn) { const b=element('button',label); b.type='button'; b.onclick=()=>run(fn); return b; }
async function run(fn) { try { message(''); await fn(); } catch(e) { message(e.message); } }
for (const b of document.querySelectorAll('[data-tab]')) b.onclick=()=>{for(const section of document.querySelectorAll('main>section'))section.hidden=section.id!==b.dataset.tab;for(const n of document.querySelectorAll('[data-tab]'))n.removeAttribute('aria-current');b.setAttribute('aria-current','page');};
function link(media) { const a=element('a',media.title?.native||media.title?.romaji||String(media.id));a.href=`https://anilist.co/anime/${Number(media.id)}`;a.target='_blank';a.rel='noreferrer';return a; }
function displayPreview(value) {
  plan=value; const target=$('#preview');target.replaceChildren();
  const p=element('p',`対象: ${plan.accountName} / プレビュー ${plan.id} / ${plan.partial?'部分取得・範囲外の履歴は未確認':'取得境界まで確認済み'}`,'notice'); target.append(p,element('p',plan.warning,'muted'));
  for (const item of plan.items) {
    const card=element('div',undefined,'card'+(item.blocked?' blocked':''));
    const select=document.createElement('input');select.type='checkbox';select.value=item.media.id;select.className='plan-item';select.disabled=item.blocked||!Object.keys(item.patch).length;
    const label=element('label');label.append(select,link(item.media));card.append(label);
    card.append(element('pre',JSON.stringify({変更前:item.before?{progress:item.before.progress,status:item.before.status,private:item.before.private,customLists:item.before.customLists}:null,変更項目:item.patch},null,2)),element('p',item.reasons.join(' / ')));
    target.append(card);
  }
  for(const reason of plan.unresolved)target.append(element('p',reason,'notice'));
  if(plan.partial){const label=element('label');const c=document.createElement('input');c.type='checkbox';c.id='allow-partial';label.append(c,document.createTextNode('部分取得の制約を理解し、選択した確実な前進のみ適用する'));target.append(label);}
  target.append(element('p','同値の項目は書き込みません。既存の公開設定・メモ・再視聴回数など、表示された変更項目以外は送信しません。'));
  const apply=button('選択した変更を確認して適用',async()=>{
    const selected=[...document.querySelectorAll('.plan-item:checked')].map(e=>Number(e.value)); if(!selected.length)throw Error('作品を選択してください。');
    const text=prompt(`選択 ${selected.length}作品を ${plan.accountName} に反映します。上の変更を確認したら次を入力してください:\nAPPLY ${plan.id}`);
    if(text===null)return;
    const result=await api('apply',{planId:plan.id,selected,confirm:text,allowPartial:$('#allow-partial')?.checked===true});
    target.append(element('pre',JSON.stringify(result,null,2)));apply.disabled=true;
  });apply.disabled=!status?.writeEnabled;target.append(apply);
  if(!status?.writeEnabled)target.append(element('p','この起動では実アカウントへの書き込みを無効化しています。','notice'));
}
$('#auth').onclick=()=>run(async()=>{const {authorizeUrl}=await api('auth');location.assign(authorizeUrl);});
$('#preferences').onclick=()=>run(async()=>{if(!confirm('新規登録の公開設定とDMM TVリストの利用設定を保存します。既存の公開設定は変更しません。'))return;await api('preferences',{confirm:true,dmmList:$('#dmm-list').checked,newPrivate:$('#new-private').checked});message('設定を保存しました。再プレビューしてください。');});
$('#fetch').onclick=()=>run(async()=>{const result=await api('fetch',{confirmProfile:$('#profile').checked,full:$('#mode').value==='full',limit:Number($('#limit').value),maxMs:Number($('#minutes').value)*60000,fast:$('#fast').checked});$('#fetch-result').textContent=JSON.stringify(result,null,2);});
$('#cancel').onclick=()=>run(async()=>{await api('cancel');message('中止を要求しました。取得済みの証拠は保存され、停止境界にはしません。');});
$('#plan').onclick=()=>run(async()=>displayPreview(await api('plan')));
$('#retry').onclick=()=>run(async()=>displayPreview(await api('retry')));
function candidates(target, items, choose) {
  target.replaceChildren();if(!items.length)target.append(element('p','候補なし。原題・別名で再検索、または未解決として保留してください。'));
  for(const m of items){const c=element('div',undefined,'card');c.append(link(m),element('p',`${m.title.romaji||''} / ${m.seasonYear||'年不明'} / ${m.format} / ${m.episodes??'不明'}話 / ${m.confidence}`),element('p',(m.reasons||[]).join(' / ')));if(m.relations)c.append(element('pre','関連作品: '+JSON.stringify(m.relations)));c.append(button('この候補をフォームへ（保存は別途確認）',()=>choose(m.id)));target.append(c);}
}
$('#load-mappings').onclick=()=>run(async()=>{
  const result=await api('mappings'), target=$('#seasons');target.replaceChildren();
  const seasons=new Map(result.mappings.map(m=>[m.seasonId,{seasonId:m.seasonId,title:m.title,mapping:m,episodes:[]} ]));for(const s of result.seasons)seasons.set(s.seasonId,s);
  for(const s of seasons.values()){
    const c=element('div',undefined,'card');c.append(element('h3',s.title+' / '+(s.season||'')),element('p',`${s.mapping?.state||'未解決'} / AniList ${s.mapping?.mediaId||'未指定'} / ${s.seasonId}`),element('p',s.episodes.map(e=>e.label+(e.completed?' ✓':' ?')).join('、')));
    c.append(button('確認・修正',()=>{const f=$('#mapping-form');f.elements.seasonId.value=s.seasonId;f.elements.mediaId.value=s.mapping?.mediaId||'';f.elements.rule.value=JSON.stringify(s.mapping?.rule||{kind:'identity'});f.elements.state.value=s.mapping?.state||'held';f.elements.reason.value=s.mapping?.reason||'';$('#mapping-search').elements.query.value=s.title;f.scrollIntoView({behavior:'smooth'});}));target.append(c);
  }
});
$('#mapping-form').onsubmit=e=>{e.preventDefault();run(async()=>{const f=e.target;const body={seasonId:f.elements.seasonId.value,mediaId:f.elements.mediaId.value,state:f.elements.state.value,rule:JSON.parse(f.elements.rule.value),reason:f.elements.reason.value,confirm:true};if(!confirm('この作品・話数対応を保存します。旧対象の既反映進捗は戻しません。必要な修正は手動登録タブで行ってください。\n'+JSON.stringify(body,null,2)))return;const r=await api('mapping',body);message(r.warning||'対応を保存しました。同期プレビューを作り直してください。');if(r.previousTarget)$('#seasons').prepend(element('pre',JSON.stringify({旧対象:r.previousTarget,新対象:r.mapping.mediaId},null,2)));});};
$('#import-mapping').onclick=()=>run(()=>{const m=JSON.parse($('#mapping-import').value),f=$('#mapping-form');for(const key of ['seasonId','mediaId','state','reason'])f.elements[key].value=m[key]??'';f.elements.rule.value=JSON.stringify(m.rule||{kind:'identity'});message('内容をフォームへ読み込みました。根拠・話数規則を確認して保存してください。');});
$('#mapping-search').onsubmit=e=>{e.preventDefault();run(async()=>{const f=e.target;const items=await api('search',{query:f.elements.query.value,aliases:f.elements.aliases.value.split(',').map(s=>s.trim()).filter(Boolean),seasonId:$('#mapping-form').elements.seasonId.value,force:true});candidates($('#mapping-candidates'),items,id=>{$('#mapping-form').elements.mediaId.value=id;});});};
$('#export').onclick=()=>run(async()=>message(JSON.stringify(await api('export'))));
$('#manual-search').onsubmit=e=>{e.preventDefault();run(async()=>candidates($('#manual-candidates'),await api('search',{query:e.target.elements.query.value}),id=>{$('#manual-form').elements.mediaId.value=id;}));};
$('#manual-form').onsubmit=e=>{e.preventDefault();run(async()=>{const f=e.target;const body={mediaId:f.elements.mediaId.value,progress:Number(f.elements.progress.value),status:f.elements.status.value};for(const key of ['startedAt','completedAt'])if(f.elements[key].value)body[key]=f.elements[key].value;if(f.elements.score.value!=='')body.score=Number(f.elements.score.value);if(f.elements.customLists.value)body.customLists=f.elements.customLists.value.split(',').map(s=>s.trim());displayPreview(await api('manual',body));document.querySelector('[data-tab="sync"]').click();$('#preview').scrollIntoView({behavior:'smooth'});});};
function showList(){const target=$('#list');target.replaceChildren();if(!listData)return;const q=$('#list-filter').value.toLowerCase();for(const x of listData.list.filter(x=>`${x.media.title.native} ${x.media.title.romaji}`.toLowerCase().includes(q))){const c=element('div',undefined,'card');c.append(link(x.media),element('p',`${x.entry.progress}話 / ${x.entry.status} / ${x.entry.private?'非公開':'公開'} / ${x.entry.customLists.join(', ')}`));c.append(button('手動訂正フォームへ',()=>{const f=$('#manual-form');f.elements.mediaId.value=x.media.id;f.elements.progress.value=x.entry.progress;f.elements.status.value=x.entry.status;f.scrollIntoView({behavior:'smooth'});}));target.append(c);}}
$('#load-list').onclick=()=>run(async()=>{listData=await api('list');showList();const target=$('#holds');target.replaceChildren();target.append(element('p',`本人: ${listData.viewer.name} / カスタムリスト: ${listData.viewer.customLists.join(', ')||'未作成'}`));const a=element('a','公式アニメリスト');a.href=`https://anilist.co/user/${encodeURIComponent(listData.viewer.name)}/animelist`;a.target='_blank';a.rel='noreferrer';target.append(a);for(const h of listData.holds){const c=element('div',`${h.media}: ${h.state.hold}`,'card blocked');c.append(button('同期再開（再プレビュー必須）',async()=>{if(!confirm('過去の完了証拠を再利用する可能性があります。保留を解除してから、差分を再プレビューします。'))return;await api('resume',{mediaId:h.media,confirm:true});message('保留を解除しました。同期プレビューで差分と理由を確認してください。');}));target.append(c);}});
$('#list-filter').oninput=showList;
async function refreshStatus(){try{const r=await fetch('/api/status');if(!r.ok)throw Error();status=await r.json();$('#status').textContent=`${status.authenticated?'認証済み':'未認証'} / 書き込み${status.writeEnabled?'有効':'無効'} / ${status.busy?'処理中':'待機'} / ${status.scope}`;if(status.progress)$('#fetch-result').textContent=JSON.stringify({progress:status.progress,latestRun:status.latestRun},null,2);}catch{message('ローカルサービスへ接続できないか、セッションが切れました。GUI起動後にページを再読み込みしてください。');}}
(async()=>{try{csrf=(await(await fetch('/api/session')).json()).csrf;await refreshStatus();$('#connection').textContent=`CDP: ${status.cdp} / ${status.profileLabel} / scope: ${status.scope}（接続先・scopeは.local/config.jsonで設定）`;$('#dmm-list').checked=status.dmmList;$('#new-private').checked=status.newPrivate;setInterval(refreshStatus,2000);}catch{message('セッションを開始できません。ページを再読み込みしてください。');}})();
