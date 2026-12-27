import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { completion, cursorDate, DeltaBoundary, episodeNumber } from '../../core/normalize.js';
import { SafeError, type HistoryRow } from '../../core/model.js';
import { Store } from '../../storage/store.js';
import type { Config } from '../../config.js';
import { Cdp } from './cdp.js';
import { ensureDmmLogin, waitForPage } from './login.js';

export interface Page { rows: HistoryRow[]; hasNext: boolean; cursor: string | null }
export interface HistorySource { page(after: string | null, first: 1 | 14): Promise<Page>; close(): Promise<void> }
export function parsePage(body: any, first: 1 | 14): Page {
  if (body?.errors?.length) throw new SafeError('DMM_GRAPHQL_ERROR');
  const connection = body?.data?.viewer?.videoPlayHistories;
  if (!connection || !Array.isArray(connection.edges) || typeof connection.pageInfo?.hasNextPage !== 'boolean') throw new SafeError('DMM_AUTH_OR_SCHEMA_CHANGED');
  const cursor = connection.pageInfo.endCursor;
  if (cursor !== null && typeof cursor !== 'string') throw new SafeError('DMM_INVALID_CURSOR');
  if (connection.edges.length > first) throw new SafeError('DMM_PAGE_SIZE_CHANGED');
  const stamp = first === 1 && connection.edges.length ? cursorDate(cursor) : null;
  const rows = connection.edges.map((edge: any): HistoryRow => {
    const n = edge?.node;
    if (!n || ![n.id, n.seasonId, n.contentId].every(x => typeof x === 'string' && x.length > 0)) throw new SafeError('DMM_INVALID_ROW');
    if (n.content?.id && n.content.id !== n.contentId || n.content?.playInfo?.contentId && n.content.playInfo.contentId !== n.contentId) throw new SafeError('DMM_CONTENT_MISMATCH');
    const label = typeof n.content?.episodeNumberName === 'string' ? n.content.episodeNumberName : '';
    return { id: n.id, seasonId: n.seasonId, contentId: n.contentId,
      title: String(n.video?.titleName ?? ''), season: String(n.video?.seasonName ?? ''), label,
      episode: episodeNumber(label), completion: completion(n.content?.playInfo?.parts), cursorTime: stamp?.time ?? null, date: stamp?.date ?? null };
  });
  if (connection.pageInfo.hasNextPage && (!rows.length || !cursor)) throw new SafeError('DMM_NEXT_PAGE_MISSING');
  return { rows, hasNext: connection.pageInfo.hasNextPage, cursor };
}

