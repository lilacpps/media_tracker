// Read-only export of saved DMM history. No network or AniList mutations.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expandedMappings, mappedEvidence, mappingCoverage, sourceEpisodeTotal } from '../dist/src/core/mapping.js';
import { contextualEpisodeNumber, episodeNumber } from '../dist/src/core/normalize.js';
import { earliestDate, episodeCompletionDate } from '../dist/src/core/dates.js';

const root=process.cwd(),config=JSON.parse(readFileSync(resolve(root,'.local/config.json'),'utf8'));
const scope=config.scope,output=resolve(root,'.local/history-review');mkdirSync(output,{recursive:true});
const db=new DatabaseSync(resolve(root,'.local/tracker.sqlite'),{readOnly:true});
let history,episodes,mappings,latestRun,revision,details,media;
try{
  db.exec('BEGIN');
  const read=table=>db.prepare(`SELECT payload FROM ${table} WHERE scope=?`).all(scope).map(row=>JSON.parse(row.payload));
  const meta=(key,fallback)=>{const row=db.prepare('SELECT value FROM meta WHERE key=?').get(key);return row?JSON.parse(row.value):fallback;};
  history=read('source_history');mappings=read('mapping');latestRun=meta(`latestRun:${scope}`,null);revision=meta('revision',0);
  details=new Map(db.prepare("SELECT key,value FROM meta WHERE key LIKE 'dmmDetail:%'").all().map(row=>[row.key.slice('dmmDetail:'.length),JSON.parse(row.value)]));
  const dates=new Map(),historyByContent=new Map();
  const key=(season,content)=>JSON.stringify([season,content]);
  for(const row of history){const id=key(row.seasonId,row.contentId);const rows=historyByContent.get(id)??[];rows.push(row);historyByContent.set(id,rows);
    if(row.completion==='complete'){const date=earliestDate(dates.get(id),row.date);if(date)dates.set(id,date);}
  }
  episodes=read('source_episode').map(ep=>{
    const detail=details.get(ep.seasonId)?.episodes.find(e=>e.contentId===ep.contentId);
    return {...ep,episode:detail?.number??ep.episode??episodeNumber(ep.label),preview:detail?.preview??false,
      firstCompletedDate:earliestDate(episodeCompletionDate(ep),dates.get(key(ep.seasonId,ep.contentId))),historyRows:historyByContent.get(key(ep.seasonId,ep.contentId))??[]};
  });
  // Public catalogue values saved by prior previews, not a new online lookup.
  media=new Map();for(const row of db.prepare('SELECT payload FROM plan ORDER BY rowid DESC').all())for(const item of JSON.parse(row.payload).items??[])if(!media.has(item.media.id))media.set(item.media.id,item.media);
}finally{try{db.exec('ROLLBACK');}finally{db.close();}}

const bySeason=new Map(mappings.map(m=>[m.seasonId,m]));
for(const e of episodes)if(e.episode===null){const m=bySeason.get(e.seasonId);if(m)e.episode=contextualEpisodeNumber(e.label,sourceEpisodeTotal(m,media.get(m.mediaId)?.episodes??m.expectedEpisodes??null));}
const states={accepted:'登録対象',excluded:'対象外',held:'保留'};
const completion={complete:'完了',incomplete:'未完了',unknown:'不明'};
const ranges=numbers=>{const out=[];for(const n of [...new Set(numbers)].sort((a,b)=>a-b)){const last=out.at(-1);if(last&&n===last[1]+1)last[1]=n;else out.push([n,n]);}return out.map(([a,b])=>a===b?String(a):`${a}～${b}`).join('、');};
const sorted=values=>[...new Set(values.filter(Boolean))].sort();
const seasonRows=[...new Set(episodes.map(e=>e.seasonId))].map(id=>{
  const rows=episodes.filter(e=>e.seasonId===id),main=rows.filter(e=>!e.preview),mapping=bySeason.get(id),info=details.get(id);
  return [rows[0].title,rows[0].season,states[mapping?.state]??'未解決',main.length,ranges(main.map(e=>e.episode).filter(n=>n!==null)),
    main.filter(e=>e.episode===null).map(e=>e.label||'話数表記なし').join('、'),rows.reduce((n,e)=>n+e.historyRows.length,0),
    mapping?[mapping.mediaId,...(mapping.additionalTargets??[]).map(t=>t.mediaId)].filter(Boolean).join('、'):'',
    mapping?.mergeKey??'',mapping?.reason??'',info?.url??`https://tv.dmm.com/vod/detail/?season=${encodeURIComponent(id)}`,id];
}).sort((a,b)=>a[0].localeCompare(b[0],'ja')||a[1].localeCompare(b[1],'ja'));

