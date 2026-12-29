const $ = s => document.querySelector(s);
let csrf, plan, status, listData, pendingAction;
const operationLabels={fetch:'DMMの視聴履歴を取得しています',plan:'登録内容を確認しています',retry:'前回の登録結果と登録内容を確認しています',apply:'AniListへ登録・更新しています',resolve:'作品を名寄せしています',list:'AniListの登録済み作品を取得しています',manual:'手動入力の登録内容を確認しています',search:'作品を検索しています',mapping:'作品の対応設定を保存しています',preferences:'登録設定を保存しています',resume:'作品の保留を解除しています',auth:'AniListの認証を開始しています'};
operationLabels['complete-plan']='全話視聴済みの指定で登録内容を確認しています';
const operationDisabled=new Map();
const errors = { AUTH_REQUIRED:'AniListの認証が必要です。', WRITE_DISABLED:'現在は書き込み無効です。内容を確認後、--allow-writeでGUIを起動してください。', DMM_PROFILE_CONFIRMATION_REQUIRED:'アカウント・プロフィールを確認し、チェックを入れてください。', REMOTE_CHANGED_REPREVIEW_REQUIRED:'AniListの登録内容が確認時点から変わっています。最新の登録内容を確認し直してください。', STALE_PLAN_REPREVIEW_REQUIRED:'履歴や設定が変更されています。「最新の登録内容を確認し直す」で更新してください。', OPERATION_IN_PROGRESS:'ほかの処理を実行中です。画面上部の「処理の進行状況」に内容と進捗を表示しています。完了後に操作してください。', PARTIAL_FETCH_EXPLICIT_SELECTION_REQUIRED:'部分取得の利用に明示的な確認が必要です。' };
function message(text) { $('#message').textContent = text; }
async function api(action, body={}) {
  const tracked=Object.hasOwn(operationLabels,action);
  if(tracked&&pendingAction)throw Error(errors.OPERATION_IN_PROGRESS);
  if(tracked){pendingAction={action,startedAt:Date.now()};renderOperationProgress();}
  try{
    const r = await fetch(`/api/${action}`, {method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':csrf},body:JSON.stringify(body)});
    const data = await r.json();
    if(!r.ok){if(data.error==='OPERATION_IN_PROGRESS')await refreshStatus();throw Error((errors[data.error] || data.error || '処理に失敗しました') + (data.retryAfterMs ? ` / ${Math.ceil(data.retryAfterMs/1000)}秒後に再試行` : ''));}
    return data;
  }finally{if(tracked){pendingAction=null;await refreshStatus();}}
}
function renderOperationProgress(){
  const busy=!!pendingAction||!!status?.busy, panel=$('#operation-progress');panel.hidden=!busy;
  const controls=document.querySelectorAll('#fetch,#plan,#retry,#resolve-mappings,#load-list,#preferences,#auth,#mapping-form button,#manual-form button,#manual-search button,#mapping-search button,#preview>button,.completion-plan-button,.bulk-selection-button,.apply-confirm-button');
  if(busy){for(const b of controls){if(!operationDisabled.has(b))operationDisabled.set(b,b.disabled);b.disabled=true;}}
  else{for(const [b,disabled] of operationDisabled){if(b.isConnected)b.disabled=disabled;}operationDisabled.clear();if($('#message').textContent===errors.OPERATION_IN_PROGRESS)message('前の処理は終了しました。操作できます。');return;}
  const p=status?.busy?status.progress||{}:{};
  const phase=p.phase&&p.kind!=='operation'?p.phase:operationLabels[pendingAction?.action]||p.phase||'別の画面で開始した処理を実行しています';
  $('#operation-phase').textContent=phase;
  const bar=$('#operation-bar'),count=Number.isInteger(p.count)?p.count:null,total=Number.isInteger(p.total)?p.total:null;
  if(total>0&&count!==null){bar.max=total;bar.value=count;}else bar.removeAttribute('value');
  const elapsed=Math.floor((p.elapsedMs??(pendingAction?Date.now()-pendingAction.startedAt:0))/1000);
  const unit=p.kind==='fetch'?'行':'作品';
  $('#operation-detail').textContent=[count!==null?(total!==null?`${count} / ${total}${unit}`:`取得済み ${count}${unit}`):'',p.title||'',`経過 ${Math.floor(elapsed/60)}分${elapsed%60}秒`].filter(Boolean).join(' / ');
  $('#operation-note').textContent=(p.kind==='plan'||['plan','retry'].includes(pendingAction?.action))?'AniListのAPI制限に合わせて順番に確認するため、数分かかる場合があります。確認中に登録・更新は行いません。':'処理が終わるまでお待ちください。処理中もタブは切り替えられます。';
}
function element(tag, text, cls) { const e=document.createElement(tag); if(text!==undefined)e.textContent=text; if(cls)e.className=cls; return e; }
function button(label, fn) { const b=element('button',label); b.type='button'; b.onclick=()=>run(fn); return b; }
async function run(fn) { try { message(''); await fn(); } catch(e) { message(e.message); } }
function showTab(id){
  for(const section of document.querySelectorAll('main>section'))section.hidden=section.id!==id;
  for(const b of document.querySelectorAll('nav [data-tab]')){b.removeAttribute('aria-current');if(b.dataset.tab===id)b.setAttribute('aria-current','page');}
}
for(const b of document.querySelectorAll('[data-tab], [data-go-tab]'))b.onclick=()=>showTab(b.dataset.tab||b.dataset.goTab);
function link(media) { const a=element('a',media.title?.native||media.title?.romaji||String(media.id));a.href=`https://anilist.co/anime/${Number(media.id)}`;a.target='_blank';a.rel='noreferrer';return a; }
function episodeRanges(numbers){
  const ranges=[];for(const n of [...numbers].sort((a,b)=>a-b)){const last=ranges.at(-1);if(last&&n===last[1]+1)last[1]=n;else ranges.push([n,n]);}
  return ranges.map(([start,end])=>start===end?`第${start}話`:`第${start}～${end}話`).join('、');
}
function openManualForm(mediaId,progress,entryStatus){
  const f=$('#manual-form');f.elements.mediaId.value=mediaId;f.elements.progress.value=progress;f.elements.status.value=entryStatus;
  for(const key of ['startedAt','completedAt','score','customLists'])f.elements[key].value='';
  showTab('registration');$('#manual-entry').open=true;f.scrollIntoView({behavior:'smooth'});
}
function displayPreview(value) {
  plan=value; const target=$('#preview');target.replaceChildren();
  const displayedPlan=value, confirmation=element('div',undefined,'card');confirmation.id='apply-confirmation';confirmation.hidden=true;
  let confirmationContext=null;
  let hasCompletionChoice=false;
  const p=element('p',`対象: ${plan.accountName} / プレビュー ${plan.id} / ${plan.partial?'履歴の取得は途中まで':'取得境界まで確認済み'}`,'notice'); target.append(p,element('p',plan.warning,'muted'));
  const selectionCounts=[],selectionButtons=[];
  const updateSelection=()=>{
    confirmation.hidden=true;confirmationContext=null;
    const eligible=[...target.querySelectorAll('.plan-item:not(:disabled)')];
    const text=`選択中：${eligible.filter(c=>c.checked).length}作品 / 登録可能：${eligible.length}作品`;
    for(const count of selectionCounts)count.textContent=text;
  };
  const selectionActions=()=>{
    const actions=element('div',undefined,'actions');
    for(const [mode,label] of [['all','登録可能な作品をすべて選択'],['none','選択をすべて解除']]){
      const b=button(label,()=>{for(const c of target.querySelectorAll('.plan-item'))c.checked=mode==='all'&&!c.disabled;updateSelection();});
      b.className='secondary bulk-selection-button';b.dataset.selection=mode;selectionButtons.push(b);actions.append(b);
    }
    const count=element('span',undefined,'selection-count');if(!selectionCounts.length)count.setAttribute('role','status');selectionCounts.push(count);actions.append(count);return actions;
  };
  target.append(selectionActions());
  for (const item of plan.items) {
    const card=element('div',undefined,'card'+(item.blocked?' blocked':''));
    const select=document.createElement('input');select.type='checkbox';select.value=item.media.id;select.className='plan-item';select.disabled=item.blocked||!Object.keys(item.patch).length;
    select.onchange=updateSelection;
    const label=element('label');label.append(select,link(item.media));card.append(label);
    if(item.evidence){
      const e=item.evidence;
      const observed=e.total===null?e.completed.length+e.incomplete.length+e.unknown.length:e.total-e.missingHistory.length;
      card.append(element('p',`視聴履歴を確認できた話：${observed}${e.total===null?'話（総話数不明）':` / ${e.total}話`}`));
      if(e.incomplete.length)card.append(element('p',`参考：DMMが未完了と返している話：${episodeRanges(e.incomplete)}`,'muted'));
      if(e.missingHistory.length)card.append(element('p',`取得した履歴に見つからない話：${episodeRanges(e.missingHistory)}`,'notice'));
      if(e.unknown.length)card.append(element('p',`DMMの完了状態が不明な話：${episodeRanges(e.unknown)}`,'notice'));
      if(item.historyComplete)card.append(element('p',item.blocked?'全話分の視聴履歴はありますが、下記の理由で登録を保留しています。':'全話分の視聴履歴がそろっているため、最終話や途中の話がDMMで未完了になっていてもCOMPLETEDと判定します。','notice'));
      else if(item.confirmedComplete)card.append(element('p','全話視聴済みという利用者の確認に基づき、COMPLETEDとして登録・訂正する内容です。DMMの履歴は変更しません。','notice'));
      else if(e.incomplete.length||e.missingHistory.length||e.unknown.length){
        card.append(element('p','この履歴だけでは全話完了を確認できません。再視聴などでDMMの完了状態が変わっている場合は、全話視聴済みとして指定できます。'));
        if(item.media.episodes!==null&&item.media.status==='FINISHED'){
          hasCompletionChoice=true;
          const choice=document.createElement('input');choice.type='checkbox';choice.value=item.media.id;choice.className='complete-item';
          const confirmation=element('label');confirmation.append(choice,document.createTextNode('この作品は全話視聴済みと確認した（下の専用ボタンで登録内容を作成）'));card.append(confirmation);
          card.append(button('全話視聴済みとして入力する',()=>{
          openManualForm(item.media.id,item.media.episodes,'COMPLETED');
          message(`手動登録・訂正に全${item.media.episodes}話・COMPLETEDを入力しました。「入力内容を確認」で確認してから登録してください。DMMの履歴は変更しません。`);
          }));
        }
      }
    }
    card.append(element('pre',JSON.stringify({変更前:item.before?{progress:item.before.progress,status:item.before.status,private:item.before.private,customLists:item.before.customLists,startedAt:item.before.startedAt,completedAt:item.before.completedAt}:null,変更項目:item.patch},null,2)),element('p',item.reasons.join(' / ')));
    target.append(card);
  }
  for(const reason of plan.unresolved)target.append(element('p',reason,'notice'));
  if(hasCompletionChoice){
    const box=element('div',undefined,'card');box.append(element('h3','DMMの記録と実際の視聴状況が異なる場合'));
    box.append(element('p','各作品の「全話視聴済み」にチェックし、次のボタンを押すと、選んだ作品を全話・COMPLETEDとして登録する内容を確認できます。この操作だけではAniListへ登録しません。'));
    const complete=button('全話視聴済みの指定で登録内容を確認',async()=>{
      const selected=[...document.querySelectorAll('.complete-item:checked')].map(e=>Number(e.value));
      if(!selected.length)throw Error('全話視聴済みと確認できた作品にチェックしてください。');
      if(!confirm(`選択した${selected.length}作品を、全話視聴済みという利用者の確認に基づくCOMPLETEDの登録候補にします。DMMの現在の完了フラグとは別の指定です。まだAniListへは登録しません。続けますか？`))return;
      displayPreview(await api('complete-plan',{planId:plan.id,selected,confirmWatched:true}));
    });complete.className='secondary completion-plan-button';box.append(complete);target.append(box);
  }
  if(plan.partial){
    const note=element('div',undefined,'notice');
    if(status?.latestRun?.id===plan.sourceRun&&Number.isInteger(status.latestRun.count))note.append(element('p',`前回の履歴取得は${status.latestRun.count.toLocaleString()}行まで進みましたが、最後まで確認できていません。`));
    note.append(element('p','DMMの履歴を最後まで取得できていません。今ここに表示されているのは、取得できた履歴から確認できた登録・更新内容です。取得できなかった履歴は反映されません。'));
    note.append(element('p','すべての履歴を確認したい場合は、「履歴取得」で「全件再確認」を行ってから、登録内容をもう一度確認してください。'));
    const label=element('label');const c=document.createElement('input');c.type='checkbox';c.id='allow-partial';c.onchange=()=>{confirmation.hidden=true;confirmationContext=null;};label.append(c,document.createTextNode('取得できた履歴の範囲だけで、選択した作品を登録・更新する'));note.append(label);target.append(note);
  }
  target.append(selectionActions());updateSelection();
  for(const b of selectionButtons)b.disabled=!target.querySelector('.plan-item:not(:disabled)');
  target.append(element('p','同値の項目は書き込みません。既存の公開設定・メモ・再視聴回数など、表示された変更項目以外は送信しません。'));
  const feedback=element('p',undefined,'notice');feedback.id='apply-feedback';feedback.setAttribute('role','alert');
  const refresh=button('最新の登録内容を確認し直す',async()=>{try{displayPreview(await api('plan'));}catch(error){showFeedback(error.message);}});refresh.id='refresh-preview';refresh.className='secondary';refresh.hidden=true;
  const showFeedback=text=>{feedback.textContent=text;message(text);feedback.scrollIntoView({behavior:'smooth',block:'center'});};
  const stale=()=>Number.isInteger(status?.revision)&&status.revision!==displayedPlan.revision;
  const staleMessage='履歴や設定が、この確認内容の作成後に変更されています。「最新の登録内容を確認し直す」を押してください。';
  const apply=button('選択した作品をAniListに登録・更新',()=>{
    feedback.textContent='';confirmation.hidden=true;confirmationContext=null;
    if(stale()){refresh.hidden=false;showFeedback(staleMessage);return;}
    const selected=[...target.querySelectorAll('.plan-item:checked:not(:disabled)')].map(e=>Number(e.value));
    if(!selected.length){showFeedback('登録する作品が選択されていません。「登録可能な作品をすべて選択」を押すか、作品にチェックしてください。');return;}
    const allowPartial=$('#allow-partial')?.checked===true;
    if(displayedPlan.partial&&!allowPartial){showFeedback('取得できた範囲だけで登録する場合は、「取得できた履歴の範囲だけで、選択した作品を登録・更新する」にチェックしてください。');return;}
    // Selection or consent changes clear this snapshot before it can be sent.
    confirmationContext={selected,allowPartial};confirmation.replaceChildren();
    confirmation.append(element('h3','登録・更新の最終確認'),element('p',`${displayedPlan.accountName} のAniListに、選択した${selected.length}作品を登録・更新します。`));
    const details=document.createElement('details');details.append(element('summary',`選択した${selected.length}作品を確認`));
    const list=document.createElement('ul');for(const id of selected){const item=displayedPlan.items.find(i=>i.media.id===id);list.append(element('li',item.media.title.native||item.media.title.romaji||String(id)));}details.append(list);confirmation.append(details);
    if(displayedPlan.partial)confirmation.append(element('p','今回は取得できた履歴の範囲だけを反映します。','notice'));
    const confirmApply=button('この内容で登録・更新する',async()=>{
      const context=confirmationContext;if(!context)return;
      if(stale()){confirmation.hidden=true;confirmationContext=null;refresh.hidden=false;showFeedback(staleMessage);return;}
      confirmationContext=null;confirmApply.disabled=true;confirmation.hidden=true;
      showFeedback('登録・更新を開始しています。画面上部に進行状況を表示します。');
      try{
        const result=await api('apply',{planId:displayedPlan.id,selected:context.selected,confirm:`APPLY ${displayedPlan.id}`,allowPartial:context.allowPartial});
        target.append(element('pre',JSON.stringify(result,null,2)));apply.disabled=true;refresh.hidden=false;
        showFeedback('登録・更新の処理が終了しました。下の結果を確認してください。');
      }catch(error){refresh.hidden=false;showFeedback(error.message);}
    });confirmApply.className='apply-confirm-button';
    const cancel=button('キャンセル',()=>{confirmation.hidden=true;confirmationContext=null;showFeedback('登録をキャンセルしました。');});cancel.className='secondary';
    confirmation.append(confirmApply,cancel);confirmation.hidden=false;confirmation.scrollIntoView({behavior:'smooth',block:'center'});cancel.focus({preventScroll:true});
  });apply.disabled=!status?.writeEnabled;target.append(apply,feedback,confirmation,refresh);
  if(!status?.writeEnabled)target.append(element('p','この起動では実アカウントへの書き込みを無効化しています。','notice'));
  showTab('registration');target.scrollIntoView({behavior:'smooth'});
}
$('#auth').onclick=()=>run(async()=>{const {authorizeUrl}=await api('auth');location.assign(authorizeUrl);});
$('#preferences').onclick=()=>run(async()=>{if(!confirm('新規登録の公開設定とDMM TVリストの利用設定を保存します。既存の公開設定は変更しません。'))return;await api('preferences',{confirm:true,dmmList:$('#dmm-list').checked,newPrivate:$('#new-private').checked});message('登録設定を保存しました。「登録内容を確認」を押すと、新しい設定で変更内容を表示します。');});
$('#fetch').onclick=()=>run(async()=>{const result=await api('fetch',{confirmProfile:$('#profile').checked,full:$('#mode').value==='full',limit:Number($('#limit').value),maxMs:Number($('#minutes').value)*60000,fast:$('#fast').checked});$('#fetch-result').textContent=JSON.stringify(result,null,2);});
$('#cancel').onclick=()=>run(async()=>{await api('cancel');message('中止を要求しました。取得済みの証拠は保存され、停止境界にはしません。');});
$('#plan').onclick=()=>run(async()=>displayPreview(await api('plan')));
$('#retry').onclick=()=>run(async()=>displayPreview(await api('retry')));
function candidates(target, items, choose) {
  target.replaceChildren();if(!items.length)target.append(element('p','候補なし。原題・別名で再検索、または未解決として保留してください。'));
  for(const m of items){const c=element('div',undefined,'card');c.append(link(m),element('p',`${m.title.romaji||''} / ${m.seasonYear||'年不明'} / ${m.format} / ${m.episodes??'不明'}話 / ${m.confidence}`),element('p',(m.reasons||[]).join(' / ')));if(m.relations)c.append(element('pre','関連作品: '+JSON.stringify(m.relations)));c.append(button('この候補をフォームへ（保存は別途確認）',()=>choose(m.id)));target.append(c);}
}
async function loadMappings(){
  const result=await api('mappings'), target=$('#seasons');target.replaceChildren();
  const seasons=new Map(result.mappings.map(m=>[m.seasonId,{seasonId:m.seasonId,title:m.title,mapping:m,episodes:[]} ]));for(const s of result.seasons)seasons.set(s.seasonId,s);
  for(const s of seasons.values()){
    const ids=[s.mapping?.mediaId,...(s.mapping?.additionalTargets||[]).map(t=>t.mediaId)].filter(Boolean).join(', ');
    const c=element('div',undefined,'card');c.append(element('h3',s.title+' / '+(s.season||'')),element('p',`${s.mapping?.state||'未解決'} / AniList ${ids||'未指定'}${s.mapping?.mergeKey?' / 統合 '+s.mapping.mergeKey:''} / ${s.seasonId}`),element('p',s.episodes.map(e=>e.label+(e.completed?' ✓':' ?')).join('、')));
    c.append(button('確認・修正',()=>{const f=$('#mapping-form');f.elements.seasonId.value=s.seasonId;f.elements.mediaId.value=s.mapping?.mediaId||'';f.elements.rule.value=JSON.stringify(s.mapping?.rule||{kind:'identity'});f.elements.additionalTargets.value=JSON.stringify(s.mapping?.additionalTargets||[]);f.elements.mergeKey.value=s.mapping?.mergeKey||'';f.elements.state.value=s.mapping?.state||'held';f.elements.reason.value=s.mapping?.reason||'';$('#mapping-search').elements.query.value=s.title;f.scrollIntoView({behavior:'smooth'});}));target.append(c);
  }
}
$('#load-mappings').onclick=()=>run(loadMappings);
$('#mapping-form').onsubmit=e=>{e.preventDefault();run(async()=>{
  const f=e.target, result=$('#mapping-result'), submit=f.querySelector('button');
  result.textContent='';
  try{
    const body={seasonId:f.elements.seasonId.value,mediaId:f.elements.mediaId.value,state:f.elements.state.value,rule:JSON.parse(f.elements.rule.value),additionalTargets:JSON.parse(f.elements.additionalTargets.value||'[]'),mergeKey:f.elements.mergeKey.value,reason:f.elements.reason.value,confirm:true};
    if(!confirm('この作品・話数対応を保存します。AniListに登録済みの内容は変更しません。登録内容の訂正は「履歴登録」タブの「手動登録・訂正」で行ってください。\n'+JSON.stringify(body,null,2)))return;
    submit.disabled=true;result.textContent='保存しています。';
    const r=await api('mapping',body);
    f.elements.mediaId.value=r.mapping.mediaId||'';
    f.elements.state.value=r.mapping.state;
    f.elements.rule.value=JSON.stringify(r.mapping.rule);
    f.elements.additionalTargets.value=JSON.stringify(r.mapping.additionalTargets||[]);
    f.elements.mergeKey.value=r.mapping.mergeKey||'';
    f.elements.reason.value=r.mapping.reason;
    let notice={
      excluded:'この作品を同期対象から外しました。この設定で、今後この作品の履歴をAniListへ反映しません。AniListに登録済みの内容は変更していません。',
      held:'この作品の同期を保留にしました。対応先が確認できるまでAniListへは反映しません。再開するには、対応先を確認して「確認済み対応」を選び、保存してください。',
      accepted:'AniListの対応先と話数の設定をこのPCに保存しました。AniListへの登録・更新はまだ行っていません。「履歴登録」タブで「登録内容を確認」を押し、反映する作品を選んで登録してください。'
    }[r.mapping.state];
    if(r.warning)notice+=' 以前の対応先に登録済みのAniListの内容は、そのまま残っています。修正が必要な場合は「履歴登録」タブの「手動登録・訂正」から行ってください。';
    if(plan){
      plan=null;
      $('#preview').replaceChildren(element('p','同期対象や対応先の設定を変更したため、前に表示した変更候補は使えません。「登録内容を確認」を押して、新しい設定で変更内容を確認してください。','notice'));
    }
    try{await loadMappings();}catch{notice+=' 一覧の再取得に失敗しました。「一覧を取得」で更新してください。';}
    result.textContent=notice;message(notice);
    if(r.previousTarget)$('#seasons').prepend(element('pre',JSON.stringify({旧対象:r.previousTarget,新対象:r.mapping.mediaId},null,2)));
  }catch(error){result.textContent=error.message;throw error;}
  finally{submit.disabled=false;}
});};
$('#import-mapping').onclick=()=>run(()=>{const m=JSON.parse($('#mapping-import').value),f=$('#mapping-form');for(const key of ['seasonId','mediaId','state','reason','mergeKey'])f.elements[key].value=m[key]??'';f.elements.rule.value=JSON.stringify(m.rule||{kind:'identity'});f.elements.additionalTargets.value=JSON.stringify(m.additionalTargets||[]);message('内容をフォームへ読み込みました。根拠・話数規則を確認して保存してください。');});
$('#mapping-search').onsubmit=e=>{e.preventDefault();run(async()=>{const f=e.target;const items=await api('search',{query:f.elements.query.value,aliases:f.elements.aliases.value.split(',').map(s=>s.trim()).filter(Boolean),seasonId:$('#mapping-form').elements.seasonId.value,force:true});candidates($('#mapping-candidates'),items,id=>{$('#mapping-form').elements.mediaId.value=id;});});};
$('#export').onclick=()=>run(async()=>message(JSON.stringify(await api('export'))));
$('#resolve-mappings').onclick=()=>run(async()=>{
  if(!confirm('ChromeでDMMの作品種別・数値話数を確認し、作品名・シーズン名をAniListの公開検索へ送信します。一意に一致した作品の対応と、アニメ以外の対象外設定をこのPCへ保存します。既存の設定は保持します。AniListへの登録は「履歴登録」タブで別途確認して行います。続けますか？'))return;
  const button=$('#resolve-mappings'),target=$('#resolve-result');button.disabled=true;target.textContent='自動名寄せを開始しています。';
  try {
    const result=await api('resolve',{confirm:true});target.replaceChildren();
    target.append(element('p',`対応を保存: ${result.resolved.length}件 / 対象外: ${result.excluded.length}件 / 要確認: ${result.review.length}件 / エラー: ${result.errors.length}件${result.cancelled?' / 中止済み':''}`));
    target.append(element('p','作品の対応設定をこのPCに保存しました。AniListへの登録・更新はまだ行っていません。「履歴登録」タブで「登録内容を確認」を押してください。'));
    for(const item of result.review)target.append(element('p',`${item.sourceTitle} / ${item.sourceSeason}: ${item.reasons.join(' / ')}`,'notice'));
    for(const error of result.errors)target.append(element('p',`${error.seasonId}: ${error.error}`,'notice'));
    $('#load-mappings').click();
  }finally{button.disabled=false;}
});
$('#cancel-matching').onclick=()=>run(async()=>{await api('cancel');message('中止を要求しました。保存済みの対応は保持します。');});
$('#manual-search').onsubmit=e=>{e.preventDefault();run(async()=>candidates($('#manual-candidates'),await api('search',{query:e.target.elements.query.value}),id=>{$('#manual-form').elements.mediaId.value=id;}));};
$('#manual-form').onsubmit=e=>{e.preventDefault();run(async()=>{const f=e.target;const body={mediaId:f.elements.mediaId.value,progress:Number(f.elements.progress.value),status:f.elements.status.value};for(const key of ['startedAt','completedAt'])if(f.elements[key].value)body[key]=f.elements[key].value;if(f.elements.score.value!=='')body.score=Number(f.elements.score.value);if(f.elements.customLists.value)body.customLists=f.elements.customLists.value.split(',').map(s=>s.trim());displayPreview(await api('manual',body));});};
function showList(){const target=$('#list');target.replaceChildren();if(!listData)return;const q=$('#list-filter').value.toLowerCase();for(const x of listData.list.filter(x=>`${x.media.title.native} ${x.media.title.romaji}`.toLowerCase().includes(q))){const c=element('div',undefined,'card');c.append(link(x.media),element('p',`${x.entry.progress}話 / ${x.entry.status} / ${x.entry.private?'非公開':'公開'} / ${x.entry.customLists.join(', ')}`));c.append(button('手動訂正フォームへ',()=>openManualForm(x.media.id,x.entry.progress,x.entry.status)));target.append(c);}}
$('#load-list').onclick=()=>run(async()=>{listData=await api('list');showList();const target=$('#holds');target.replaceChildren();target.append(element('p',`本人: ${listData.viewer.name} / カスタムリスト: ${listData.viewer.customLists.join(', ')||'未作成'}`));const a=element('a','公式アニメリスト');a.href=`https://anilist.co/user/${encodeURIComponent(listData.viewer.name)}/animelist`;a.target='_blank';a.rel='noreferrer';target.append(a);for(const h of listData.holds){const c=element('div',`${h.media}: ${h.state.hold}`,'card blocked');c.append(button('同期再開（登録内容の確認が必要）',async()=>{if(!confirm('過去の完了証拠を再利用する可能性があります。保留を解除した後、登録内容を確認してください。'))return;await api('resume',{mediaId:h.media,confirm:true});message('保留を解除しました。「登録内容を確認」を押し、変更内容と理由を確認してください。');}));target.append(c);}});
$('#list-filter').oninput=showList;
async function refreshStatus(){try{const r=await fetch('/api/status');if(!r.ok)throw Error();status=await r.json();$('#status').textContent=`${status.authenticated?'認証済み':'未認証'} / 書き込み${status.writeEnabled?'有効':'無効'} / ${status.busy?'処理中':'待機'} / ${status.scope}`;renderOperationProgress();if(status.progress?.kind==='fetch')$('#fetch-result').textContent=JSON.stringify({progress:status.progress,latestRun:status.latestRun},null,2);if(status.busy&&status.progress?.kind==='matching')$('#resolve-result').textContent=`名寄せ中: ${status.progress.count}/${status.progress.total} / ${status.progress.title} / 対応済み ${status.progress.resolved}件`;}catch{message('ローカルサービスへ接続できないか、セッションが切れました。GUI起動後にページを再読み込みしてください。');}}
(async()=>{try{csrf=(await(await fetch('/api/session')).json()).csrf;await refreshStatus();$('#connection').textContent=`CDP: ${status.cdp} / ${status.profileLabel} / scope: ${status.scope}（接続先・scopeは.local/config.jsonで設定）`;$('#dmm-list').checked=status.dmmList;$('#new-private').checked=status.newPrivate;setInterval(refreshStatus,2000);}catch{message('セッションを開始できません。ページを再読み込みしてください。');}})();
