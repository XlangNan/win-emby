// 在 `tauri android init` 生成的安卓工程上打补丁（CI 里自动执行）：
//  1. 允许明文 HTTP（局域网 Emby 图片走 WebView，默认被禁）
//  2. 加 libmpv 依赖
//  3. 放入 MpvBridge.kt / MainActivity.kt（填上探测到的 MPVLib 类名）
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve('src-tauri/gen/android/app');
const mpvClass = process.env.MPVLIB_CLASS;
if (!fs.existsSync(root)) throw new Error('找不到 ' + root + '，先执行 tauri android init');
if (!mpvClass) throw new Error('缺少环境变量 MPVLIB_CLASS（libmpv 里 MPVLib 的完整类名）');

// 1. 清单
const mf = path.join(root, 'src/main/AndroidManifest.xml');
let x = fs.readFileSync(mf, 'utf8');
if (/android:usesCleartextTraffic="[^"]*"/.test(x)) x = x.replace(/android:usesCleartextTraffic="[^"]*"/, 'android:usesCleartextTraffic="true"');
else x = x.replace('<application', '<application android:usesCleartextTraffic="true"');
for (const perm of ['FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_MEDIA_PLAYBACK', 'POST_NOTIFICATIONS', 'ACCESS_WIFI_STATE', 'CHANGE_WIFI_MULTICAST_STATE']) {
  if (!x.includes(`android.permission.${perm}`)) x = x.replace('<application', `<uses-permission android:name="android.permission.${perm}" />\n    <application`);
}
if (!x.includes('android.permission.WAKE_LOCK')) x = x.replace('<application', '<uses-permission android:name="android.permission.WAKE_LOCK" />\n    <application');
// 小窗播放（画中画）：主 Activity 声明支持，并自己处理窗口尺寸变化（否则进小窗会重建页面、播放中断）
x = x.replace(/<activity\b[^>]*android:name="\.MainActivity"[^>]*>/, (tag) => {
  let t = tag;
  if (!/supportsPictureInPicture/.test(t)) t = t.replace('<activity', '<activity android:supportsPictureInPicture="true"');
  const need = ['orientation', 'screenSize', 'smallestScreenSize', 'screenLayout', 'keyboardHidden', 'keyboard', 'uiMode', 'density'];
  const m = t.match(/android:configChanges="([^"]*)"/);
  if (m) {
    const have = new Set(m[1].split('|'));
    need.forEach((n) => have.add(n));
    t = t.replace(m[0], `android:configChanges="${[...have].join('|')}"`);
  } else t = t.replace('<activity', `<activity android:configChanges="${need.join('|')}"`);
  return t;
});
fs.writeFileSync(mf, x);

// 2. 依赖
const gk = fs.existsSync(path.join(root, 'build.gradle.kts')) ? 'build.gradle.kts' : 'build.gradle';
const gp = path.join(root, gk);
let g = fs.readFileSync(gp, 'utf8');
if (!g.includes('dev.jdtech.mpv:libmpv')) {
  const dep = gk.endsWith('.kts') ? '    implementation("dev.jdtech.mpv:libmpv:1.0.0")\n' : "    implementation 'dev.jdtech.mpv:libmpv:1.0.0'\n";
  g = g.replace(/dependencies\s*\{\n/, (m) => m + dep);
}
// ExoPlayer（Media3）播放内核
if (!g.includes('androidx.media3:media3-exoplayer')) {
  const d3 = ['media3-exoplayer', 'media3-ui'].map((n) => (gk.endsWith('.kts') ? `    implementation("androidx.media3:${n}:1.3.1")\n` : `    implementation 'androidx.media3:${n}:1.3.1'\n`)).join('');
  g = g.replace(/dependencies\s*\{\n/, (m) => m + d3);
}
// libmpv 要求 Android 8.0（API 26）以上
g = g.replace(/minSdk(Version)?\s*=\s*\d+/, 'minSdk = 26').replace(/minSdk(Version)?\s+\d+/, 'minSdk 26');
// 兜底：在文件末尾再强制设一次（后面的赋值会覆盖前面的）
if (gk.endsWith('.kts') && !g.includes('/* winemby-minsdk */')) g += '\n/* winemby-minsdk */\nandroid {\n    defaultConfig {\n        minSdk = 26\n    }\n}\n';
fs.writeFileSync(gp, g);
console.log('minSdk 相关行：', g.split('\n').filter((l) => /minSdk/.test(l)).join(' | '));

// 3. Kotlin 源码
const pkg = (x.match(/package="([^"]+)"/) || [])[1];
const javaRoot = path.join(root, 'src/main/java');
let dir = null;
(function find(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) find(path.join(d, e.name));
    else if (e.name === 'MainActivity.kt') dir = d;
  }
})(javaRoot);
if (!dir) throw new Error('找不到生成的 MainActivity.kt');
const pkgLine = (fs.readFileSync(path.join(dir, 'MainActivity.kt'), 'utf8').match(/^package\s+(\S+)/m) || [])[1];
for (const f of ['MpvBridge.kt', 'ExoBridge.kt', 'MainActivity.kt', 'NetBridge.kt', 'MusicService.kt', 'DlnaBridge.kt']) {
  let s = fs.readFileSync(path.resolve('android', f), 'utf8').replace(/^package\s+\S+/m, `package ${pkgLine}`).replace('__MPVLIB__', mpvClass);
  fs.writeFileSync(path.join(dir, f), s);
}
// 音乐通知服务要在清单里登记（前台服务，类型 mediaPlayback）
{
  let m = fs.readFileSync(mf, 'utf8');
  if (!m.includes('.MusicService')) {
    m = m.replace('</application>', `    <service android:name="${pkgLine}.MusicService" android:exported="false" android:foregroundServiceType="mediaPlayback" />\n    </application>`);
    fs.writeFileSync(mf, m);
  }
}
console.log('补丁完成：包名', pkgLine, '，MPVLib =', mpvClass, pkg ? '' : '');

// 4. 桌面图标：把 CI 里生成的图标（src-tauri/icons/android）强制覆盖进安卓工程，
//    并删掉模板自带的旧图标（避免 png / webp 同名冲突），确保桌面上显示的是织影图标
{
  const src = path.resolve('src-tauri/icons/android');
  const res = path.join(root, 'src/main/res');
  if (!fs.existsSync(src)) throw new Error('没有生成安卓图标：' + src);
  for (const d of fs.readdirSync(res)) {
    if (!d.startsWith('mipmap')) continue;
    for (const f of fs.readdirSync(path.join(res, d))) if (/^ic_launcher/.test(f)) fs.rmSync(path.join(res, d, f));
  }
  fs.cpSync(src, res, { recursive: true, force: true });
  const n = fs.readdirSync(res).filter((d) => d.startsWith('mipmap')).map((d) => `${d}(${fs.readdirSync(path.join(res, d)).length})`).join(' ');
  console.log('已写入安卓图标：', n);
}