const groups=new Map();for(const m of expandedMappings(mappings).filter(m=>m.state==='accepted'&&m.mediaId)){
  const group=groups.get(m.mediaId)??[];group.push(m);groups.set(m.mediaId,group);
}
const targetRows=[];
for(const [id,group] of groups){
  const info=media.get(id),title=info?.title.native??info?.title.romaji??group[0].title;
  if(!info){targetRows.push([title,id,'メタデータ未確認','','','','','','','','','','保存済みのAniList情報なし']);continue;}
  const evidence=group.map(m=>mappedEvidence(episodes.filter(e=>e.seasonId===m.seasonId),m,info));
  const observed=new Set(evidence.flatMap(e=>[...e.observed])),done=new Set(evidence.flatMap(e=>[...e.completed])),notDone=new Set(evidence.flatMap(e=>[...e.incomplete]));
  const missing=info.episodes===null?[]:Array.from({length:info.episodes},(_,i)=>i+1).filter(n=>!observed.has(n));
  const problems=[...evidence.flatMap(e=>e.problems),...group.flatMap(m=>mappingCoverage(episodes.filter(e=>e.seasonId===m.seasonId),bySeason.get(m.seasonId)))];
  if(group.length>1&&(!group[0].mergeKey||group.some(m=>m.mergeKey!==group[0].mergeKey)))problems.push('複数シーズンの統合が未確認');
  const state=problems.length?'話数対応の確認が必要':info.episodes===null?'総話数不明':missing.length?'不足あり':'全話の履歴あり';
  const unknown=[...observed].filter(n=>!done.has(n)&&!notDone.has(n));
  targetRows.push([title,id,state,info.episodes??'不明',observed.size,ranges(observed),ranges(missing),done.size,
    ranges([...notDone].filter(n=>!done.has(n))),ranges(unknown),group.map(m=>m.title).join(' ／ '),info.status,[...new Set(problems)].join(' ／ ')]);
}
targetRows.sort((a,b)=>a[0].localeCompare(b[0],'ja'));

const episodeRows=episodes.map(e=>{
  const mapping=bySeason.get(e.seasonId),info=details.get(e.seasonId)?.episodes.find(d=>d.contentId===e.contentId),days=sorted(e.historyRows.map(r=>r.date));
  return [e.title,e.season,states[mapping?.state]??'未解決',e.episode??'',e.label,info?.title??'',e.preview?'予告等':'本編',completion[e.completion]??'不明',
    e.everCompleted?'あり':'なし',e.firstCompletedDate??'',days[0]??'',days.at(-1)??'',e.historyRows.length,e.contentId,e.seasonId];
}).sort((a,b)=>a[0].localeCompare(b[0],'ja')||a[1].localeCompare(b[1],'ja')||Number(a[3]||99999)-Number(b[3]||99999));
const normalizedByContent=new Map(episodes.map(e=>[JSON.stringify([e.seasonId,e.contentId]),e]));
const historyRows=[...history].sort((a,b)=>(b.cursorTime??'').localeCompare(a.cursorTime??'')||a.title.localeCompare(b.title,'ja')).map(r=>{
  const e=normalizedByContent.get(JSON.stringify([r.seasonId,r.contentId])),mapping=bySeason.get(r.seasonId);
  return [r.date??'',r.cursorTime??'',r.title,r.season,e?.episode??r.episode??'',r.label,completion[r.completion]??'不明',states[mapping?.state]??'未解決',r.id,r.contentId,r.seasonId];
});

