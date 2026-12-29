import { setTimeout as delay } from 'node:timers/promises';
import { SafeError } from '../../core/model.js';
import { Cdp } from './cdp.js';

export interface DmmEpisodeDetail {
  contentId: string; number: number | null; label: string; title: string; preview: boolean; duration?:number|null;
}
export interface DmmSeasonDetail {
  seasonId: string; title: string; season: string; year: number | null; categories: string[];
  episodes: DmmEpisodeDetail[]; url: string; at: number;
  type?: string;
}
// Public catalogue fields only. Viewing rights, resumes, prices and account data
// from the surrounding normal page responses never leave the browser reader.
export function mergeDmmDetail(previous: DmmSeasonDetail, video: any): DmmSeasonDetail {
  if (!video || video.id !== previous.seasonId) return previous;
  const episodes = new Map(previous.episodes.map(e => [e.contentId, e]));
  for (const edge of video.episodes?.edges ?? []) {
    const node = edge?.node;
    if (!node || typeof node.id !== 'string' || node.seasonId && node.seasonId !== previous.seasonId) continue;
    const title = typeof node.episodeTitle === 'string' ? node.episodeTitle : '';
    episodes.set(node.id, { contentId: node.id,
      number: Number.isInteger(node.episodeNumber) && node.episodeNumber > 0 && node.episodeNumber <= 10000 ? node.episodeNumber : null,
      label: typeof node.episodeNumberName === 'string' ? node.episodeNumberName : '', title,
      preview: /^(?:本?予告(?:編)?|特報|PV|ティザー|TRAILER|PROMOTION)(?:[\s\d:：【(（]|$)/i.test(title.trim()),
      duration: Number.isFinite(node.playInfo?.duration) && node.playInfo.duration>0 ? node.playInfo.duration : null });
  }
  return { ...previous, title: typeof video.titleName === 'string' ? video.titleName : previous.title,
    season: typeof video.seasonName === 'string' ? video.seasonName : previous.season,
    year: Number.isInteger(video.productionYear) ? video.productionYear : previous.year,
    categories: Array.isArray(video.categories) ? video.categories.map((c: any) => c?.name).filter((name: unknown): name is string => typeof name === 'string') : previous.categories,
    episodes: [...episodes.values()],type:typeof video.seasonType==='string'?video.seasonType:previous.type };
}

export async function readDmmDetail(cdpOrigin: string, seasonId: string, signal?: AbortSignal): Promise<DmmSeasonDetail> {
  const origin = new URL(cdpOrigin);
  if (origin.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(origin.hostname) || origin.username || origin.password) throw new SafeError('CDP_LOOPBACK_REQUIRED');
  if (!/^[a-zA-Z0-9_-]+$/.test(seasonId)) throw new SafeError('DMM_INVALID_SEASON');
  let browser: Cdp | undefined, page: Cdp | undefined, targetId: string | undefined;
  let detail: DmmSeasonDetail = { seasonId, title:'', season:'', year:null, categories:[], episodes:[],
    url:`https://tv.dmm.com/vod/detail/?season=${encodeURIComponent(seasonId)}`, at:Date.now() };
  try {
    const response = await fetch(new URL('/json/version', origin), { signal: AbortSignal.timeout(5000) });
    browser = await Cdp.connect((await response.json()).webSocketDebuggerUrl);
    targetId = (await browser.send('Target.createTarget', { url:'about:blank', background:true })).targetId;
    const tabs = await (await fetch(new URL('/json/list', origin), { signal: AbortSignal.timeout(5000) })).json();
    const target = tabs.find((tab: any) => tab.id === targetId);
    if (!target) throw new SafeError('DMM_DETAIL_TAB_UNAVAILABLE');
    page = await Cdp.connect(target.webSocketDebuggerUrl);
    const requests = new Set<string>(), processing = new Set<Promise<void>>();
    let lastResponse = 0, rateLimited = false;
    page.on('Network.requestWillBeSent', event => {
      if (event.request?.url !== 'https://api.tv.dmm.com/graphql' || event.request.method !== 'POST') return;
      try {
        const body = JSON.parse(event.request.postData ?? '{}');
        if (['FetchVideo','FetchVideoEpisodes'].includes(body.operationName) && /^\s*query\b/.test(body.query)) requests.add(event.requestId);
      } catch { /* Other page activity is ignored. */ }
    });
    page.on('Network.loadingFinished', event => {
      if (!requests.delete(event.requestId)) return;
      const task = (async () => {
        try {
          const result = await page!.send('Network.getResponseBody', { requestId:event.requestId });
          const body = JSON.parse(result.base64Encoded ? Buffer.from(result.body,'base64').toString('utf8') : result.body);
          if (!body.errors?.length) detail = mergeDmmDetail(detail, body.data?.video);
          lastResponse = Date.now();
        } catch { /* Missing public metadata leaves this item for review. */ }
      })();
      processing.add(task); void task.finally(()=>processing.delete(task));
    });
    page.on('Network.responseReceived', event => {
      if (requests.has(event.requestId) && event.response?.status === 429) rateLimited = true;
    });
    page.on('Network.loadingFailed', event => { requests.delete(event.requestId); });
    await page.send('Network.enable');
    await page.send('Network.setBlockedURLs', { urls:['*.mp4*','*.m3u8*','*.mpd*','*.m4s*','*.mp3*','*.aac*'] });
    await page.send('Page.navigate', { url:detail.url });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new SafeError('CANCELLED');
      if (rateLimited) throw new SafeError('DMM_RATE_LIMITED',60000);
      await delay(200, undefined, { signal });
      if (detail.title && detail.episodes.length && !requests.size && !processing.size && Date.now()-lastResponse>=700) break;
    }
    await Promise.all(processing);
    if (!detail.title || !detail.categories.length) throw new SafeError('DMM_DETAIL_UNAVAILABLE');
    return detail;
  } catch (error) {
    if (error instanceof SafeError) throw error;
    throw new SafeError(signal?.aborted ? 'CANCELLED' : 'DMM_DETAIL_UNAVAILABLE');
  } finally {
    page?.close();
    if (browser && targetId) { try { await browser.send('Target.closeTarget',{targetId}); } catch {} }
    browser?.close();
  }
}