// Observe a normal page request before constructing read-only copies in the same page.
// Query text, all other variables, credentials and headers remain in the browser.
export async function connectDmm(config: Config, signal?: AbortSignal, root = process.cwd()): Promise<HistorySource> {
  if (!config.profileConfirmed) throw new SafeError('DMM_PROFILE_CONFIRMATION_REQUIRED');
  const r = await fetch(`${config.cdp}/json/list`, { signal: AbortSignal.timeout(5000) });
  const tabs = await r.json() as any[];
  let targets = tabs.filter(t => t.type === 'page' && /^https:\/\/(?:tv|accounts)\.dmm\.com\//.test(t.url));
  if (targets.length > 1) {
    const history = targets.filter(t => /^https:\/\/tv\.dmm\.com\/my\/history\//.test(t.url));
    if (history.length === 1) targets = history;
    else throw new SafeError('OPEN_EXACTLY_ONE_DMM_HISTORY_TAB');
  }
  if (!targets.length) {
    const created = await fetch(`${config.cdp}/json/new?${encodeURIComponent('https://tv.dmm.com/vod/')}`, { method: 'PUT', signal: AbortSignal.timeout(5000) });
    if (!created.ok) throw new SafeError('DMM_TAB_OPEN_FAILED');
    targets = [await created.json()];
  }
  const cdp = await Cdp.connect(targets[0].webSocketDebuggerUrl);
  const key = `__mediaTracker_${randomUUID().replaceAll('-', '')}`;
  let detach = () => {};
  try {
    await ensureDmmLogin(cdp, root, signal);
    await cdp.send('Page.navigate', { url: 'https://tv.dmm.com/my/history/' });
    await waitForPage(cdp, `location.origin==='https://tv.dmm.com' && location.pathname==='/my/history/' && document.readyState==='complete'`, signal);
    await cdp.send('Network.enable');
    let requestResolve!: () => void;
    const observed = new Promise<void>(resolve => { requestResolve = resolve; });
    let captured = false;
    // Match only the operation name and validate query. No headers/cookies are read.
    detach = cdp.on('Network.requestWillBeSent', p => {
      if (p.request?.url !== 'https://api.tv.dmm.com/graphql' || p.request.method !== 'POST') return;
      try {
        const b = JSON.parse(p.request.postData ?? '{}');
        if (b.operationName === 'FetchViewerVideoPlayHistories' && typeof b.query === 'string' && /^\s*query\s+FetchViewerVideoPlayHistories\b/.test(b.query) && !/\bmutation\b/i.test(b.query) && b.variables?.first === 14) {
          captured = true; requestResolve();
        }
      } catch { /* Not the observed read query. */ }
    });
    // This script intercepts only fetch of the approved operation. The original call is
    // forwarded untouched; only query/variables are kept temporarily in page memory.
    const install = `(() => { const k=${JSON.stringify(key)}; const original=window.fetch;
      window[k]={original,request:null}; window.fetch=async function(input,init){
        try {const u=typeof input==='string'?input:input.url; const b=JSON.parse(init?.body||'{}');
          if(u==='https://api.tv.dmm.com/graphql' && b.operationName==='FetchViewerVideoPlayHistories'
            && /^\\s*query\\s+FetchViewerVideoPlayHistories\\b/.test(b.query) && !/\\bmutation\\b/i.test(b.query)
            && b.variables?.first===14) {window[k].request={query:b.query,operationName:b.operationName,variables:b.variables};window[k].init={...init};}
        } catch {} return original.apply(this,arguments);
      }; })();`;
    await cdp.send('Page.enable');
    const script = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: install });
    // Registered before reload so Next.js startup requests cannot race observation.
    try {
      await cdp.send('Page.reload', { ignoreCache: false });
      let timer: NodeJS.Timeout | undefined;
      try { await Promise.race([observed, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new SafeError('DMM_NORMAL_REQUEST_NOT_OBSERVED')), 20000); })]); }
      finally { if (timer) clearTimeout(timer); }
    } finally { await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: script.identifier }); }
    if (!captured) throw new SafeError('DMM_NORMAL_REQUEST_NOT_OBSERVED');
    const scope = await cdp.send('Runtime.evaluate', { expression: `JSON.stringify({origin:location.origin,path:location.pathname,request:!!window[${JSON.stringify(key)}]?.request})`, returnByValue: true });
    const context = JSON.parse(scope.result?.value ?? '{}');
    if (context.origin !== 'https://tv.dmm.com' || context.path !== '/my/history/' || !context.request) throw new SafeError('DMM_PAGE_CONTEXT_CHANGED');
    return {
      async page(after, first) {
        if (signal?.aborted) throw new SafeError('CANCELLED');
        const expression = `(async()=>{try{
          if(location.origin!=='https://tv.dmm.com'||location.pathname!=='/my/history/')return {error:'DMM_PAGE_CONTEXT_CHANGED'};
          const s=window[${JSON.stringify(key)}]; if(!s?.request)return {error:'DMM_CONTEXT_LOST'};
          const variables={...s.request.variables,first:${first}}; delete variables.after;
          if(${JSON.stringify(after)}!==null)variables.after=${JSON.stringify(after)};
          const r=await s.original.call(window,'https://api.tv.dmm.com/graphql',{...s.init,
            body:JSON.stringify({...s.request,variables}),signal:AbortSignal.timeout(20000)});
          if(r.status===429)return {error:'DMM_RATE_LIMITED',retryAfterMs:Math.max(60000,Math.min(3600000,Number(r.headers.get('Retry-After')||60)*1000))};
          if(!r.ok)return {error:'DMM_HTTP_ERROR'};
          const b=await r.json(); if(b.errors?.length)return {error:'DMM_GRAPHQL_ERROR'};
          const c=b.data?.viewer?.videoPlayHistories;if(!c)return {error:'DMM_AUTH_OR_SCHEMA_CHANGED'};
          return {data:{viewer:{videoPlayHistories:{pageInfo:{hasNextPage:c.pageInfo?.hasNextPage,endCursor:c.pageInfo?.endCursor},
            edges:c.edges?.map(e=>{const n=e.node;return {node:{id:n?.id,seasonId:n?.seasonId,contentId:n?.contentId,
              video:{titleName:n?.video?.titleName,seasonName:n?.video?.seasonName},content:{id:n?.content?.id,episodeNumberName:n?.content?.episodeNumberName,
              playInfo:{contentId:n?.content?.playInfo?.contentId,parts:n?.content?.playInfo?.parts?.map(p=>({resume:{isCompleted:p?.resume?.isCompleted}}))}}}}})}}}};
        }catch{return {error:'DMM_NETWORK_ERROR'}}})()`;
        const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails || !result.result?.value) throw new SafeError('DMM_EVALUATION_FAILED');
        const body = result.result.value;
        if (body.error) throw new SafeError(body.error, body.retryAfterMs ?? 0);
        return parsePage(body, first);
      },
      async close() { detach(); try { await cdp.send('Runtime.evaluate', { expression: `(()=>{const k=${JSON.stringify(key)};if(window[k]){window.fetch=window[k].original;delete window[k]}})()` }); await cdp.send('Network.disable'); } finally { cdp.close(); } },
    };
  } catch (e) {
    detach();
    try { await cdp.send('Runtime.evaluate', { expression: `(()=>{const k=${JSON.stringify(key)};if(window[k]){window.fetch=window[k].original;delete window[k]}})()` }); } catch {}
    cdp.close(); throw e;
  }
}