const tables={
  targets:{label:'AniList作品別・不足確認',headers:['作品名','AniList ID','履歴の充足','総話数','履歴のある話数','履歴にある話','履歴にない話','完了記録のある話数','DMM未完了の話','完了状態不明の話','対応するDMMシーズン','作品の終了状態（保存値）','対応上の注意'],rows:targetRows},
  seasons:{label:'DMM作品別',headers:['DMM作品名','DMMシーズン','登録設定','取得エピソード数（予告等を除く）','履歴にあるDMM数値話数','話数未解析の表記','保存履歴行数（再視聴含む）','AniList対応先ID','統合グループ','設定理由','DMM作品ページ','DMMシーズンID'],rows:seasonRows},
  episodes:{label:'各話一覧',headers:['DMM作品名','DMMシーズン','登録設定','DMM数値話数','話数表記','各話名（保存値）','本編・予告','DMM現在完了フラグ','取得済み完了記録','最古の完了記録日','履歴の最古日','履歴の最新日','保存履歴行数','コンテンツID','DMMシーズンID'],rows:episodeRows},
  history:{label:'履歴全行',headers:['履歴日（日本時間）','カーソル由来時刻（UTC）','DMM作品名','DMMシーズン','DMM数値話数','話数表記','DMM完了フラグ','登録設定','履歴ID','コンテンツID','DMMシーズンID'],rows:historyRows}
};
const csvCell=value=>{let text=String(value??'');if(/^[=+@\-\t\r]/.test(text))text="'"+text;return '"'+text.replaceAll('"','""')+'"';};
for(const [key,table] of Object.entries(tables))writeFileSync(resolve(output,key+'.csv'),'\uFEFF'+[table.headers,...table.rows].map(row=>row.map(csvCell).join(',')).join('\r\n')+'\r\n');
writeFileSync(resolve(output,'attention.csv'),'\uFEFF'+[tables.targets.headers,...targetRows.filter(r=>r[2]!=='全話の履歴あり')].map(row=>row.map(csvCell).join(',')).join('\r\n')+'\r\n');
const payload={createdAt:new Date().toISOString(),scope,profileLabel:config.profileLabel,revision,latestRun,
  counts:{history:history.length,episodes:episodes.length,seasons:seasonRows.length,targets:targetRows.length,undated:history.filter(r=>!r.date).length,attention:targetRows.filter(r=>r[2]!=='全話の履歴あり').length},tables};
