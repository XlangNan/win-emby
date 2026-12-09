// 在线歌词 / 封面来源：NeteaseCloudMusicApi（netease-api）与 Meting API，二选一（都填时优先 netease-api）
import { httpFetch } from '../emby/http';
import { loadOpts } from './prefs';

export interface OnlineHit { key: string; title: string; artist: string; album: string; dur?: number; pic: string; source: 'netease' | 'meting'; id: string; lrc?: string }
const str = (v: unknown): string => (v == null ? '' : String(v));

export const onlineConfigured = (): boolean => !!(loadOpts().neteaseApi || loadOpts().metingApi);

/** 带超时的请求：12 秒没响应就报错，并把具体地址写进错误里，方便判断是哪里不通 */
async function req(url: string): Promise<Response> {
  const ctl = new AbortController();
  const tm = window.setTimeout(() => ctl.abort(), 12000);
  try {
    const res = await httpFetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`接口返回 ${res.status}（${shortUrl(url)}）`);
    return res;
  } catch (e) {
    if (e instanceof Error && /接口返回/.test(e.message)) throw e;
    throw new Error(`连不上 ${shortUrl(url)}：${e instanceof Error ? e.message : String(e)}`);
  } finally { window.clearTimeout(tm); }
}
const shortUrl = (u: string): string => u.replace(/\?.*$/, '');
async function getJson<T>(url: string): Promise<T> {
  const res = await req(url);
  const t = await res.text();
  try { return JSON.parse(t) as T; } catch { throw new Error(`返回的不是 JSON（${shortUrl(url)}）：${t.slice(0, 60)}`); }
}
async function getText(url: string): Promise<string> { return (await req(url)).text(); }
/** 补 http://，去掉末尾斜杠；如果粘贴成了完整接口地址（/search、/cloudsearch、/lyric…）也截回根地址 */
const withBase = (u: string): string => {
  let s = u.trim();
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  return s.replace(/\/(cloudsearch|search|lyric|song\/detail)\/?(\?.*)?$/i, '').replace(/\/+$/, '');
};

export async function searchOnline(q: string): Promise<OnlineHit[]> {
  const o = loadOpts();
  const kw = q.trim();
  if (!kw) return [];
  // 两个都填了：先用 netease-api，连不上或没搜到就换 Meting
  if (o.neteaseApi && o.metingApi) {
    let first: OnlineHit[] = [], err: unknown = null;
    try { first = await searchNetease(kw); } catch (e) { err = e; }
    if (first.length) return first;
    try { return await searchMeting(kw); } catch (e2) { if (err) throw err; throw e2; }
  }
  if (o.neteaseApi) return searchNetease(kw);
  if (o.metingApi) return searchMeting(kw);
  throw new Error('还没有设置在线来源：到「设置 → 音乐选项」里填写 netease-api 或 meting-api 的地址');
}

async function searchNetease(kw: string): Promise<OnlineHit[]> {
  const o = loadOpts();
  {
    const base = withBase(o.neteaseApi);
    type R = { result?: { songs?: { id: number; name: string; ar?: { name: string }[]; artists?: { name: string }[]; dt?: number; al?: { name: string; picUrl?: string }; album?: { name: string; picUrl?: string } }[] } };
    let r: R;
    try { r = await getJson<R>(`${base}/cloudsearch?keywords=${encodeURIComponent(kw)}&limit=12`); }
    catch (e1) {
      try { r = await getJson<R>(`${base}/search?keywords=${encodeURIComponent(kw)}&limit=12`); }
      catch { throw e1; }
    }
    return (r.result?.songs || []).map((x) => {
      const al = x.al || x.album;
      const pic = al?.picUrl ? `${al.picUrl}${al.picUrl.includes('?') ? '' : '?param=600y600'}` : '';
      return { key: `n${x.id}`, title: x.name, artist: (x.ar || x.artists || []).map((a) => a.name).join(' / '), album: al?.name || '', dur: x.dt ? x.dt / 1000 : undefined, pic, source: 'netease' as const, id: String(x.id) };
    });
  }
}

/** Meting 的接口在 /api。只填了主机和端口（没带路径）时自动补 /api，免得请求打到网站根路径得到 404 */
function metingBases(): string[] {
  const b = loadOpts().metingApi.trim().replace(/^(?!https?:\/\/)/i, 'http://');
  try {
    const u = new URL(b);
    if ((u.pathname === '/' || u.pathname === '') && !u.search) return [`${u.origin}/api`, u.origin];
  } catch { /* 地址写得不对：按原样用 */ }
  return [b];
}

async function searchMeting(kw: string): Promise<OnlineHit[]> {
  {
    let raw: Record<string, unknown>[] | { data?: Record<string, unknown>[] } | null = null, err: unknown = null;
    for (const b of metingBases()) {
      try { raw = await getJson(`${b}${b.includes('?') ? '&' : '?'}server=netease&type=search&id=${encodeURIComponent(kw)}`); break; } catch (e) { err ??= e; }
    }
    if (!raw) throw err;
    const r = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
    return r.map((x, i) => ({
      key: `m${i}`, title: str(x.title || x.name), artist: str(x.author || x.artist), album: '', pic: str(x.pic), source: 'meting' as const, id: str(x.id || x.songid || ''), lrc: str(x.lrc),
    }));
  }
}

