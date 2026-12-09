// 小窗播放（安卓画中画）：看视频时按 Home / 切到别的应用，自动缩成小窗继续播。开关存在本机，默认开。
const KEY = 'weave-pip';
export const pipSupported = (): boolean => !!(window as unknown as { AndroidPip?: unknown }).AndroidPip;
export function loadPip(): boolean { try { return localStorage.getItem(KEY) !== '0'; } catch { return true; } }
export function savePip(on: boolean): void {
  try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* ignore */ }
  push(on);
}
function push(on: boolean): void {
  try { (window as unknown as { AndroidPip?: { setEnabled(v: boolean): void } }).AndroidPip?.setEnabled(on); } catch { /* ignore */ }
}
/** 启动时把开关同步给原生端（原生端默认开，用户关过就要告诉它） */
export function initPip(): void { push(loadPip()); }