writeFileSync(resolve(output,'saved-history.json'),JSON.stringify({createdAt:payload.createdAt,scope,latestRun,history},null,2));
const serialized=JSON.stringify(payload).replaceAll('<','\\u003c');
const html=`<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>保存済みDMM履歴の確認</title>
<style>body{font:15px/1.6 system-ui,sans-serif;margin:24px;color:#203040;background:#f6f8fb}h1{font-size:25px}button,input,select{font:inherit;padding:8px;margin:4px}button{cursor:pointer}.notice{background:#fff3d9;padding:14px;border:1px solid #e1c57c}.summary{display:flex;gap:16px;flex-wrap:wrap}.summary p{padding:12px;background:white;border:1px solid #ccd4de}nav{margin:20px 0}nav button[aria-current]{background:#165b7c;color:white}.scroll{overflow:auto;max-height:70vh;background:white}table{border-collapse:collapse;width:100%;font-size:14px}th,td{padding:9px;border:1px solid #dce2e8;text-align:left;vertical-align:top;min-width:90px}th{position:sticky;top:0;background:#e6edf5;white-space:nowrap}tr.attention{background:#fff4dc}tr.excluded{color:#65707e;background:#f0f2f5}.muted{color:#5e6c7b}#search{width:min(500px,90vw)}a{color:#145d8d}footer{margin-top:24px}#count{font-weight:bold}</style>
<h1>保存済みDMM視聴履歴の確認</h1><p id="created" class="muted"></p><div class="summary" id="summary"></div>
<div class="notice"><p id="run"></p><p>保存済み履歴は過去の取得分を含む累計です。直近の取得処理が途中で停止していても、それ以前に保存した行は残っています。</p><p>「不足」は保存履歴に見つからない話です。未配信や他サービスでの視聴も含み、未視聴と断定するものではありません。DMMの未完了フラグは再視聴などで変わるため、全話の履歴があれば作品の完了判定を妨げません。</p><p>AniListの総話数・作品情報は、直近の登録確認で保存した値です。このページを開いてもDMM・AniListへの通信や登録は行いません。</p></div>
<nav id="tabs"></nav><div><input id="search" type="search" placeholder="作品名・話数表記・IDで検索"><label id="attention-label"><input id="attention" type="checkbox">不足・要確認の作品だけ表示</label><label><input id="hide-excluded" type="checkbox">対象外の作品を隠す</label></div><p id="count" role="status"></p>
<p id="download"></p><div class="scroll"><table><thead id="head"></thead><tbody id="body"></tbody></table></div><div><button id="previous">前の200行</button><span id="page"></span><button id="next">次の200行</button></div>
<footer>元データ: .local/tracker.sqlite（読み取り専用で書き出し）。日付のない欄は不明です。DMM数値話数とAniList側の話数が違う作品は、作品別と各話一覧を併せて確認してください。</footer>
<script type="application/json" id="data">${serialized}</script><script>
const data=JSON.parse(document.getElementById('data').textContent),el=id=>document.getElementById(id);let current='targets',page=0;
el('created').textContent='出力日時: '+new Date(data.createdAt).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})+' / '+data.profileLabel;
for(const [label,n] of [['保存履歴',data.counts.history],['エピソード',data.counts.episodes],['DMMシーズン',data.counts.seasons],['日付不明',data.counts.undated]]){const p=document.createElement('p');p.textContent=label+'：'+n.toLocaleString()+'件';el('summary').append(p);}
el('run').textContent=data.latestRun?'直近の取得：'+data.latestRun.count.toLocaleString()+'行 / '+({failed:'エラーで停止',limited:'上限で停止',cancelled:'中止',interrupted:'中断',end:'末尾まで確認',matched:'差分の停止境界まで確認'}[data.latestRun.status]||data.latestRun.status)+(data.latestRun.error?'（'+data.latestRun.error+'）':''):'取得処理の記録なし';
for(const [key,t] of Object.entries(data.tables)){const b=document.createElement('button');b.textContent=t.label;b.dataset.key=key;b.onclick=()=>{current=key;page=0;render();};el('tabs').append(b);}
function render(){const t=data.tables[current],q=el('search').value.normalize('NFKC').toLowerCase();let rows=t.rows.filter(r=>!q||r.some(v=>String(v).normalize('NFKC').toLowerCase().includes(q)));
if(current==='targets'&&el('attention').checked)rows=rows.filter(r=>r[2]!=='全話の履歴あり');if(el('hide-excluded').checked&&current!=='targets')rows=rows.filter(r=>r[current==='history'?7:2]!=='対象外');
page=Math.min(page,Math.max(0,Math.ceil(rows.length/200)-1));el('attention-label').hidden=current!=='targets';for(const b of el('tabs').children){b.removeAttribute('aria-current');if(b.dataset.key===current)b.setAttribute('aria-current','page');}
el('head').replaceChildren();const h=document.createElement('tr');for(const title of t.headers){const th=document.createElement('th');th.textContent=title;h.append(th);}el('head').append(h);el('body').replaceChildren();
for(const row of rows.slice(page*200,(page+1)*200)){const tr=document.createElement('tr');if(current==='targets'&&row[2]!=='全話の履歴あり')tr.className='attention';if(current!=='targets'&&row[current==='history'?7:2]==='対象外')tr.className='excluded';
row.forEach((value,i)=>{const td=document.createElement('td');if(current==='targets'&&i===0){const a=document.createElement('a');a.textContent=value;a.href='https://anilist.co/anime/'+row[1];a.target='_blank';a.rel='noreferrer';td.append(a);}else if(current==='seasons'&&i===10){const a=document.createElement('a');a.textContent='DMM作品ページ';a.href=value;a.target='_blank';a.rel='noreferrer';td.append(a);}else td.textContent=value;tr.append(td);});el('body').append(tr);}
el('count').textContent='表示対象：'+rows.length.toLocaleString()+'件 / 全'+t.rows.length.toLocaleString()+'件';el('page').textContent=(page+1)+' / '+Math.max(1,Math.ceil(rows.length/200))+'ページ';el('previous').disabled=page===0;el('next').disabled=(page+1)*200>=rows.length;
el('download').replaceChildren();const a=document.createElement('a');a.textContent=t.label+'をCSVで開く（絞り込み前の全件）';a.href=current+'.csv';a.download=current+'.csv';el('download').append(a);}
for(const id of ['search','attention','hide-excluded'])el(id).addEventListener(id==='search'?'input':'change',()=>{page=0;render();});el('previous').onclick=()=>{page--;render();};el('next').onclick=()=>{page++;render();};render();
</script></html>`;
writeFileSync(resolve(output,'history-review.html'),html);
console.log(JSON.stringify({directory:'.local/history-review',...payload.counts}));
