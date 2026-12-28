# 本机能不能真的用 Chromium 109 做视觉验收（DBOTS-147 #6）

> 结论：**能。** 「本机 Playwright 只有 chromium-1254」这条卡点只对 Playwright 自己下载的浏览器成立：
> 机器上本来就有一份可用的 **Chromium 109.0.5414.0**，Playwright 用 `executablePath` 指过去就能跑真实渲染、
> 截图、取计算结果。附带的限制见 §3——它不是 Win7 线上那个 WebView2 版本，CSS 能力有差异。

## 1. 实测（`tools\sandbox\with-chromium109.mjs`）

```
PS> node with-chromium109.mjs page109.html shot109.png 400 120
{
  "executablePath": "E:\\dsbot-work\\tmp-verify\\t0juary95\\chromium109\\chrome-win\\chrome.exe",
  "version": "109.0.5414.0",
  "out": "...\\shot109.png",
  "bytes": 1781,
  "ua": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ... HeadlessChrome/109.0.5414.0 Safari/537.36",
  "colorMix": true,
  "hasCssSupports": true
}
```

引擎版本号取自 UA 与 `browser.version()` 两处，都是 `109`；`page.screenshot()` 输出 1,781 字节 PNG，
说明渲染管线真的跑起来了，不是空跑。

## 2. 怎么用

```powershell
# 截图（headless，不抢前台、不弹窗）
node tools\sandbox\with-chromium109.mjs <url或本地html> out.png 1440 900

# 在测试脚本里用
import { launchChromium109 } from './with-chromium109.mjs';
const { browser, version } = await launchChromium109(null, { headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
```

找二进制的顺序：`$C109_EXE` → `E:\dsbot-work\tmp-verify\*\chromium109\chrome-win\chrome.exe` →
`C:\Program Files (x86)\Microsoft\EdgeWebView\Application\109.*\msedgewebview2.exe`。
Playwright 本体（playwright-core）按 `$PW_CORE` → `E:\dsbot-work\LobsterAI\node_modules\playwright-core` 找。

## 3. 限制（报告里必须照抄）

1. 这份 109 是 **109.0.5414.0**（Chromium 官方 build）；Win7 壳线线上跑的是 **WebView2 Fixed 109.0.1518.78**。
   两者同在 109 大版本，但小版本不同：实测 109.0.5414.0 **支持** `color-mix()`，而 dsh-bots 的
   `patch-dsh-bots-client.mjs` 一直按「Chromium 109 无 color-mix」在打补丁。
   → **不能**用这个 109 去判「color-mix 会不会崩」，那一条仍要按 WebView2 109.0.1518.78 验证。
2. 本机确实没有 Playwright 自己下载的 chromium-109（`%LOCALAPPDATA%\ms-playwright` 只有
   `chromium-1254`、`chromium_headless_shell-1254`、`ffmpeg-1013`、`winldd-1007`），
   且本机拉 Playwright 的 Releases 会超时——所以走上面这条"已有二进制的复用"路径，而不是下载。
3. Win7 真机（另一台 / 另一套环境）上的观感仍需人眼：这份 109 跑在 Windows 10/11 上，
   字体渲染与 DWM 合成和 Win7 不同。
4. `WebView2-Fixed-109.0.1518.78-Setup.exe` 就在 `E:\dsbot-work\LinkBots-win7-cs\dist\`（149,633,991 字节），
   走静默安装即可得到线上同版本引擎——**这一条尚未实测**（会写注册表与 LocalAppData，需单独批准后做），
   在此之前「与 Win7 线上同版本的真机渲染」仍标记为**未验证**。
