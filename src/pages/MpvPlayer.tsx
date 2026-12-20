// MPV 播放页：画面由内嵌的 libmpv 渲染（原生子窗口，支持 HDR10 / HLG / 杜比视界），
// 网页层背景透明，只画控制条与右侧信息抽屉。mpv 起不来时通知上层改用 HTML5 播放器。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import PlayerDrawer from '../components/PlayerDrawer';
import { httpFetch } from '../emby/http';
import { absUrl, directStreamUrl, emby, posterUrl, subtitleUrl, thumbUrl } from '../emby/client';
import { fmtDuration, ticksToSec } from '../emby/format';
import type { EmbyItem, MediaSource, MediaStream } from '../emby/types';
import { openMpv, type MpvSession } from '../lib/mpv';
import { openVlc } from '../lib/vlc';
import { syncStatusBar } from '../lib/theme';
import { androidBridge, isAndroid, isIOS, isMobileApp } from '../lib/platform';
import { useWheelVolume } from '../lib/wheelVol';
import { getManual, setManual } from '../lib/introManual';
import { syncSeriesMarkers } from '../lib/markerSync';
import DanmakuLayer from '../components/DanmakuLayer';
import { clearDanmakuCache, fetchDanmaku, loadDanmaku, loadDmPick, saveDanmaku, saveDmPick, type Dm, type DmPick } from '../lib/danmaku';
import DanmakuPicker from '../components/DanmakuPicker';
import PartyPanel from '../components/PartyPanel';
import { usePartySync, type PartyAdapter } from '../lib/usePartySync';
import { partyUrl } from '../lib/party';
import { loadHw, loadViaEmby, saveHw, saveViaEmby, type HwPref } from '../lib/hwpref';
import { fetchIntroDb, introDbOn, type IntroInfo } from '../lib/introdb';
import { loadPlayPrefs, savePlayPrefs, setTrackMemory } from '../lib/prefs';
import { applySubStyle, loadSubStyle, saveSubStyle, SUB_DEFAULT, type SubStyle } from '../lib/substyle';
import { pickInitialTracks } from '../lib/tracks';
import { usePlayItem } from '../lib/usePlayItem';
import { winClose, winIsFullscreen, winMinimize, winOnClose, winSetFullscreen, winToggleMax } from '../lib/win';

/** 告诉 Emby「什么都能直接播」，只是为了拿到 PlaySessionId，真正的文件由 mpv 解码 */
const DIRECT_ALL_PROFILE = {
  Name: 'Weave MPV',
  MaxStreamingBitrate: 1_000_000_000,
  MaxStaticBitrate: 1_000_000_000,
  DirectPlayProfiles: [{ Type: 'Video' }, { Type: 'Audio' }],
  TranscodingProfiles: [],
  SubtitleProfiles: [],
};

/** 直连播放出问题（片源中间有损坏）时的兜底：让 Emby 服务器自己转封装 / 转码成 HLS 再播，和 Emby 官方客户端的做法一样 */
const TRANSCODE_PROFILE = {
  Name: 'Weave MPV Transcode',
  MaxStreamingBitrate: 40_000_000,
  MaxStaticBitrate: 40_000_000,
  DirectPlayProfiles: [],
  TranscodingProfiles: [{ Type: 'Video', Container: 'ts', Protocol: 'hls', VideoCodec: 'h264', AudioCodec: 'aac,mp3', Context: 'Streaming', MaxAudioChannels: '6', BreakOnNonKeyFrames: true }],
  SubtitleProfiles: [],
};

/** strm / 网络源：Path 就是远端直链，和 Emby 官方客户端一样让播放器直接去取，不经过 Emby 服务器中转 */
const remoteUrl = (s?: MediaSource): string => {
  const p = (s?.Path || '').trim();
  if (!/^https?:\/\//i.test(p)) return '';
  // 把地址里的中文 / 空格等规范成百分号编码（Emby 官方客户端的网络层会自动做，FFmpeg 不会：同一个网盘里文件名带中文、空格的会被拒绝）
  try { return new URL(p).href; } catch { return p; }
};

/** 直链被拒绝（403 等）时依次尝试的 User-Agent：浏览器 / Emby 安卓客户端 / VLC */
/** 播放页里手动切内核：把当前进度交给重新挂载的播放器（不依赖 Emby 里还没写回的进度） */
let handoff: { id: string; sec: number } | null = null;

const UA_LIST = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Emby/4.8 (Linux; Android 13) ExoPlayerLib/2.18.7',
  'VLC/3.0.20 LibVLC/3.0.20',
];
const UA_NAMES = ['浏览器', 'Emby 客户端', 'VLC'];
const UA_KEY = 'wemby-ua';
const hostOf = (u: string): string => { try { return new URL(u).host; } catch { return ''; } };
const loadUaMap = (): Record<string, number> => { try { return JSON.parse(localStorage.getItem(UA_KEY) || '{}') as Record<string, number>; } catch { return {}; } };
const saveUa = (host: string, i: number): void => { if (!host) return; try { const m = loadUaMap(); m[host] = i; localStorage.setItem(UA_KEY, JSON.stringify(m)); } catch { /* ignore */ } };
/** 向片源发一个 1KB 的范围请求（带指定 UA），看它给不给数据 */
async function probeStatus(url: string, ua?: string): Promise<{ code: number; text: string }> {
  if (!/^https?:\/\//i.test(url)) return { code: 0, text: '不是网络地址' };
  try {
    const ac = new AbortController();
    const to = window.setTimeout(() => ac.abort(), 8000);
    const h: Record<string, string> = { Range: 'bytes=0-1023' };
    if (ua) h['User-Agent'] = ua;
    const r = await httpFetch(url, { headers: h, signal: ac.signal });
    const buf = await r.arrayBuffer();
    window.clearTimeout(to);
    const head = r.ok ? '' : ` 「${new TextDecoder().decode(buf.slice(0, 100)).replace(/[^\x20-\x7e\u4e00-\u9fa5]+/g, ' ').trim()}」`;
    return { code: r.status, text: `HTTP ${r.status}${head}` };
  } catch (e) { return { code: 0, text: `请求失败（${e instanceof Error ? e.name : '错误'}）` }; }
}

const audioLabel = (s: MediaStream): string =>
  s.DisplayTitle || [s.Language, s.Codec?.toUpperCase(), s.Channels ? `${s.Channels}ch` : ''].filter(Boolean).join(' · ') || `音轨 ${s.Index}`;
const subLabel = (s: MediaStream): string =>
  s.DisplayTitle || [s.Language, s.Codec?.toUpperCase()].filter(Boolean).join(' · ') || `字幕 ${s.Index}`;

/** 「4K · 杜比视界」之类的画面标签 */
/** 播放器图标：描边 + 一层淡淡的实心底色，比纯线条更有分量 */
function Ico({ f, d, size = 22 }: { f?: string; d: string; size?: number }): React.ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {f && <path d={f} fill="currentColor" fillOpacity=".22" stroke="none" />}
      <path d={d} />
    </svg>
  );
}
const IC = {
  next: { f: 'M6 5l10 7-10 7Z', d: 'M6 5l10 7-10 7Z M19 5v14' },
  intro: { f: 'M3.5 5l7.5 7-7.5 7Z M12.5 5l7.5 7-7.5 7Z', d: 'M3.5 5l7.5 7-7.5 7Z M12.5 5l7.5 7-7.5 7Z' },
  sleep: { f: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z', d: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z' },
  party: { f: 'M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', d: 'M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z M3.5 19a5.5 5.5 0 0 1 11 0 M16 6.3a3 3 0 0 1 0 5.4 M17.5 14a5.5 5.5 0 0 1 3 5' },
  rotate: { f: 'M8 3h8a1.5 1.5 0 0 1 1.5 1.5v15A1.5 1.5 0 0 1 16 21H8a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 8 3Z', d: 'M8 3h8a1.5 1.5 0 0 1 1.5 1.5v15A1.5 1.5 0 0 1 16 21H8a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 8 3Z M20.5 9.5a9 9 0 0 0-3-4 M3.5 14.5a9 9 0 0 0 3 4' },
  eps: { f: 'M3 5.5A2.5 2.5 0 0 1 5.5 3h13A2.5 2.5 0 0 1 21 5.5v13a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 18.5Z', d: 'M3 5.5A2.5 2.5 0 0 1 5.5 3h13A2.5 2.5 0 0 1 21 5.5v13a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 18.5Z M8 8.5h8.5 M8 12h8.5 M8 15.5h5' },
  speed: { f: 'M4.9 18.5A9 9 0 1 1 19.1 18.5Z', d: 'M4.9 18.5A9 9 0 1 1 19.1 18.5Z M12 14.5l4-4 M12 14.5h.01' },
  audio: { f: 'M7 8h2v8H7Z M15 6h2v12h-2Z', d: 'M4 10.5v3 M8 7v10 M12 3.5v17 M16 6.5v11 M20 10v4' },
  sub: { f: 'M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z', d: 'M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z M7 11.5h4 M13 11.5h4 M7 15h2.5 M12 15h5' },
  danmu: { f: 'M4 5h16v11H11l-4 3.5V16H4Z', d: 'M4 5h16v11H11l-4 3.5V16H4Z M8 9h8 M8 12h5' },
};

function videoBadge(src?: MediaSource): string {
  const v = src?.MediaStreams?.find((s) => s.Type === 'Video');
  if (!v) return '';
  const h = v.Height || 0;
  const res = h >= 2000 ? '4K' : h >= 1400 ? '2K' : h >= 1000 ? '1080P' : h >= 700 ? '720P' : h ? `${h}P` : '';
  const t = `${v.VideoRangeType || ''} ${v.VideoRange || ''}`.toLowerCase();
  const range = t.includes('dovi') || t.includes('dolby')
    ? '杜比视界'
    : t.includes('hdr10plus')
      ? 'HDR10+'
      : t.includes('hlg')
        ? 'HLG'
        : t.includes('hdr10')
          ? 'HDR10'
          : t.includes('hdr')
            ? 'HDR'
            : '';
  return [res, range].filter(Boolean).join(' · ');
}