export interface FetchOptions { full?: boolean; limit?: number; maxMs?: number; fast?: boolean; signal?: AbortSignal; intervalMs?: number; onProgress?: (value: unknown) => void }
export async function fetchHistory(store: Store, scope: string, source: HistorySource, options: FetchOptions = {}): Promise<any> {
  const id = randomUUID(), start = Date.now();
  const baseline = store.baseline(scope), boundary = new DeltaBoundary(baseline);
  const rows: HistoryRow[] = [], seen = new Set<string>(), cursors = new Set<string>();
  let after: string | null = null, status = 'running', error: string | null = null, retryAfterMs = 0;
  const limit = options.limit ?? 100, maxMs = options.maxMs ?? 300000;
  if (!Number.isInteger(limit) || limit < 1 || limit > 10000 || !Number.isFinite(maxMs) || maxMs < 1 || maxMs > 3600000) { await source.close(); throw new SafeError('INVALID_FETCH_LIMIT'); }
  store.saveRun(scope, id, status, { count: 0 });
  try {
    while (true) {
      if (options.signal?.aborted) { status = 'cancelled'; break; }
      if (rows.length >= limit || Date.now() - start >= maxMs) { status = 'limited'; break; }
      const page = await source.page(after, options.fast && limit - rows.length >= 14 ? 14 : 1);
      if (page.cursor && cursors.has(page.cursor)) throw new SafeError('DMM_CURSOR_STALLED');
      if (page.cursor) cursors.add(page.cursor);
      let matched = false;
      for (const row of page.rows) {
        if (seen.has(row.id)) throw new SafeError('DMM_REPEATED_ROW');
        seen.add(row.id); rows.push(row);
        if (!options.full && boundary.accept(row)) { matched = true; break; }
      }
      store.saveRows(scope, id, page.rows.slice(0, page.rows.findIndex(r => r.id === rows.at(-1)?.id) + 1));
      options.onProgress?.({ id, count: rows.length, elapsedMs: Date.now() - start });
      store.saveRun(scope, id, 'running', { count: rows.length, dateGranularity: options.fast ? 'unknown/page' : 'row-cursor' });
      if (matched) { status = 'matched'; break; }
      if (!page.hasNext) { status = 'end'; break; }
      after = page.cursor;
      await delay(options.intervalMs ?? 750, undefined, { signal: options.signal });
    }
  } catch (e) { status = options.signal?.aborted ? 'cancelled' : 'failed'; error = e instanceof SafeError ? e.code : 'DMM_FETCH_FAILED'; retryAfterMs = e instanceof SafeError ? e.retryAfterMs : 0; }
  finally {
    try { await source.close(); } catch { status = 'failed'; error = 'DMM_CLEANUP_FAILED'; }
    if (status === 'end' || status === 'matched') {
      const lastOldIndex = baseline.findIndex(r => r.id === rows.at(-1)?.id);
      const merged = status === 'end' ? rows : [...rows, ...baseline.slice(lastOldIndex + 1).filter(r => !seen.has(r.id))];
      store.set(`baseline:${scope}`, merged);
    }
    if (retryAfterMs) store.set(`dmmRetryAt:${scope}`, Date.now() + retryAfterMs);
    store.saveRun(scope, id, status, { count: rows.length, error, retryAfterMs, elapsedMs: Date.now() - start, dateGranularity: options.fast ? 'unknown/page' : 'row-cursor', partial: !['end', 'matched'].includes(status) });
  }
  return store.latestRun(scope);
}