export async function fetchLyric(h: OnlineHit): Promise<string> {
  const o = loadOpts();
  if (h.source === 'netease') {
    const r = await getJson<{ lrc?: { lyric?: string } }>(`${withBase(o.neteaseApi)}/lyric?id=${encodeURIComponent(h.id)}`);
    const t = str(r.lrc?.lyric);
    if (!t.trim()) throw new Error('这首歌在网易云上没有歌词');
    return t;
  }
  const l = h.lrc || '';
  let t = '';
  if (l.includes('[') && !/^https?:\/\//i.test(l)) t = l;
  else {
    // Meting 返回的歌词地址常写成它自己看到的内网地址（如 http://192.168.x.x:8091/api?...&auth=...），手机在外面连不上。
    // 所以优先把地址的「主机部分」换成你在设置里填的那个，保留后面的 ?server=…&auth=…（鉴权码要原样带上）
    const base = metingBases()[0].replace(/\/+$/, '');
    const cands: string[] = [];
    if (/^https?:\/\//i.test(l)) {
      try {
        const u = new URL(l), b = new URL(base);
        if (u.host !== b.host) cands.push(`${b.origin}${u.pathname}${u.search}`, `${base}${u.search}`);
      } catch { /* 地址解析失败：直接用原地址 */ }
      cands.push(l);
    }
    // 最后一招：只按歌曲 id 取（没有 auth，开了鉴权的服务会拒绝，返回 402 / 403）
    if (h.id) cands.push(`${base}${base.includes('?') ? '&' : '?'}server=netease&type=lrc&id=${encodeURIComponent(h.id)}`);
    let lastErr: unknown = null;
    for (const c of [...new Set(cands)]) {
      try { t = await getText(c); if (t.trim()) break; } catch (e) { lastErr = e; }
    }
    if (!t.trim() && lastErr) throw lastErr;
  }
  if (!t.trim()) throw new Error('没有取到歌词');
  return t;
}

/** 下载封面并缩小成 JPEG（≤500px）的 data URL，保存在本机，之后不依赖外网 */
export async function fetchCoverData(url: string): Promise<string> {
  if (!url) throw new Error('这条结果没有封面');
  // Meting 的封面地址同样可能是内网地址：先换成你填的主机再试，不行再用原地址
  const urls = [url];
  try {
    const m = loadOpts().metingApi;
    if (m && /\/api\?.*server=/.test(url)) { const u = new URL(url), b = new URL(withBase(m)); if (u.host !== b.host) urls.unshift(`${b.origin}${u.pathname}${u.search}`); }
  } catch { /* 忽略 */ }
  let last = '';
  for (const x of urls) {
    try {
      const res = await httpFetch(x);
      if (!res.ok) { last = `封面下载失败 ${res.status}`; continue; }
      return await imageToData(await res.blob());
    } catch (e) { last = e instanceof Error ? e.message : String(e); }
  }
  throw new Error(last || '封面下载失败');
}
export async function imageToData(blob: Blob): Promise<string> {
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, 500 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
  c.getContext('2d')?.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return c.toDataURL('image/jpeg', 0.86);
}

/** 歌手简介：netease-api 先按名字搜歌手（歌手名或别名要完全对得上才采用，避免串到同名别人），再取 /artist/desc。没配 netease-api 返回空串 */
export async function fetchArtistBio(name: string): Promise<string> {
  const o = loadOpts();
  if (!o.neteaseApi || !name.trim()) return '';
  const base = withBase(o.neteaseApi);
  type S = { result?: { artists?: { id: number; name: string; alias?: string[]; alia?: string[] }[] } };
  const kw = encodeURIComponent(name.trim());
  let r: S;
  try { r = await getJson<S>(`${base}/cloudsearch?keywords=${kw}&type=100&limit=5`); }
  catch (e1) {
    try { r = await getJson<S>(`${base}/search?keywords=${kw}&type=100&limit=5`); }
    catch { throw e1; }
  }
  const n = (t: string): string => t.toLowerCase().replace(/[\s·.\-_()（）\[\]【】'"]/g, '');
  const want = n(name);
  const hit = (r.result?.artists || []).find((a) => n(a.name) === want || [...(a.alias || []), ...(a.alia || [])].some((x) => n(x) === want));
  if (!hit) return '';
  type D = { briefDesc?: string; introduction?: { ti?: string; txt?: string }[] };
  const d = await getJson<D>(`${base}/artist/desc?id=${hit.id}`);
  const brief = str(d.briefDesc).trim();
  const parts: string[] = [];
  if (brief) parts.push(brief);
  for (const x of d.introduction || []) {
    const txt = str(x.txt).trim();
    if (!txt || txt === brief) continue;
    parts.push(x.ti ? `【${str(x.ti).trim()}】\n${txt}` : txt);
  }
  return parts.join('\n\n');
}