export default function MpvPlayer({ id, onFail }: { id: string; onFail: (msg: string) => void }) {
  const nav = useNavigate();
  const [qs] = useSearchParams();
  const wantSrc = qs.get('src') || '';
  const { item, episodes, nextEp } = usePlayItem(id);
  // 片尾「接下来播放」提示：可手动关掉；换集后恢复
  const [upOff, setUpOff] = useState(false);
  useEffect(() => setUpOff(false), [id]);
  const sessRef = useRef<MpvSession | null>(null);
  const playRef = useRef<{ source: MediaSource; playSessionId?: string } | null>(null);
  const posRef = useRef(0);
  const pausedRef = useRef(true);
  const endedRef = useRef(false);
  const startedRef = useRef(false); // 已经收到真实播放位置（之前不回报，避免用 0 覆盖续播进度）
  const stoppedRef = useRef(false);
  const hoverUi = useRef(false);
  const hideTimer = useRef<number | null>(null);
  const extSid = useRef<Map<number, number>>(new Map());
  const nextRef = useRef<EmbyItem | null>(null);
  const exitRef = useRef<() => Promise<void>>(async () => {});
  nextRef.current = nextEp;

  const [busy, setBusy] = useState(true);
  const [err, setErr] = useState('');
  // 画面还没出来（或出错）时垫一层黑底：窗口是透明的，不垫的话会透出桌面 / 后面的窗口
  const [started, setStarted] = useState(false);
  useEffect(() => { if (!busy && !err) setStarted(true); }, [busy, err]);
  const waitCls = started ? '' : ' we-wait';
  const [paused, setPaused] = useState(true);
  const [caching, setCaching] = useState(false);
  const cachingRef = useRef(false);
  const durRef = useRef(0);
  // 损坏片段自救：卡住 / 中途被打断时，先换软解重试，再逐级跳过坏的一段
  const recRef = useRef({ n: 0, still: 0, last: -1, at: 0, sw: false, deny: 0 });
  const [recTip, setRecTip] = useState('');
  const recoverRef = useRef<(why: string, diag?: string) => void>(() => undefined);
  const transRef = useRef(false);
  const toTranscodeRef = useRef<(why: string) => void>(() => undefined);
  toTranscodeRef.current = (why: string): void => {
    const s = sessRef.current;
    if (!s || transRef.current) return;
    transRef.current = true;
    const pos = posRef.current;
    const tip = (t: string): void => { setRecTip(t); window.setTimeout(() => setRecTip(''), 7000); };
    tip(`${why}，正在改用服务器转码播放…`);
    void (async () => {
      try {
        const info = await emby.playbackInfo(id, { deviceProfile: TRANSCODE_PROFILE, maxBitrate: 40_000_000 });
        const src = info.MediaSources?.[0];
        const url = src?.TranscodingUrl ? absUrl(src.TranscodingUrl) : '';
        if (!src || !url) throw new Error('服务器没有给出转码地址（检查 Emby 的转码设置 / ffmpeg 是否可用）');
        playRef.current = { source: { ...src, MediaStreams: src.MediaStreams || playRef.current?.source.MediaStreams }, playSessionId: info.PlaySessionId };
        recRef.current.still = 0;
        recRef.current.last = -1;
        curUrlRef.current = url;
        await s.loadfile(url, pos > 1 ? { start: pos.toFixed(1) } : {});
        tip('已改用服务器转码播放（音轨以服务器默认为准）');
      } catch (e) {
        transRef.current = false;
        tip(`转码播放失败：${e instanceof Error ? e.message : '未知错误'}`);
      }
    })();
  };
  const curUrlRef = useRef('');
  const embyUrlRef = useRef('');
  /** 直链被服务器拒绝（403）/ 反复卡住：改经 Emby 服务器中转取流，从当前位置继续 */
  const toEmbyRef = useRef<(why: string, persist?: boolean) => void>(() => undefined);
  toEmbyRef.current = (why: string, persist = false): void => {
    const s = sessRef.current;
    const url = embyUrlRef.current;
    if (!s || !url || curUrlRef.current === url) return;
    if (persist) saveViaEmby(true);
    const pos = posRef.current;
    curUrlRef.current = url;
    recRef.current.still = 0;
    recRef.current.last = -1;
    setRecTip(`${why}，已改经 Emby 服务器中转播放，从当前位置继续`);
    window.setTimeout(() => setRecTip(''), 8000);
    const o: Record<string, string> = { start: Math.max(0, pos - 2).toFixed(1) };
    if (aid != null) o.aid = String(aid);
    o.sid = sid != null ? String(sid) : 'no';
    void s.loadfile(url, o).catch(() => undefined);
  };
  // 起播看门狗：播放器打开不了片源时不会报错，只是一直转圈。超时还没出画面 → 依次换：不同的 User-Agent（不少网盘直链会拒绝
  // 播放器默认的 libmpv，浏览器 / Emby 客户端的 UA 却放行）→ Emby 服务器中转 → 服务器转码 → 显示原因。试成功的 UA 会按域名记住。
  const openTimer = useRef(0);
  const openLeft = useRef<string[]>([]);
  const openLog = useRef<string[]>([]);
  const uaIdx = useRef(-1);
  const uaSwitched = useRef(false);
  const openWaited = useRef(false);
  const armOpen = (ms: number): void => { window.clearTimeout(openTimer.current); openTimer.current = window.setTimeout(() => void openFailRef.current(), ms); };
  const openFailRef = useRef<() => Promise<void>>(async () => undefined);
  openFailRef.current = async (): Promise<void> => {
    const s = sessRef.current;
    if (startedRef.current || endedRef.current || !s) return;
    const url = curUrlRef.current;
    const step = openLeft.current.shift();
    if (step === 'emby') { openLog.current.push('改经 Emby 中转'); toEmbyRef.current('片源原始地址打不开'); armOpen(20000); return; }
    if (step === 'trans') { openLog.current.push('改用服务器转码'); transRef.current = false; toTranscodeRef.current('原文件打不开'); armOpen(30000); return; }
    if (step && step.startsWith('ua:')) {
      const i = Number(step.slice(3));
      if (i === uaIdx.current) { void openFailRef.current(); return; }
      const curUa = uaIdx.current >= 0 ? UA_LIST[uaIdx.current] : undefined;
      const pr = await probeStatus(url, curUa);
      openLog.current.push(`${curUa ? UA_NAMES[uaIdx.current] : '默认'} UA：${pr.text}`);
      if (startedRef.current || sessRef.current !== s) return;
      // 片源其实在正常响应（只是起播慢）：再等一次，不要重启
      if ((pr.code === 200 || pr.code === 206) && !openWaited.current) { openWaited.current = true; openLeft.current.unshift(step); armOpen(15000); return; }
      uaIdx.current = i;
      uaSwitched.current = true;
      setRecTip(`片源没有响应，换「${UA_NAMES[i]}」身份重新连接…`);
      window.setTimeout(() => setRecTip(''), 6000);
      try {
        await s.set('user-agent', UA_LIST[i]);
        const o: Record<string, string> = { start: Math.max(0, posRef.current - 2).toFixed(1) };
        if (aid != null) o.aid = String(aid);
        o.sid = sid != null ? String(sid) : 'no';
        await s.loadfile(url, o);
      } catch { /* ignore */ }
      armOpen(12000);
      return;
    }
    // 全部试完：把原因摆出来
    let probe = '';
    if (/^https?:\/\//i.test(url)) {
      const pr = await probeStatus(url, uaIdx.current >= 0 ? UA_LIST[uaIdx.current] : undefined);
      let shown = url;
      try { const u = new URL(url); shown = `${u.host}${decodeURIComponent(u.pathname)}${u.search ? `?（参数 ${u.search.length} 字符）` : ''}`; } catch { /* ignore */ }
      const odd = /[\s#\[\]&+%{}|^]/.test(decodeURIComponent((() => { try { return new URL(url).pathname; } catch { return ''; } })())) ? '文件名含空格 / # [] & + % 等特殊符号' : '文件名没有特殊符号';
      probe = `当前片源响应：${pr.text}\n地址：${shown}\n${odd}`;
    }
    if (startedRef.current) return;
    setBusy(false);
    setErr(`这个视频播放不了\n${openLog.current.length ? `${openLog.current.join('\n')}\n` : ''}${probe ? `${probe}\n` : ''}可以点下面的「用 VLC 打开」（需要电脑装了 VLC）`);
  };
  /** 交给本机 VLC 播放（先暂停 MPV，从当前位置开始） */
  const toVlc = async (): Promise<void> => {
    const url = curUrlRef.current;
    if (!url) return;
    void sessRef.current?.set('pause', true).catch(() => undefined);
    const msg = await openVlc(url, posRef.current, item?.Name || '');
    setRecTip(msg || '已交给 VLC 播放');
    window.setTimeout(() => setRecTip(''), 6000);
  };
  const diagRef = useRef<() => Promise<string>>(async () => '');
  diagRef.current = async (): Promise<string> => {
    const s = sessRef.current;
    if (!s) return '';
    const g = async (n: string, t: string): Promise<string> => { try { const v = await s.get(n, t); return v == null ? '-' : typeof v === 'number' ? String(Math.round(v * 100) / 100) : String(v); } catch { return '?'; } };
    const [hwd, codec, drop, vdel, idle, eof, cache, tp] = await Promise.all([
      g('hwdec-current', 'string'), g('video-codec', 'string'), g('decoder-frame-drop-count', 'int64'), g('vo-delayed-frame-count', 'int64'),
      g('core-idle', 'flag'), g('eof-reached', 'flag'), g('demuxer-cache-time', 'double'), g('time-pos', 'double'),
    ]);
    const [fmt, sp, fsz, spd] = await Promise.all([g('file-format', 'string'), g('stream-pos', 'int64'), g('stream-end', 'int64'), g('cache-speed', 'int64')]);
    // 直接向片源发一个 64KB 的范围请求：能区分「片源本身不给数据」和「播放器解析 / 解码出了问题」
    let probe = '未探测';
    const url = curUrlRef.current;
    const at = Number(sp);
    const one = async (from: number): Promise<string> => {
      const t0 = performance.now();
      try {
        const ac = new AbortController();
        const to = window.setTimeout(() => ac.abort(), 8000);
        const r = await httpFetch(url, { headers: { Range: `bytes=${from}-${from + 65535}` }, signal: ac.signal });
        const buf = await r.arrayBuffer();
        window.clearTimeout(to);
        let txt = '';
        if (!r.ok) txt = ` 「${new TextDecoder().decode(buf.slice(0, 90)).replace(/\s+/g, ' ')}」`;
        return `HTTP ${r.status} · ${buf.byteLength}B · ${Math.round(performance.now() - t0)}ms${txt}`;
      } catch (e) {
        return `失败/超时（${e instanceof Error ? e.name : '错误'}）`;
      }
    };
    if (/^https?:\/\//i.test(url) && Number.isFinite(at)) {
      const [p1, p0] = await Promise.all([one(at), one(0)]);
      probe = `读取位置 ${p1}\n文件开头 ${p0}`;
    }
    const via = /\/Videos\/.+\/stream/i.test(url) ? 'Emby 中转' : /^https?:/i.test(url) ? '直链' : '转码';
    return `位置 ${tp}s · 解码 ${hwd} · 缓冲到 ${cache}s\n编码 ${codec} · 容器 ${fmt} · ${via}\n丢帧 ${drop} · 延迟帧 ${vdel} · idle ${idle} · eof ${eof}\n读到字节 ${sp} / ${fsz} · 速度 ${spd}\n片源探测：\n${probe}`;
  };
  recoverRef.current = (why: string, diag?: string): void => {
    const s = sessRef.current;
    const r = recRef.current;
    if (!s || endedRef.current) return;
    const pos = posRef.current;
    r.n += 1;
    r.at = Date.now();
    r.still = 0;
    // 片源返回 403（常见原因：同一个文件正被别的设备同时播放，片源限制了并发）：不要升级成软解 / 转码 / 跳过，
    // 只是每隔几秒重新连一次，等对方释放连接后自动继续
    const deny = !!diag && /HTTP 403|\[403重试\]/.test(diag);
    if (deny) { r.deny += 1; r.n = 1; }
    const shown = diag && !diag.startsWith('[') ? diag : '';
    const tip = (t: string): void => { const m = shown ? `${t}\n${shown}` : t; setRecTip(m); window.setTimeout(() => setRecTip(''), shown ? 14000 : 6000); };
    void (async () => {
      try {
        const url = curUrlRef.current;
        // 重新打开同一个地址：直链（含网盘 302 跳转）每次请求会拿到新的下载地址；播放器自己的断线重连只会反复请求
        // 旧地址，旧地址过期 / 被拒（403）后就一直卡住，Emby 官方客户端每次都重新请求原地址所以没事
        const reopen = async (): Promise<void> => {
          const o: Record<string, string> = { start: Math.max(0, pos - 2).toFixed(1) };
          if (aid != null) o.aid = String(aid);
          o.sid = sid != null ? String(sid) : 'no';
          await s.loadfile(url, o);
        };
        if (deny && url && !transRef.current) {
          tip(`片源拒绝访问（403）。如果同一个文件正被别的设备同时播放，片源可能限制了同时观看的数量。已自动重试 ${r.deny} 次，对方释放后会自动继续`);
          await reopen();
        } else if (r.n === 1 && url && !transRef.current) {
          tip(`${why}，已重新连接片源并从当前位置继续`);
          await reopen();
        } else if (r.n === 2 && url && !transRef.current) {
          if (!r.sw) { r.sw = true; await s.set('hwdec', 'no'); }
          tip(`${why}，已换软件解码并重新连接`);
          await reopen();
        } else if (r.n === 3 && !transRef.current) {
          toTranscodeRef.current(why);
        } else if (r.n <= 5) {
          const jump = r.n <= 4 ? 20 : 60;
          tip(`${why}，已跳过这段损坏的数据（${jump} 秒）`);
          await s.cmd('seek', [String(pos + jump), 'absolute+keyframes']);
        } else {
          tip(`${why}：这个位置没法继续播放，可以拖动进度条到后面`);
        }
      } catch { /* ignore */ }
    })();
  };
  useEffect(() => {
    const t = window.setInterval(() => {
      if (!sessRef.current || !startedRef.current || endedRef.current) return;
      const r = recRef.current;
      if (pausedRef.current || cachingRef.current) { r.still = 0; return; }
      const pos = posRef.current;
      if (Math.abs(pos - r.last) < 0.05) r.still += 1;
      else {
        r.still = 0;
        r.last = pos;
        if (r.n > 0 && Date.now() - r.at > 30000) { r.n = 0; r.deny = 0; } // 之后连续正常播了 30 秒：恢复计数
      }
      if (r.still >= 6) {
        r.still = -8;
        void (async () => {
          // 先向播放器核对一次「到底是不是暂停了」：本地记录的暂停状态可能落后（比如一起看时被房间暂停），那不是卡住
          await syncPauseRef.current();
          if (pausedRef.current) { r.still = 0; return; }
          // 已经确认是 403 的话，后面的重试不再做探测（探测本身也是两次额外请求）
          if (r.deny > 0) recoverRef.current('画面卡住了', '[403重试]');
          else { const d = await diagRef.current(); console.warn('[weave] 播放卡住', d); recoverRef.current('画面卡住了', d); }
        })();
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, []);
  const [cur, setCur] = useState(0);
  const [dur, setDur] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [vol, setVol] = useState(100);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [aid, setAid] = useState<number | null>(null);
  const [sid, setSid] = useState<number | null>(null);
  const [hw, setHw] = useState('');
  const isExo = isAndroid && loadPlayPrefs().engine === 'exo' && !!(window as unknown as { AndroidExo?: unknown }).AndroidExo;
  const RATIOS: [string, string][] = [['fit', '适应'], ['zoom', '铺满裁切'], ['fill', '拉伸']];
  const [ratio, setRatio] = useState(() => { try { return localStorage.getItem('wemby-exo-ratio') || 'fit'; } catch { return 'fit'; } });
  const cycleRatio = (): void => {
    const n = RATIOS[(RATIOS.findIndex((r) => r[0] === ratio) + 1) % RATIOS.length][0];
    setRatio(n);
    try { localStorage.setItem('wemby-exo-ratio', n); } catch { /* ignore */ }
    void sessRef.current?.set('exo-resize', n);
  };
  const [full, setFull] = useState(false);
  const [uiShown, setUiShown] = useState(true);
  const [menu, setMenu] = useState<'' | 'audio' | 'sub' | 'speed' | 'party' | 'eps' | 'substyle' | 'sleep' | 'danmu' | 'intro'>('');
  const seekRef = useRef<HTMLDivElement | null>(null);
  const [scrub, setScrub] = useState<number | null>(null);
  const scrubDrag = useRef(false);
  const scrubHold = useRef(0);
  // 松手后先保持在目标位置，等 mpv 的进度追上来（或 1.5 秒超时）再放开，避免滑块弹回旧位置
  const holdScrub = (t: number): void => {
    setScrub(t);
    window.clearTimeout(scrubHold.current);
    scrubHold.current = window.setTimeout(() => setScrub(null), 1500);
  };
  const [subStyle, setSubStyleState] = useState<SubStyle>(loadSubStyle);
  const [fps, setFps] = useState(0);
  const [dmCfg, setDmCfg] = useState(loadDanmaku);
  const [dmList, setDmList] = useState<Dm[]>([]);
  const [dmMsg, setDmMsg] = useState('');
  const [dmSel, setDmSel] = useState(false);
  const [dmPickVer, setDmPickVer] = useState(0);
  const [idb, setIdb] = useState<IntroInfo | null>(null);
  const synced = useRef(new Set<string>());
  const [manual, setManualS] = useState<{ st?: number; en?: number; tail?: number } | null>(null);
  const [introTip, setIntroTip] = useState('');
  const [clock, setClockNow] = useState(() => new Date());
  const [sleepWarn, setSleepWarn] = useState(false);
  useEffect(() => { const t = window.setInterval(() => setClockNow(new Date()), 15000); return () => window.clearInterval(t); }, []);

  const posAt = useRef(0);
  // ───────── 一起看 ─────────
  const rateRef = useRef(1);
  rateRef.current = rate;
  const partyAd = useRef<PartyAdapter>({
    pos: () => posRef.current + (pausedRef.current || cachingRef.current ? 0 : ((performance.now() - posAt.current) / 1000) * rateRef.current),
    paused: () => pausedRef.current,
    caching: () => cachingRef.current,
    rate: () => rateRef.current,
    seek: (sec) => { void sessRef.current?.cmd('seek', [String(sec), 'absolute+exact']); }, // exact：落在准确位置，不退回到前一个关键帧（否则会一直落后、反复纠偏）
    setPause: (v) => { void sessRef.current?.set('pause', v ? 'yes' : 'no').then(() => syncPauseRef.current()); },
    sync: () => { void syncPauseRef.current(); },
    setRate: (r) => { void sessRef.current?.set('speed', r); },
  });
  const party = usePartySync(id, partyAd);
  const shownRate = party.inRoom && party.room ? party.room.state.rate : rate; // 房间里：同步微调时显示房间的倍速，不跟着抖
  const partyRef = useRef(party);
  partyRef.current = party;
  const updDm = (p: Partial<typeof dmCfg>): void => setDmCfg(saveDanmaku(p));
  // 定时关闭（手机）：sleepAt=到点时间戳；sleepEnd=播完本集/本部后退出
  const [sleepAt, setSleepAt] = useState(0);
  const [sleepEnd, setSleepEnd] = useState(false);
  const [sleepCustom, setSleepCustom] = useState('');
  useEffect(() => {
    setSleepWarn(false);
    if (!sleepAt) return;
    const t = window.setInterval(() => { const left = sleepAt - Date.now(); setSleepWarn(left > 0 && left <= 60000); }, 1000);
    return () => window.clearInterval(t);
  }, [sleepAt]);
  const sleepEndRef = useRef(false);
  sleepEndRef.current = sleepEnd;
  const [vbr, setVbr] = useState(0);
  const autoSkipArmed = useRef(false);
  const pendingSub = useRef<MediaStream | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [padHide, setPadHide] = useState(false);   // 手机：暂停时用户点屏幕收起了控制条
  const [spin, setSpin] = useState<{ d: '' | 'l' | 'r'; n: number }>({ d: '', n: 0 });   // 快进/快退按钮的转动动画

  const source = item?.MediaSources?.find((m) => m.Id === wantSrc) || item?.MediaSources?.[0];
  const streams = source?.MediaStreams || [];
  const audios = useMemo(() => streams.filter((s) => s.Type === 'Audio'), [streams]);
  const embSubs = useMemo(() => streams.filter((s) => s.Type === 'Subtitle' && !s.IsExternal), [streams]);
  const extSubs = useMemo(() => streams.filter((s) => s.Type === 'Subtitle' && s.IsExternal), [streams]);
  const badge = videoBadge(source);
  const vstream = streams.find((x) => x.Type === 'Video');
  const srcFps = vstream?.RealFrameRate || vstream?.AverageFrameRate || 0;
  const fpsShow = fps || srcFps;
  // 顶部标签 + 信息抽屉里的「当前片源」共用
  const resTag = vstream?.Width && vstream?.Height ? (vstream.Width >= 3000 || vstream.Height >= 2000 ? '4K' : vstream.Width >= 1800 || vstream.Height >= 1000 ? '1080p' : vstream.Width >= 1200 || vstream.Height >= 700 ? '720p' : 'SD') : '';
  const sizeTag = vstream?.Width && vstream?.Height ? `${vstream.Width}×${vstream.Height}` : '';
  const fpsTag = fpsShow > 0 ? `${Number(fpsShow.toFixed(3))} fps` : '';
  const mbpsTag = vbr > 0 ? `${(vbr / 1e6).toFixed(1)} Mbps` : '';
  const engTag = isExo ? 'ExoPlayer' : `MPV${hw && hw !== 'no' ? ` · ${hw}` : ''}`;
  const chipList: { t: string; hi?: boolean }[] = [
    ...(badge ? [{ t: badge, hi: true }] : resTag ? [{ t: resTag, hi: true }] : []), ...(vstream?.Codec ? [{ t: vstream.Codec.toUpperCase() }] : []),
    ...(sizeTag ? [{ t: sizeTag }] : []), ...(fpsTag ? [{ t: fpsTag }] : []), ...(mbpsTag ? [{ t: mbpsTag }] : []), { t: engTag },
  ];
  const techList: { v: string; k: string }[] = [
    ...(resTag ? [{ v: resTag, k: sizeTag }] : []), ...(vstream?.Codec ? [{ v: vstream.Codec.toUpperCase(), k: vstream.BitDepth ? `${vstream.BitDepth}-bit` : '编码' }] : []),
    ...(fpsShow > 0 ? [{ v: String(Number(fpsShow.toFixed(3))), k: 'fps' }] : []), ...(vbr > 0 ? [{ v: (vbr / 1e6).toFixed(1), k: 'Mbps' }] : []),
  ];
  const intro = useMemo(() => {
    const mm = getManual(item?.SeriesId);
    if (mm && mm.en > mm.st) return mm; // 手动设置优先
    const ch = item?.Chapters || [];
    const a = ch.find((c) => c.MarkerType === 'IntroStart');
    const b = ch.find((c) => c.MarkerType === 'IntroEnd');
    if (a && b) {
      const st = ticksToSec(a.StartPositionTicks), en = ticksToSec(b.StartPositionTicks);
      if (en > st) return { st, en };
    }
    return idb?.intro || null; // Emby 没有片头标记 → 用 TheIntroDB
  }, [item, idb, manual]);

  // 本剧设置过片头/片尾规则：新增的集一播放就自动补写到 Emby（只补没有标记的集）
  useEffect(() => {
    if (!item || item.Type !== 'Episode' || !item.SeriesId) return;
    const mm = getManual(item.SeriesId);
    if (!mm || synced.current.has(item.SeriesId)) return;
    const ch = item.Chapters || [];
    if (ch.some((c) => c.MarkerType === 'IntroStart') && (mm.tail == null || ch.some((c) => c.MarkerType === 'CreditsStart'))) return;
    synced.current.add(item.SeriesId);
    syncSeriesMarkers(item.SeriesId, { st: mm.en > mm.st ? mm.st : undefined, en: mm.en > mm.st ? mm.en : undefined, tail: mm.tail, onlyMissing: true }).catch(() => undefined);
  }, [item]);

  // TheIntroDB 片头时间 + 弹幕：都按 TMDB 编号 / 片名匹配
  useEffect(() => {
    setIdb(null);
    setDmList([]);
    setDmMsg('');
    if (!item) return;
    let dead = false;
    const ep = item.Type === 'Episode';
    void (async () => {
      try {
        const tid = ep ? (item.SeriesId ? (await emby.item(item.SeriesId)).ProviderIds?.Tmdb : '') : item.ProviderIds?.Tmdb;
        if (tid && !dead && introDbOn()) { const r = await fetchIntroDb(tid, ep ? item.ParentIndexNumber ?? 1 : undefined, ep ? item.IndexNumber : undefined); if (!dead) setIdb(r); }
      } catch { /* 查不到就算了 */ }
    })();
    const c = loadDanmaku();
    if (c.url.trim()) {
      setDmMsg('弹幕加载中…');
      fetchDanmaku(c, ep ? item.SeriesName || item.Name : item.Name, ep ? item.IndexNumber : undefined, ep ? item.ParentIndexNumber : undefined, loadDmPick(ep ? item.SeriesId || item.Id : item.Id))
        .then((l) => { if (!dead) { setDmList(l); setDmMsg(`${l.length} 条`); } })
        .catch((e: unknown) => { if (!dead) setDmMsg(e instanceof Error ? e.message : '弹幕加载失败'); });
    }
    return () => { dead = true; };
  }, [item, dmPickVer]);

  // ───────── 进度回报 ─────────
  const report = useCallback((kind: 'start' | 'progress' | 'stop'): Promise<void> => {
    const p = playRef.current;
    if (!p) return Promise.resolve();
    if (kind !== 'start' && !startedRef.current) return Promise.resolve();
    if (kind === 'stop') {
      if (stoppedRef.current) return Promise.resolve();
      stoppedRef.current = true;
    }
    const b = {
      itemId: id,
      mediaSourceId: p.source.Id,
      playSessionId: p.playSessionId,
      positionSec: posRef.current,
      paused: pausedRef.current,
      method: 'DirectPlay' as const,
    };
    if (kind === 'start') return emby.reportStart(b);
    if (kind === 'progress') return emby.reportProgress(b);
    return emby.reportStop(b);
  }, [id]);

  // ───────── mpv 属性回调 ─────────
  const onProp = useCallback((name: string, data: unknown) => {
    switch (name) {
      case 'pause': pausedRef.current = !!data; setPaused(!!data); if (data) void report('progress'); partyRef.current.onPause(!!data); break;
      case 'time-pos':
        if (typeof data === 'number') {
          posRef.current = data;
          posAt.current = performance.now();
          partyRef.current.onTime(data);
          setCur(data);
          setBusy(false);
          if (!startedRef.current) {
            startedRef.current = true;
            window.clearTimeout(openTimer.current);
            setErr('');
            if (uaSwitched.current && uaIdx.current >= 0) saveUa(hostOf(curUrlRef.current), uaIdx.current); // 这个域名换 UA 后能播：以后直接用
            void syncPauseRef.current(); // 初始 pause 事件可能没送达：起播后主动读一次
            partyRef.current.onStarted();
          }
        }
        break;
      case 'duration':
        if (typeof data === 'number') {
          durRef.current = data;
          setDur(data);
          void syncPauseRef.current();
          const p = pendingSub.current;
          if (p) {
            pendingSub.current = null;
            void pickSubRef.current(p, true);
          }
        }
        break;
      case 'container-fps': setFps(typeof data === 'number' ? data : 0); break;
      case 'video-bitrate': setVbr(typeof data === 'number' ? data : 0); break;
      case 'demuxer-cache-time': if (typeof data === 'number') setBuffered(data); break;
      case 'paused-for-cache': cachingRef.current = !!data; setCaching(!!data); partyRef.current.onCache(!!data); break;
      case 'speed': if (typeof data === 'number') { rateRef.current = data; setRate(data); partyRef.current.onRate(data); } break;
      case 'volume': if (typeof data === 'number') setVol(data); break;
      case 'mute': setMuted(!!data); break;
      case 'aid': setAid(typeof data === 'number' ? data : null); break;
      case 'sid': setSid(typeof data === 'number' ? data : null); break;
      case 'exo-error': if (!startedRef.current && typeof data === 'string') { openLog.current.push(`ExoPlayer：${data}`); armOpen(300); } break;
      case 'hwdec-current': setHw(typeof data === 'string' ? data : ''); break;
      case 'eof-reached':
        if (data === true && !endedRef.current) {
          // 离片尾还很远就读到「结尾」：是片源中间坏了，不是真的播完 → 先自救，救不了（试过 4 次）才按播完处理
          if (durRef.current > 60 && posRef.current < durRef.current - 20 && recRef.current.n < 5) { recoverRef.current('播放被中断', recRef.current.deny > 0 ? '[403重试]' : undefined); break; }
          endedRef.current = true;
          void report('stop');
          const n = nextRef.current;
          // 有下一集且开了自动连播 → 接着播；否则播完直接退出播放页（同时解除常亮，不会一直停在片尾）
          if (!sleepEndRef.current && loadPlayPrefs().autoNext && n) { if (partyRef.current.switchTo(n)) nav(`/player/${n.Id}`, { replace: true }); }
          else void exitRef.current();
        }
        break;
      default: break;
    }
  }, [nav, report]);
  // 稳定的 ref 回调：只在菜单刚打开时滚到当前集（内联函数每次渲染都会触发，导致滚动被拉回）
  const scrollToActive = useCallback((el: HTMLElement | null) => el?.scrollIntoView({ block: 'center' }), []);
  const syncPauseRef = useRef<() => Promise<void>>(async () => undefined);
  const pickSubRef = useRef<(s: MediaStream | null, silent?: boolean) => Promise<void>>(async () => undefined);
  const onPropRef = useRef(onProp);
  onPropRef.current = onProp;

  // ───────── 起播 ─────────
  useEffect(() => {
    if (!item) return;
    const src = item.MediaSources?.find((m) => m.Id === wantSrc) || item.MediaSources?.[0];
    if (!src) {
      onFail('这个条目没有可播放的媒体源');
      return;
    }
    let dead = false;
    endedRef.current = false;
    openLeft.current = [];
    openLog.current = [];
    uaIdx.current = -1;
    uaSwitched.current = false;
    openWaited.current = false;
    window.clearTimeout(openTimer.current);
    setErr('');
    recRef.current = { n: 0, still: 0, last: -1, at: 0, sw: false, deny: 0 };
    transRef.current = false;
    startedRef.current = false;
    stoppedRef.current = false;
    posRef.current = 0;
    playRef.current = null;
    pausedRef.current = false;
    setPaused(false);
    setBusy(true);
    setCur(0);
    document.documentElement.classList.add('mpv-on'); // 页面背景透明，让底下的 mpv 画面透出来
    (async () => {
      try {
        const info = await emby.playbackInfo(id, { deviceProfile: DIRECT_ALL_PROFILE });
        if (dead) return;
        const psrc = info.MediaSources?.find((s) => s.Id === src.Id) || info.MediaSources?.[0] || src;
        playRef.current = { source: { ...psrc, MediaStreams: psrc.MediaStreams || src.MediaStreams }, playSessionId: info.PlaySessionId };
        const resume = ticksToSec(item.UserData?.PlaybackPositionTicks);
        const total = ticksToSec(item.RunTimeTicks);
        const hand = handoff && handoff.id === id ? handoff : null;
        handoff = null;
        const startSec = hand ? hand.sec : qs.get('from') === '0' ? 0 : total && resume > total * 0.95 ? 0 : resume;
        const sess = await openMpv({ hdr: loadPlayPrefs().hdr, onProp: (n, d) => onPropRef.current(n, d) });
        if (dead) {
          await sess.close();
          return;
        }
        sessRef.current = sess;
        syncPauseRef.current = async () => {
          try {
            const v = await sess.get('pause', 'flag');
            if (dead || sessRef.current !== sess || typeof v !== 'boolean') return;
            pausedRef.current = v;
            setPaused(v);
          } catch { /* ignore */ }
        };
        // 安卓：mpv 内部音量固定 100%，音量完全跟随手机的媒体音量（音量键 / 手势）
        await sess.set('volume', isMobileApp ? 100 : Math.round(loadPlayPrefs().volume * 100));
        if (isExo) await sess.set('exo-resize', ratio);
        await applySubStyle(sess, loadSubStyle());
        const mst = psrc.MediaStreams || src.MediaStreams || [];
        // 杜比视界 Profile 5（没有 HDR10 / SDR 兼容层）：硬解拿不到 RPU 元数据，画面会偏紫偏绿 → 改软解，交给 libplacebo 重塑
        const forceSw = loadHw() === 'sw';
        if (forceSw && !isMobileApp) await sess.set('hwdec', 'no');
        if (isMobileApp) {
          const v = mst.find((x) => x.Type === 'Video');
          const tag = `${v?.VideoRangeType ?? ''} ${v?.ExtendedVideoSubType ?? ''} ${v?.ExtendedVideoSubTypeDescription ?? ''} ${v?.DvProfile ?? ''}`.toLowerCase();
          const p5 = /profile\s*5|doviprofile50|dovi50/.test(tag) || String(v?.VideoRangeType ?? '').toLowerCase() === 'dovi' || Number(v?.DvProfile) === 5;
          // iOS 用 VideoToolbox（先零拷贝，不行退到拷贝模式）；mediacodec 是安卓专用，iOS 上写它会变成 CPU 软解。杜比 P5 两端都改软解（硬解丢 RPU，颜色会偏紫偏绿）
          await sess.set('hwdec', p5 || forceSw ? 'no' : isIOS ? 'videotoolbox,videotoolbox-copy' : 'mediacodec-copy');
        }
        const pick = pickInitialTracks(id, mst, loadPlayPrefs(), {
          audio: qs.get('aud') ? Number(qs.get('aud')) : undefined,
          sub: qs.get('sub') ? Number(qs.get('sub')) : undefined,
        });
        const opts: Record<string, string> = {};
        if (startSec > 1) opts.start = startSec.toFixed(1);
        const aList = mst.filter((x) => x.Type === 'Audio');
        const eList = mst.filter((x) => x.Type === 'Subtitle' && !x.IsExternal);
        if (pick.audio != null) {
          const ai = aList.findIndex((x) => x.Index === pick.audio);
          if (ai >= 0) opts.aid = String(ai + 1);
        }
        if (pick.sub === -1) opts.sid = 'no';
        else if (pick.sub != null) {
          const ei = eList.findIndex((x) => x.Index === pick.sub);
          if (ei >= 0) opts.sid = String(ei + 1);
          else pendingSub.current = mst.find((x) => x.Index === pick.sub) || null; // 外挂字幕：载入后再挂
        }
        const embyUrl = directStreamUrl(id, psrc, info.PlaySessionId);
        embyUrlRef.current = embyUrl;
        const playUrl = (loadViaEmby() ? '' : remoteUrl(psrc.Path ? psrc : src)) || embyUrl;
        curUrlRef.current = playUrl;
        const direct = playUrl !== embyUrl;
        const saved = direct ? loadUaMap()[hostOf(playUrl)] : undefined;
        if (saved != null && UA_LIST[saved]) { uaIdx.current = saved; await sess.set('user-agent', UA_LIST[saved]); }
        await sess.loadfile(playUrl, opts);
        openLeft.current = direct ? [...UA_LIST.map((_, i) => `ua:${i}`), 'emby', 'trans'] : ['trans'];
        armOpen(12000);
        if (loadPlayPrefs().autoSkipIntro) autoSkipArmed.current = true;
        void report('start');
        void syncPauseRef.current();
        poke();
      } catch (e) {
        if (!dead) onFail(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      dead = true;
      window.clearTimeout(openTimer.current);
      void report('stop');
      const s = sessRef.current;
      sessRef.current = null;
      void s?.close();
      document.documentElement.classList.remove('mpv-on');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.Id]);

  // 关窗口（✕ / Alt+F4 / 任务栏）前先把进度写回 Emby
  useEffect(() => {
    let un: (() => void) | null = null;
    let gone = false;
    void winOnClose(async () => {
      await Promise.race([report('stop'), new Promise((r) => setTimeout(r, 1500))]);
    }).then((f) => (gone ? f() : (un = f)));
    return () => {
      gone = true;
      un?.();
    };
  }, [report]);

  // 每 10 秒回报进度
  useEffect(() => {
    const t = setInterval(() => {
      if (!pausedRef.current) void report('progress');
    }, 10000);
    return () => clearInterval(t);
  }, [report]);

  const inIntro = !!intro && cur >= intro.st - 0.5 && cur < intro.en - 1;
  useEffect(() => {
    if (inIntro && intro && autoSkipArmed.current) {
      autoSkipArmed.current = false; // 每部片只自动跳一次，之后想回看不会被再次弹走
      partyRef.current.userSeek(intro.en);
      void sessRef.current?.cmd('seek', [String(intro.en), 'absolute']);
    }
  }, [inIntro, intro]);

  // ───────── 操作 ─────────
  const toggle = useCallback(() => {
    void sessRef.current?.cmd('cycle', ['pause']).then(() => syncPauseRef.current());
  }, []);
  const seekBy = useCallback((d: number) => {
    partyRef.current.userSeek(posRef.current + d);
    void sessRef.current?.cmd('seek', [String(d), 'relative']);
  }, []);
  const seekTo = (sec: number): void => {
    partyRef.current.userSeek(sec);
    void sessRef.current?.cmd('seek', [String(sec), 'absolute']);
    void report('progress');
  };
  const setVolume = useCallback((v: number) => {
    const c = Math.max(0, Math.min(100, v));
    void sessRef.current?.set('volume', Math.round(c));
    savePlayPrefs({ volume: c / 100 });
  }, []);
  const toggleFull = useCallback(async () => {
    const next = !(await winIsFullscreen());
    await winSetFullscreen(next);
    setFull(next);
  }, []);
  const exit = useCallback(async () => {
    await Promise.race([report('stop'), new Promise((r) => setTimeout(r, 1500))]); // 先把进度写回 Emby 再离开
    if (await winIsFullscreen()) {
      await winSetFullscreen(false);
      setFull(false);
    }
    if (window.history.length > 1) nav(-1);
    else nav('/', { replace: true });
  }, [nav, report]);
  exitRef.current = exit;
  useEffect(() => {
    if (!sleepAt) return;
    const t = window.setTimeout(() => { setSleepAt(0); void sessRef.current?.set('pause', 'yes'); void exitRef.current(); }, Math.max(0, sleepAt - Date.now()));
    // 原生兜底：息屏 / 切后台后网页计时器可能被系统挂起，原生层晚 10 秒再检查一次，
    // 网页正常退出时会取消它（见下面的清理），只有网页没动才由原生层暂停并关闭
    const nat = (v: number): void => {
      try { (androidBridge() as { setSleep?: (n: number) => void } | null)?.setSleep?.(v); } catch { /* ignore */ }
      try { (window as unknown as { AndroidExo?: { setSleep?: (n: number) => void } }).AndroidExo?.setSleep?.(v); } catch { /* ignore */ }
    };
    nat(sleepAt + 10000);
    return () => { window.clearTimeout(t); nat(0); };
  }, [sleepAt]);
  const setSleepMin = (m: number): void => { setSleepEnd(false); setSleepAt(m > 0 ? Date.now() + m * 60000 : 0); setMenu(''); };
  const setSleepClock = (hhmm: string): boolean => {
    const m = /^(\d{1,2})[:：](\d{2})$/.exec(hhmm.trim());
    if (!m) return false;
    const d = new Date(); d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    setSleepEnd(false); setSleepAt(d.getTime()); setMenu('');
    return true;
  };
  const goNext = useCallback(() => {
    const n = nextRef.current;
    if (n && partyRef.current.switchTo(n)) nav(`/player/${n.Id}`, { replace: true });
  }, [nav]);

  const pickAudio = (i: number): void => {
    setMenu('');
    void sessRef.current?.set('aid', i + 1);
    if (loadPlayPrefs().rememberTracks && audios[i]) setTrackMemory(id, { audio: audios[i].Index });
  };

  const pickSub = async (s: MediaStream | null, silent = false): Promise<void> => {
    setMenu('');
    const sess = sessRef.current;
    if (!sess) return;
    if (!silent && loadPlayPrefs().rememberTracks) setTrackMemory(id, { sub: s ? s.Index : -1 });
    if (!s) {
      await sess.set('sid', 'no');
      return;
    }
    const e = embSubs.indexOf(s);
    if (e >= 0) {
      await sess.set('sid', e + 1);
      return;
    }
    // 外挂字幕：第一次选择时从 Emby 取回并挂到 mpv
    const known = extSid.current.get(s.Index);
    if (known) {
      await sess.set('sid', known);
      return;
    }
    const p = playRef.current;
    if (!p) return;
    const ext = s.Codec === 'ass' || s.Codec === 'ssa' ? 'ass' : 'srt';
    await sess.cmd('sub-add', [subtitleUrl(id, p.source.Id, s.Index, ext), 'select', subLabel(s), s.Language || '']);
    const now = Number(await sess.get('sid', 'int64'));
    if (Number.isFinite(now)) extSid.current.set(s.Index, now);
  };

  pickSubRef.current = pickSub;

  const changeSubStyle = (patch: Partial<SubStyle>): void => {
    const next = { ...subStyle, ...patch };
    setSubStyleState(next);
    saveSubStyle(next);
    if (sessRef.current) void applySubStyle(sessRef.current, next);
  };

  const setSpeed = (r: number): void => {
    setMenu('');
    void sessRef.current?.set('speed', r);
  };

  // 当前选中的字幕（用来高亮菜单）
  const curSub: MediaStream | null = useMemo(() => {
    if (!sid) return null;
    const emb = embSubs[sid - 1];
    if (emb && sid <= embSubs.length) return emb;
    for (const [idx, v] of extSid.current) if (v === sid) return extSubs.find((x) => x.Index === idx) || null;
    return null;
  }, [sid, embSubs, extSubs]);

  // ───────── 控制条自动隐藏 + 快捷键 ─────────
  const poke = useCallback(() => {
    setUiShown(true);
    setPadHide(false);
    if (hideTimer.current) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      if (!pausedRef.current && !hoverUi.current) setUiShown(false);
    }, 3000);
  }, []);

  // 暂停 ↔ 播放切换时重新计时：恢复播放后，不动鼠标 3 秒也会渐隐
  useEffect(() => {
    if (!paused) poke();
  }, [paused, poke]);
  useEffect(() => () => {
    if (hideTimer.current) window.clearTimeout(hideTimer.current);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement | null;
      if (t && ['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName)) return;
      switch (e.key) {
        case ' ': e.preventDefault(); toggle(); break;
        case 'ArrowLeft': e.preventDefault(); seekBy(e.shiftKey ? -30 : -10); break;
        case 'ArrowRight': e.preventDefault(); seekBy(e.shiftKey ? 30 : 10); break;
        case 'ArrowUp': e.preventDefault(); setVolume(vol + 5); break;
        case 'ArrowDown': e.preventDefault(); setVolume(vol - 5); break;
        case 'f': case 'F': void toggleFull(); break;
        case 'm': case 'M': void sessRef.current?.cmd('cycle', ['mute']); break;
        case 'n': case 'N': goNext(); break;
        case 'i': case 'I': setDrawer((v) => !v); break;
        case 'Escape': if (drawer) setDrawer(false); else void exit(); break;
        default: return;
      }
      poke();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggle, seekBy, setVolume, vol, toggleFull, goNext, exit, poke, drawer]);
  useWheelVolume(() => vol, setVolume, () => { void sessRef.current?.set('mute', 'no'); poke(); });

  // ───────── 触屏手势（安卓）：单击显隐控制条 / 双击左右快进快退、中间暂停 / 横滑进度 / 右侧竖滑音量 / 左侧竖滑亮度 ─────────
  const [hud, setHud] = useState('');
  const hudTimer = useRef<number | null>(null);
  const showHud = (t: string): void => {
    setHud(t);
    if (hudTimer.current) window.clearTimeout(hudTimer.current);
    hudTimer.current = window.setTimeout(() => setHud(''), 900);
  };
  const tg = useRef<{ x: number; y: number; w: number; h: number; mode: '' | 'seek' | 'vol' | 'bri'; base: number; val: number } | null>(null);
  const lastTap = useRef(0);
  const tapTimer = useRef<number | null>(null);
  const tapAct = useRef<(x: number, w: number, dbl: boolean) => void>(() => undefined);
  tapAct.current = (x, w, dbl) => {
    if (menu) { setMenu(''); return; }
    if (dbl) {
      if (x < w / 3) { seekBy(-10); showHud('« 10 秒'); }
      else if (x > (w * 2) / 3) { seekBy(10); showHud('10 秒 »'); }
      else toggle();   // 中间区域双击：播放 / 暂停
      poke();
      return;
    }
    if (uiShown || (paused && !padHide)) {
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
      setUiShown(false);
      setPadHide(true);
    } else poke();
  };
  const onTouchStart = (e: React.TouchEvent): void => {
    const t = e.touches[0];
    const r = e.currentTarget.getBoundingClientRect();
    tg.current = { x: t.clientX, y: t.clientY, w: r.width, h: r.height, mode: '', base: 0, val: 0 };
  };
  const onTouchMove = (e: React.TouchEvent): void => {
    const g = tg.current;
    if (!g) return;
    const t = e.touches[0];
    const dx = t.clientX - g.x, dy = t.clientY - g.y;
    if (!g.mode) {
      if (Math.abs(dx) > 22 && Math.abs(dx) > Math.abs(dy) * 1.2) { g.mode = 'seek'; g.base = cur; }
      else if (Math.abs(dy) > 22) {
        if (g.x < g.w / 2) { g.mode = 'bri'; g.base = androidBridge()?.getBrightness() ?? 0.5; }
        else { g.mode = 'vol'; g.base = (androidBridge()?.getSysVolume() ?? 0.5) * 100; }
      } else return;
    }
    if (g.mode === 'seek') {
      g.val = Math.max(0, g.base + (dx / g.w) * 150);
      if (total > 0) g.val = Math.min(total, g.val);   // 时长未知时不设上限，免得松手跳回 0
      showHud(`${fmtDuration(g.val)} / ${fmtDuration(total)}`);
    } else if (g.mode === 'vol') {
      g.val = Math.max(0, Math.min(100, g.base - (dy / g.h) * 130));
      androidBridge()?.setSysVolume(g.val / 100); // 直接调系统媒体音量
      showHud(`音量 ${Math.round(g.val)}%`);
    } else {
      g.val = Math.max(0.02, Math.min(1, g.base - (dy / g.h) * 1.3));
      androidBridge()?.setBrightness(g.val);
      showHud(`亮度 ${Math.round(g.val * 100)}%`);
    }
  };
  const onTouchEnd = (e: React.TouchEvent): void => {
    e.preventDefault(); // 不要再触发合成的鼠标点击
    const g = tg.current;
    tg.current = null;
    if (!g) return;
    if (g.mode === 'seek') { seekTo(g.val); holdScrub(g.val); return; }
    if (g.mode) return;
    const now = Date.now();
    if (now - lastTap.current < 260) {
      // 左右两侧连续点：第三下起每下继续 ±10 秒；中间区域双击后重新计时
      lastTap.current = g.x < g.w / 3 || g.x > (g.w * 2) / 3 ? now : 0;
      if (tapTimer.current) window.clearTimeout(tapTimer.current);
      tapAct.current(g.x, g.w, true);
    } else {
      lastTap.current = now;
      if (tapTimer.current) window.clearTimeout(tapTimer.current);
      if (!menu && !(uiShown || (paused && !padHide))) { poke(); return; }   // 控制栏隐藏时：第一下立刻显示，不等双击判定
      tapTimer.current = window.setTimeout(() => tapAct.current(g.x, g.w, false), 220);
    }
  };

  // 手机竖屏：状态栏高度写成 --sat，顶栏标题按它下移，不再被状态栏盖住；横屏沉浸全屏时为 0
  useEffect(() => {
    if (!isMobileApp) return;
    const set = (): void => {
      let v = 0;
      if (!full) { try { v = androidBridge()?.getInsetTop?.() || 0; } catch { /* ignore */ } }
      document.documentElement.style.setProperty('--sat', `${v}px`);
    };
    set();
    const ts = [150, 500, 1200].map((ms) => window.setTimeout(set, ms));
    window.addEventListener('resize', set);
    return () => { ts.forEach((t) => window.clearTimeout(t)); window.removeEventListener('resize', set); };
  }, [full]);
  // 播放页底下是黑色画面：状态栏图标固定浅色；离开后再按主题还原
  useEffect(() => {
    if (!isAndroid) return;
    syncStatusBar(false);
    return () => syncStatusBar();
  }, []);
  /** 手动切内核（MPV ⇄ ExoPlayer）：先把进度写回，再带着当前位置重新起播 */
  const switchEngine = async (): Promise<void> => {
    const next = loadPlayPrefs().engine === 'exo' ? 'mpv' : 'exo';
    handoff = { id, sec: posRef.current };
    savePlayPrefs({ engine: next });
    await Promise.race([report('stop'), new Promise((r) => setTimeout(r, 1500))]);
    window.dispatchEvent(new Event('wemby:engine-changed'));
  };
  // 安卓：进入播放页即横屏沉浸全屏，离开时恢复
  useEffect(() => {
    if (!isMobileApp) return;
    void winSetFullscreen(true);
    setFull(true);
    return () => {
      void winSetFullscreen(false);
    };
  }, []);

  // ───────── 渲染 ─────────
  const title = item
    ? item.Type === 'Episode'
      ? `${item.SeriesName || ''}  S${item.ParentIndexNumber ?? 1}E${item.IndexNumber ?? 1} · ${item.Name}`
      : item.Name
    : '';
  const total = dur || ticksToSec(item?.RunTimeTicks);
  // 片尾：Emby 的「片尾」章节标记优先，没有再用 TheIntroDB
  const creditsAt = useMemo(() => {
    const mm = getManual(item?.SeriesId);
    if (mm?.tail != null && total > mm.tail) return total - mm.tail;
    const c = item?.Chapters?.find((x) => x.MarkerType === 'CreditsStart');
    if (c) return ticksToSec(c.StartPositionTicks);
    if (idb?.credits) return idb.credits.st;
    // 没有任何片尾标记：按整片比例（和 Emby 一样）
    return total > 0 && nextRef.current ? total * (loadPlayPrefs().creditsPct / 100) : null;
  }, [item, idb, total, manual]);
  const inCredits = creditsAt != null && total > 0 && cur >= creditsAt && cur < total - 1;
  const skipCredits = (): void => {
    if (nextRef.current) goNext();
    else void sessRef.current?.cmd('seek', [String(Math.max(0, total - 0.5)), 'absolute']);
  };

  useEffect(() => {
    if (scrub !== null && !scrubDrag.current && Math.abs(cur - scrub) < 1.2) setScrub(null);
  }, [cur, scrub]);
  const shownCur = scrub ?? cur;
  const pct = total > 0 ? Math.max(0, Math.min(100, (shownCur / total) * 100)) : 0;
  const scrubAt = (clientX: number): number => {
    const r = seekRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0 || total <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * total;
  };
  const bufPct = total > 0 ? (buffered / total) * 100 : 0;
  const showUi = uiShown || (paused && !padHide) || drawer || !!menu || scrub !== null;

  const sleepNode = isMobileApp ? (
            <div className="we-menu-wrap">
              <button className="we-btn we-lbl" onClick={() => setMenu(menu === 'sleep' ? '' : 'sleep')}><Ico {...IC.sleep} /><span>{sleepEnd ? (item?.Type === 'Episode' ? '播完本集' : '播完退出') : sleepAt ? '定时中' : '定时'}</span></button>
              {menu === 'sleep' && (
                <div className="we-menu" style={{ maxHeight: '70vh', overflowY: 'auto' }}>
                  <div className={`we-menu-item${!sleepAt && !sleepEnd ? ' active' : ''}`} onClick={() => { setSleepEnd(false); setSleepAt(0); setMenu(''); }}>不开启</div>
                  <div className={`we-menu-item${sleepEnd ? ' active' : ''}`} onClick={() => { setSleepAt(0); setSleepEnd(true); setMenu(''); }}>{item?.Type === 'Episode' ? '播完本集' : '播完本部电影'}</div>
                  {[15, 30, 45, 60, 90].map((m) => <div key={m} className="we-menu-item" onClick={() => setSleepMin(m)}>{m} 分钟后</div>)}
                  <div className="we-menu-item" style={{ display: 'flex', gap: 6, alignItems: 'center' }} onClick={(e) => e.stopPropagation()}>
                    <input value={sleepCustom} onChange={(e) => setSleepCustom(e.target.value)} placeholder="分钟 或 23:30" inputMode="text" style={{ width: 104, height: 30, fontSize: 13 }} />
                    <button type="button" className="we-btn" style={{ fontSize: 13 }} onClick={() => { const v = sleepCustom.trim(); if (/^\d+$/.test(v) && Number(v) > 0) setSleepMin(Number(v)); else setSleepClock(v); }}>确定</button>
                  </div>
                  {sleepAt > 0 && <div className="we-menu-item" style={{ opacity: .7 }}>将于 {new Date(sleepAt).toTimeString().slice(0, 5)} 关闭</div>}
                </div>
              )}
            </div>
  ) : null;
  const nextNode = nextEp ? (
            <button className="we-btn we-lbl" title="下一集（N）" onClick={goNext}>
              <Ico {...IC.next} /><span>下一集</span>
            </button>
  ) : null;
  const introNode = item?.Type === 'Episode' ? (
            <div className="we-menu-wrap">
              <button className="we-btn we-lbl" onClick={() => setMenu(menu === 'intro' ? '' : 'intro')}><Ico {...IC.intro} /><span>片头</span></button>
              {menu === 'intro' && (
                <div className="we-menu" onClick={(e) => e.stopPropagation()}>
                  <div className="we-menu-head">片头 / 片尾（整部剧通用，自动同步到 Emby）</div>
                  <div className="we-menu-item" style={{ opacity: .75 }}>{intro ? `片头：${fmtDuration(intro.st)} – ${fmtDuration(intro.en)}` : '片头：没有数据'}{creditsAt != null ? `　片尾：${fmtDuration(creditsAt)}` : ''}</div>
                  {introTip && <div className="we-menu-item" style={{ opacity: .85 }}>{introTip}</div>}
                  <div className="we-menu-item" onClick={() => setManualS((m) => ({ ...m, st: posRef.current }))}>此刻 {fmtDuration(cur)} = 片头开始{manual?.st != null ? `（已选 ${fmtDuration(manual.st)}）` : ''}</div>
                  <div className="we-menu-item" onClick={() => setManualS((m) => ({ ...m, en: posRef.current }))}>此刻 {fmtDuration(cur)} = 片头结束{manual?.en != null ? `（已选 ${fmtDuration(manual.en)}）` : ''}</div>
                  <div className="we-menu-item" onClick={() => setManualS((m) => ({ ...m, tail: Math.max(0, Math.round(total - posRef.current)) }))}>此刻 {fmtDuration(cur)} = 片尾开始{manual?.tail != null ? `（距结尾 ${fmtDuration(manual.tail)}）` : ''}</div>
                  <div className="we-menu-item" onClick={() => {
                    const hasIntro = manual?.st != null || manual?.en != null;
                    const st = manual?.st ?? intro?.st ?? 0, en = manual?.en ?? intro?.en;
                    const tail = manual?.tail;
                    if (!item?.SeriesId) return;
                    if (hasIntro && (en == null || en <= st)) { setIntroTip('片头：请先选好开始和结束'); return; }
                    if (!hasIntro && tail == null) { setIntroTip('请先选好片头或片尾'); return; }
                    const old = getManual(item.SeriesId);
                    const next = { st: hasIntro ? st : old?.st ?? 0, en: hasIntro ? (en as number) : old?.en ?? 0, tail: tail ?? old?.tail };
                    setManual(item.SeriesId, next); setManualS(next);
                    setIntroTip('已保存，正在同步到 Emby…');
                    syncSeriesMarkers(item.SeriesId, { st: hasIntro ? st : undefined, en: hasIntro ? en : undefined, tail: tail ?? undefined })
                      .then((n) => setIntroTip(`已同步到 Emby：${n} 集`))
                      .catch((e: unknown) => setIntroTip(`已保存在本机；同步 Emby 失败：${e instanceof Error ? e.message : '未知错误'}`));
                  }}>保存并同步到本剧所有集</div>
                  <div className="we-menu-item" onClick={() => {
                    if (!item?.SeriesId) return;
                    setManual(item.SeriesId, null); setManualS(null); setIntroTip('已清除本机设置，正在清除 Emby 标记…');
                    syncSeriesMarkers(item.SeriesId, { st: null, en: null, tail: null })
                      .then(() => setIntroTip('已清除（本机 + Emby）'))
                      .catch(() => setIntroTip('已清除本机设置（Emby 未同步）'));
                  }}>清除本剧标记（含 Emby）</div>
                </div>
              )}
            </div>
  ) : null;
  const partyNode = partyUrl() ? (
            <div className="we-menu-wrap">
              <button className="we-btn we-lbl" onClick={() => setMenu(menu === 'party' ? '' : 'party')}><Ico {...IC.party} /><span>{party.inRoom ? '一起看 ●' : '一起看'}</span></button>
              {menu === 'party' && (
                <div className="we-menu we-menu-party" onClick={(e) => e.stopPropagation()}>
                  <PartyPanel item={item} getPos={() => partyAd.current.pos()} started={startedRef.current} onClose={() => setMenu('')} onCreated={() => setMenu('')} />
                </div>
              )}
            </div>
  ) : null;
  const rotateNode = (
            <button className="we-btn we-lbl" title="旋转屏幕（横屏 / 竖屏）" onClick={() => void toggleFull()}>
              <Ico {...IC.rotate} />
              <span>{full ? '竖屏' : '横屏'}</span>
            </button>
  );


  // 手机：弹窗打开后量一下位置，必要时平移，保证完整落在屏幕内（左右各留 12px）
  useLayoutEffect(() => {
    if (!isMobileApp) return;
    const fit = () => {
      document.querySelectorAll<HTMLElement>('.we-player .we-menu').forEach((el) => {
        if (getComputedStyle(el).position === 'fixed') return;
        el.style.translate = '0 0';
        const r = el.getBoundingClientRect();
        const vw = window.innerWidth;
        let dx = 0;
        if (r.left < 12) dx = 12 - r.left;
        else if (r.right > vw - 12) dx = vw - 12 - r.right;
        if (r.width > vw - 24) dx = 12 - r.left;
        el.style.translate = dx ? `${Math.round(dx)}px 0` : '';
      });
    };
    fit();
    const t = window.setTimeout(fit, 60);
    window.addEventListener('resize', fit);
    return () => { window.clearTimeout(t); window.removeEventListener('resize', fit); };
  }, [menu, dmSel, isMobileApp]);

  return (
    <div className={`we-player mpv${waitCls}${isMobileApp ? ' we-phone' : ''}${showUi ? '' : ' hide-ui'}`} onMouseMove={poke} onClick={() => menu && setMenu('')}>
      {/* 透明点击层：mpv 画面在它下面的原生窗口里 */}
      {isMobileApp ? (
        <div className="we-surface" onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} />
      ) : (
        <div className="we-surface" onClick={(e) => { e.stopPropagation(); if (menu) setMenu(''); else toggle(); }} onDoubleClick={() => void toggleFull()} />
      )}
      {hud && <div className="we-hud">{hud}</div>}

      {sleepWarn && (
        <div className="we-sleepwarn" onClick={(e) => e.stopPropagation()}>
          <span>1 分钟后将关闭播放</span>
          <button onClick={() => { setSleepAt(0); setSleepWarn(false); }}>取消定时，继续播放</button>
        </div>
      )}
      {recTip && <div className="we-rectip">{recTip}</div>}
      <DanmakuLayer list={dmList} getTime={() => (pausedRef.current ? posRef.current : posRef.current + ((performance.now() - posAt.current) / 1000) * rateRef.current)} size={dmCfg.size} speed={dmCfg.speed} opacity={dmCfg.opacity} area={dmCfg.area} offset={dmCfg.offset} visible={dmCfg.on && scrub === null} />
      {(busy || caching) && !err && <div className="we-loading"><span className="spinner" aria-hidden="true" />{busy ? '正在加载…' : '缓冲中…'}</div>}
      {err && <div className="we-error">{err}{!isMobileApp && <div><button className="we-btn we-txt" onClick={() => void toVlc()}>用 VLC 打开</button></div>}</div>}

      <div className="we-top" onPointerEnter={(e) => { if (e.pointerType === 'mouse') hoverUi.current = true; }} onPointerLeave={(e) => { if (e.pointerType === 'mouse') { hoverUi.current = false; poke(); } }}>
        <button className="we-btn we-back" title="返回（Esc）" aria-label="返回" onClick={(e) => { e.stopPropagation(); void exit(); }}>
          <svg width="26" height="26" viewBox="0 0 24 24"><path d="M15.5 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
        <div className="we-titlebox">
          <div className="we-title" title={title}>{title}</div>
          <div className="we-chips">{chipList.map((c, n) => <span key={n} className={`we-chip${c.hi ? ' hi' : ''}`}>{c.t}</span>)}</div>
        </div>
        {party.inRoom && (
          <button className="we-btn we-txt we-syncbtn" title="同步到房间现在的进度" onClick={(e) => { e.stopPropagation(); party.resync(); poke(); }}>
            同步播放
          </button>
        )}
        {isExo && (
          <button className="we-btn we-txt" title="画面比例：适应 / 铺满裁切 / 拉伸" onClick={(e) => { e.stopPropagation(); cycleRatio(); poke(); }}>
            {RATIOS.find((r) => r[0] === ratio)?.[1]}
          </button>
        )}
        {isAndroid && !!(window as unknown as { AndroidExo?: unknown }).AndroidExo && (
          <button className="we-btn we-txt" title="播放内核：点一下在 MPV 和 ExoPlayer 之间切换，从当前位置继续" onClick={(e) => { e.stopPropagation(); void switchEngine(); }}>
            {loadPlayPrefs().engine === 'exo' ? 'ExoPlayer' : 'MPV'}
          </button>
        )}
        {!isMobileApp && (
          <button className="we-btn we-txt we-vlc" title="用本机 VLC 播放当前片源" onClick={(e) => { e.stopPropagation(); void toVlc(); poke(); }}>
            VLC
          </button>
        )}
        <button className={`we-btn we-txt we-ibtn${drawer ? ' on' : ''}`} title="简介 / 演职员 / 选集（I）" aria-label="信息" onClick={(e) => { e.stopPropagation(); setDrawer((v) => !v); }}>
          <svg className="we-ico" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v6" /><circle cx="12" cy="7.6" r=".6" fill="currentColor" /></svg>
          <span className="we-lbl">{drawer ? '收起' : '信息'}</span>
        </button>
        {!full && !isMobileApp && (
          <div className="we-winbtns">
            <button className="we-btn" title="最小化" onClick={(e) => { e.stopPropagation(); void winMinimize(); }}>
              <svg width="12" height="12" viewBox="0 0 16 16"><line x1="3.5" y1="8" x2="12.5" y2="8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
            </button>
            <button className="we-btn" title="最大化" onClick={(e) => { e.stopPropagation(); void winToggleMax(); }}>
              <svg width="12" height="12" viewBox="0 0 16 16"><rect x="3.5" y="3.5" width="9" height="9" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
            </button>
            <button className="we-btn" title="关闭" onClick={(e) => { e.stopPropagation(); void winClose(); }}>
              <svg width="12" height="12" viewBox="0 0 16 16"><line x1="4" y1="4" x2="12" y2="12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /><line x1="12" y1="4" x2="4" y2="12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
            </button>
          </div>
        )}
      </div>

      {/* 中间大按钮：后退 10 秒 / 播放暂停 / 快进 10 秒 */}
      {isMobileApp && (<div className="we-center" onClick={(e) => e.stopPropagation()}>
        {isMobileApp && (<button className="we-cbtn" title="后退 10 秒（←）" aria-label="后退 10 秒" onClick={() => { seekBy(-10); poke(); setSpin((v) => ({ d: 'l', n: v.n + 1 })); showHud('« 10 秒'); }}>
          <svg key={spin.d === 'l' ? spin.n : 0} className={spin.d === 'l' ? 'we-spin-l' : ''} width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12a8 8 0 1 0 2.6-5.9M4 4.5v4.5h4.5" /><text x="12" y="15.4" textAnchor="middle" fontSize="7.4" fontWeight="800" fill="currentColor" stroke="none">10</text></svg>
        </button>)}
        <button className="we-cbtn we-cplay" title="播放/暂停（空格）" aria-label={paused ? '播放' : '暂停'} onClick={toggle}>
          {paused ? (
            <svg width="64" height="64" viewBox="0 0 24 24"><path d="M8 4.8v14.4a1 1 0 0 0 1.5.86l11.2-7.2a1 1 0 0 0 0-1.72L9.5 3.94A1 1 0 0 0 8 4.8Z" fill="currentColor" /></svg>
          ) : (
            <svg width="64" height="64" viewBox="0 0 24 24"><rect x="5.5" y="4" width="4.6" height="16" rx="1.6" fill="currentColor" /><rect x="13.9" y="4" width="4.6" height="16" rx="1.6" fill="currentColor" /></svg>
          )}
        </button>
        {isMobileApp && (<button className="we-cbtn" title="快进 10 秒（→）" aria-label="快进 10 秒" onClick={() => { seekBy(10); poke(); setSpin((v) => ({ d: 'r', n: v.n + 1 })); showHud('10 秒 »'); }}>
          <svg key={spin.d === 'r' ? spin.n : 0} className={spin.d === 'r' ? 'we-spin-r' : ''} width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4.5v4.5h-4.5" /><text x="12" y="15.4" textAnchor="middle" fontSize="7.4" fontWeight="800" fill="currentColor" stroke="none">10</text></svg>
        </button>)}
      </div>)}

      {drawer && (
        <PlayerDrawer
          item={item}
          episodes={episodes}
          tech={techList}
          currentId={id}
          onClose={() => setDrawer(false)}
          onPickEpisode={(e) => { if (party.switchTo(e)) nav(`/player/${e.Id}`, { replace: true }); }}
        />
      )}

      {inCredits && !inIntro && !upOff && (nextEp || item?.Type !== 'Episode') && (
        <div className={`we-upnext${showUi ? ' up' : ''}${nextEp ? '' : ' solo'}`} onClick={(e) => e.stopPropagation()}>
          <button className="we-upnext-x" title="关闭提示" aria-label="关闭提示" onClick={() => setUpOff(true)}><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M2 2l8 8M10 2l-8 8" /></svg></button>
          {nextEp ? (
            <>
              <div className="we-upnext-h">接下来播放</div>
              <div className="we-upnext-body">
                <img src={thumbUrl(nextEp, 360) || posterUrl(nextEp, 200)} alt="" draggable={false} />
                <div>
                  <div className="we-upnext-t">{nextEp.ParentIndexNumber != null && nextEp.IndexNumber != null ? `S${nextEp.ParentIndexNumber}:E${nextEp.IndexNumber}　` : ''}{nextEp.Name}</div>
                  {nextEp.Overview && <div className="we-upnext-o">{nextEp.Overview}</div>}
                </div>
              </div>
              <div className="we-upnext-b"><button onClick={skipCredits}>播放下一集 ›</button></div>
            </>
          ) : (
            <button className="we-skip" style={{ position: 'static' }} onClick={skipCredits}>跳过片尾 ›</button>
          )}
        </div>
      )}
      {inIntro && intro && (
        <button className={`we-skip${showUi ? ' up' : ''}`} onClick={(e) => { e.stopPropagation(); partyRef.current.userSeek(intro.en); void sessRef.current?.cmd('seek', [String(intro.en), 'absolute']); }}>
          跳过片头 ›
        </button>
      )}

      <div className="we-bottom" onClick={(e) => e.stopPropagation()} onPointerEnter={(e) => { if (e.pointerType === 'mouse') hoverUi.current = true; }} onPointerLeave={(e) => { if (e.pointerType === 'mouse') { hoverUi.current = false; poke(); } }}>
        {isMobileApp && <div className="we-mini">{nextNode}{introNode}{sleepNode}{partyNode}{rotateNode}</div>}
        <div className="we-seekrow">
          <span className="we-time we-time-l">{fmtDuration(shownCur)}</span>
          <div
            ref={seekRef}
            className="we-seek"
            onPointerDown={(e) => {
              if (total <= 0) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              hoverUi.current = true;
              scrubDrag.current = true;
              window.clearTimeout(scrubHold.current);
              setScrub(scrubAt(e.clientX));
            }}
            onPointerMove={(e) => { if (scrubDrag.current) setScrub(scrubAt(e.clientX)); }}
            onPointerUp={(e) => {
              if (scrub === null) return;
              scrubDrag.current = false;
              const tt = scrubAt(e.clientX);
              seekTo(tt);
              holdScrub(tt);
              hoverUi.current = false;
              poke();
            }}
            onPointerCancel={() => { scrubDrag.current = false; setScrub(null); hoverUi.current = false; }}
          >
            {scrub !== null && <div className="we-scrubtip" style={{ left: `${pct}%` }}>{fmtDuration(scrub)}</div>}
            <div className="we-seek-buf" style={{ width: `${bufPct}%` }} />
            <div className="we-seek-cur" style={{ width: `${pct}%` }} />
            <div className="we-seek-dot" style={{ left: `${pct}%` }} />
          </div>
          <span className="we-time we-time-r" title={`${fmtDuration(shownCur)} / ${fmtDuration(total)}`}>{total > 0 ? `-${fmtDuration(Math.max(0, total - shownCur))}` : ''}<i className="we-clock">{clock.toTimeString().slice(0, 5)}</i></span>
        </div>
        <div className="we-ctrls">
          <div className="we-grp we-grp-l">
          {!isMobileApp && (
            <button className="we-btn" title="播放/暂停（空格）" aria-label={paused ? '播放' : '暂停'} onClick={() => { toggle(); poke(); }}>
              {paused ? <svg width="26" height="26" viewBox="0 0 24 24"><path d="M8 4.8v14.4a1 1 0 0 0 1.5.86l11.2-7.2a1 1 0 0 0 0-1.72L9.5 3.94A1 1 0 0 0 8 4.8Z" fill="currentColor" /></svg> : <svg width="26" height="26" viewBox="0 0 24 24"><rect x="5.5" y="4" width="4.6" height="16" rx="1.6" fill="currentColor" /><rect x="13.9" y="4" width="4.6" height="16" rx="1.6" fill="currentColor" /></svg>}
            </button>
          )}
          <div className="we-volgrp" title="鼠标滚轮调节音量">
          <button className="we-btn" title="静音（M）" onClick={() => void sessRef.current?.cmd('cycle', ['mute'])}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 10v4h4l5 4V6l-5 4Z" />
              {muted || vol === 0 ? <path d="M17 9l5 6M22 9l-5 6" /> : <path d="M16.5 9a4 4 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11" />}
            </svg>
          </button>
          <input className="we-vol" type="range" min={0} max={100} step={1} value={muted ? 0 : vol} aria-label="音量" onChange={(e) => { void sessRef.current?.set('mute', 'no'); setVolume(Number(e.target.value)); }} />
          <span className="we-volnum">{muted ? '静音' : Math.round(vol)}</span>
          </div>

          {!isMobileApp && (<>
        <button className="we-btn" title="后退 10 秒（←）" aria-label="后退 10 秒" onClick={() => { seekBy(-10); poke(); }}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12a8 8 0 1 0 2.6-5.9M4 4.5v4.5h4.5" /><text x="12" y="15.4" textAnchor="middle" fontSize="7.4" fontWeight="800" fill="currentColor" stroke="none">10</text></svg>
        </button>
        <button className="we-btn" title="快进 10 秒（→）" aria-label="快进 10 秒" onClick={() => { seekBy(10); poke(); }}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4.5v4.5h-4.5" /><text x="12" y="15.4" textAnchor="middle" fontSize="7.4" fontWeight="800" fill="currentColor" stroke="none">10</text></svg>
        </button>
          </>)}
          </div>
          <span style={{ flex: 1 }} />
          <div className="we-grp">
          {!isMobileApp && nextNode}
          {episodes.length > 1 && (
            <div className="we-menu-wrap we-a-l">
              <button className="we-btn we-lbl" title="选集" onClick={() => setMenu(menu === 'eps' ? '' : 'eps')}><Ico {...IC.eps} /><span>选集</span></button>
              {menu === 'eps' && (
                <div className="we-menu we-menu-eps">
                  <div className="we-menu-head">{item?.SeasonName || item?.SeriesName || '选集'}</div>
                  {episodes.map((e) => (
                    <div
                      key={e.Id}
                      ref={e.Id === id ? scrollToActive : undefined}
                      className={`we-menu-item${e.Id === id ? ' active' : ''}`}
                      onClick={() => { setMenu(''); if (e.Id !== id && party.switchTo(e)) nav(`/player/${e.Id}`, { replace: true }); }}
                    >
                      {`S${e.ParentIndexNumber ?? 1}E${e.IndexNumber ?? 0} · ${e.Name}`}{e.Id === id ? '（正在播放）' : ''}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {!isMobileApp && introNode}
          </div>
          <div className="we-grp">
          {!isMobileApp && partyNode}
          <div className="we-menu-wrap">
            <button className="we-btn we-lbl" onClick={() => setMenu(menu === 'speed' ? '' : 'speed')}><Ico {...IC.speed} /><span>{shownRate === 1 ? '倍速' : `${shownRate}x`}</span></button>
            {menu === 'speed' && (
              <div className="we-menu">
                {[0.5, 0.75, 1, 1.25, 1.5, 2, 3].map((r) => (
                  <div key={r} className={`we-menu-item${r === shownRate ? ' active' : ''}`} onClick={() => setSpeed(r)}>{r}x</div>
                ))}
                <div className="we-menu-item" style={{ borderTop: '1px solid rgba(255,255,255,.15)', marginTop: 4, paddingTop: 10 }} onClick={() => {
                  const next: HwPref = loadHw() === 'sw' ? 'auto' : 'sw';
                  saveHw(next);
                  const sess = sessRef.current;
                  if (sess) {
                    const def = isIOS ? 'videotoolbox,videotoolbox-copy' : isMobileApp ? 'mediacodec-copy' : 'auto-safe';
                    void sess.set('hwdec', next === 'sw' ? 'no' : def).then(() => sess.cmd('seek', [String(Math.max(0, posRef.current - 1)), 'absolute'])).catch(() => undefined);
                  }
                  setMenu('');
                  setRecTip(next === 'sw' ? '已切换为软件解码（以后都用软解，可再点一次换回）' : '已切换回硬件解码');
                  window.setTimeout(() => setRecTip(''), 5000);
                }}>解码方式：{loadHw() === 'sw' ? '软件解码（点此换回硬解）' : '硬件解码（卡死时点此换软解）'}</div>
                <div className="we-menu-item" onClick={() => { setMenu(''); toTranscodeRef.current('手动切换'); }}>卡住 / 花屏？改用服务器转码</div>
                {embyUrlRef.current && <div className="we-menu-item" onClick={() => {
                  setMenu('');
                  if (loadViaEmby() && curUrlRef.current === embyUrlRef.current) { saveViaEmby(false); setRecTip('已恢复为直链取流（下次播放生效）'); window.setTimeout(() => setRecTip(''), 4000); }
                  else toEmbyRef.current('手动切换', true);
                }}>{loadViaEmby() ? '取流方式：经 Emby 服务器中转（点此换回直链）' : '直链 403 / 卡住？改经 Emby 服务器中转'}</div>}
              </div>
            )}
          </div>

          {audios.length > 0 && (
            <div className="we-menu-wrap">
              <button className="we-btn we-lbl" onClick={() => setMenu(menu === 'audio' ? '' : 'audio')}><Ico {...IC.audio} /><span>音轨</span></button>
              {menu === 'audio' && (
                <div className="we-menu">
                  {audios.map((a, i) => (
                    <div key={a.Index} className={`we-menu-item${aid === i + 1 ? ' active' : ''}`} onClick={() => pickAudio(i)}>{audioLabel(a)}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="we-menu-wrap we-a-r">
            <button className="we-btn we-lbl" onClick={() => setMenu(menu === 'sub' || menu === 'substyle' ? '' : 'sub')}><Ico {...IC.sub} /><span>字幕{sid ? ' ●' : ''}</span></button>
            {menu === 'sub' && (
              <div className="we-menu">
                <div className="we-menu-item" onClick={() => setMenu('substyle')}>字幕大小 / 位置 / 延迟 ›</div>
                <div className="we-menu-sep" />
                <div className={`we-menu-item${!sid ? ' active' : ''}`} onClick={() => void pickSub(null)}>关闭</div>
                {embSubs.map((s) => (
                  <div key={s.Index} className={`we-menu-item${curSub === s ? ' active' : ''}`} onClick={() => void pickSub(s)}>{subLabel(s)}</div>
                ))}
                {extSubs.map((s) => (
                  <div key={s.Index} className={`we-menu-item${curSub === s ? ' active' : ''}`} onClick={() => void pickSub(s)}>{subLabel(s)}（外挂）</div>
                ))}
                {embSubs.length + extSubs.length === 0 && <div className="we-menu-item" style={{ opacity: 0.6 }}>没有字幕轨</div>}
              </div>
            )}
            {menu === 'substyle' && (
              <div className="we-menu we-substyle" onClick={(e) => e.stopPropagation()}>
                <div className="we-menu-head">字幕样式</div>
                <label className="we-ss"><span>大小 {Math.round(subStyle.scale * 100)}%</span>
                  <input type="range" min={50} max={250} step={5} value={Math.round(subStyle.scale * 100)} onChange={(e) => changeSubStyle({ scale: Number(e.target.value) / 100 })} /></label>
                <label className="we-ss"><span>位置（抬高 {Math.round(subStyle.lift)}%）</span>
                  <input type="range" min={0} max={45} step={1} value={Math.round(subStyle.lift)} onChange={(e) => changeSubStyle({ lift: Number(e.target.value) })} /></label>
                <label className="we-ss"><span>延迟 {subStyle.delay > 0 ? '+' : ''}{subStyle.delay.toFixed(1)} 秒</span>
                  <input type="range" min={-10} max={10} step={0.5} value={subStyle.delay} onChange={(e) => changeSubStyle({ delay: Number(e.target.value) })} /></label>
                <div className="we-ss-btns"><button className="we-btn we-txt" onClick={() => changeSubStyle({ ...SUB_DEFAULT })}>恢复默认</button><button className="we-btn we-txt" onClick={() => setMenu('sub')}>返回</button></div>
              </div>
            )}
          </div>

          <div className="we-menu-wrap we-a-r we-dmwrap">
            <button className="we-btn we-lbl" onClick={() => setMenu(menu === 'danmu' ? '' : 'danmu')}><Ico {...IC.danmu} /><span>弹幕{dmCfg.on && dmList.length ? '' : dmCfg.on ? '' : '·关'}</span></button>
            {menu === 'danmu' && (
              <div className="we-menu we-dm" style={{ minWidth: 220, padding: 10 }} onClick={(e) => e.stopPropagation()}>
                {dmSel ? (
                  <DanmakuPicker cfg={dmCfg} keyword={item.Type === 'Episode' ? item.SeriesName || item.Name : item.Name} current={loadDmPick(item.Type === 'Episode' ? item.SeriesId || item.Id : item.Id)}
                    onClose={() => setDmSel(false)}
                    onPick={(p: DmPick | null) => { saveDmPick(item.Type === 'Episode' ? item.SeriesId || item.Id : item.Id, p); clearDanmakuCache(); setDmList([]); setDmPickVer((v) => v + 1); setDmSel(false); }} />
                ) : (<>
                <div className={`we-menu-item${dmCfg.on ? ' active' : ''}`} onClick={() => updDm({ on: !dmCfg.on })}>{dmCfg.on ? '弹幕：开' : '弹幕：关'}{dmMsg ? `（${dmMsg}）` : !dmCfg.url.trim() ? '（还没设置弹幕服务）' : ''}</div>
                <label className="we-dm-row">透明度<input type="range" min={20} max={100} value={Math.round(dmCfg.opacity * 100)} onChange={(e) => updDm({ opacity: Number(e.target.value) / 100 })} /></label>
                <label className="we-dm-row">字号<input type="range" min={16} max={40} value={dmCfg.size} onChange={(e) => updDm({ size: Number(e.target.value) })} /></label>
                <label className="we-dm-row">速度<input type="range" min={80} max={300} step={10} value={dmCfg.speed} onChange={(e) => updDm({ speed: Number(e.target.value) })} /></label>
                <label className="we-dm-row">上下位置<input type="range" min={0} max={40} value={Math.round(dmCfg.offset * 100)} onChange={(e) => updDm({ offset: Number(e.target.value) / 100 })} /></label>
                <div className="we-dm-row">区域{[0.25, 0.5, 0.75, 1].map((a) => <button key={a} type="button" className={`we-dm-chip${dmCfg.area === a ? ' on' : ''}`} onClick={() => updDm({ area: a })}>{a === 1 ? '全屏' : `${a * 100}%`}</button>)}</div>
                {dmCfg.url.trim() && <div className="we-menu-item" onClick={() => setDmSel(true)}>选择弹幕源…{loadDmPick(item.Type === 'Episode' ? item.SeriesId || item.Id : item.Id) ? '（已手动指定）' : ''}</div>}
                </>)}
              </div>
            )}
          </div>

          </div>

          {!isMobileApp && (
            <button className="we-btn" title="全屏（F）" onClick={() => void toggleFull()}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              {full ? <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" /> : <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />}
            </svg>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
