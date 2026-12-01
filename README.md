# 手风琴双簧拍音留样台

手风琴维修场景：给不同的琴各开一个调音页，调双簧时听到的拍音留给同事复听。
网页录入两支簧片的频率，用 Web Audio 播放**等幅正弦叠音**（`0.5·sin(φA) + 0.5·sin(φB)`，
拍频 = 两频之差），试听中可随时调整其中一支簧片（簧片 B），并把连续 2 秒的实际合成声
录成可下载 WAV。

针对“同一浏览器多个同源调音页拍音互相混在一起”的问题，本版加入**试听交接**：
同一浏览器打开多个同源调音页时，同一时刻最多一页发声；新页点「开始试听」可申请接管，
按“新页音频就绪 → 原页停声（若正在留样则等本段归档）→ 申请页播放 A/B”的顺序交接，
等候期间仍可调 B、可取消；多申请仲裁、失败回退、原页关闭/刷新自动接管均有处理。

## 功能与规则

- **等幅正弦叠音**：两支簧各占 0.5 振幅，叠加峰值 ≤ 1，不削波。
- **换频相位连续**：频率切换只改变相位增量，相位变量保留 —— 接着原相位发声，无断点。
- **块边界生效 + 精确帧号**：换频在 AudioWorklet 的渲染块边界统一生效，
  事件以工作线程采样帧号打时间戳；录音在同一帧号体系内，因此每个换频在 WAV 中的
  样点号可精确换算（`样点号 = 事件帧号 − 录音起始帧号`）。
- **留样 2 秒**：录的就是送往扬声器的同一批采样（worklet 内同步抓取），
  自动编码为 16-bit PCM 单声道 WAV，页面提供下载链接。
- **录音中可照常调频**：落在录音区间内的换频全部收入该份留样清单（频率 + WAV 样点号）。
- **未录满即作废**：2 秒内停止试听，本次留样丢弃；此前完成的 WAV 与全部换频记录照留。
- 同值重复应用不产生新记录；数字输入（回车）与滑杆（松手）两种调频方式。

### 多页试听交接规则

- **唯一发声权**：所有同源标签页通过 `BroadcastChannel`（`reed-beat-handoff-v1`）通信，
  并用 **Web Locks**（`reed-beat-audition-owner`）持有整段试听期的互斥租约；
  协议仲裁与锁互为兜底（无 Web Locks 的非安全上下文退化为纯协议仲裁）。
- **申请与就绪**：新页点「开始试听」后先在**静默状态**完成 `AudioContext` + AudioWorklet
  初始化（音频图只接 AnalyserNode、不接 destination，不会出声）；随后尝试取得发声锁，
  锁空闲则本页直接开播；锁被占用则发出 `request` 进入等候。
- **留样优先归档**：原页收到申请即建立本轮交接并**暂停受理新的留样**；
  若原页正在 2 秒留样，不打断录音，等 `recdone` 归档完成后才停声、释放锁、发 `grant`；
  原页未在留样则立即停声交接。申请页收到 `grant` 后才把音频图接入输出并 `resume`，
  用交接时最新的 A/B 频率（含等候期间调整的 B）开播。
- **等候期间可调 B**：申请页等候时「2. 试听中调整簧片 B」面板与顶部 B 初始频率均可编辑，
  调整值在交接发声时生效（测试中 443 → 449，接管后状态与电平均核对）。
- **交接前可取消**：申请页可点横幅「取消接管申请」或主按钮（等候时主按钮即取消）；
  取消后原页轮次清除、继续发声、恢复留样受理。申请页音频初始化失败时申请不成立，
  原页同样接着响。
- **一轮最多一页**：原页对同一轮的第一个请求发 `win`（胜者），之后到达的请求立即收到
  `reject`；未接管页回到未试听状态并显示红色提示条（“同一轮试听已有另一页获准接管……”），
  不会发声。胜者取消/关闭后，本轮结束，其他页需重新发起申请。
- **关闭/刷新可恢复**：所有者页面 `pagehide` 尽力广播 `owner-released`，Web Lock 由浏览器
  在页面销毁/导航时自动释放；申请页另有 500 ms 看门狗与 1 s 心跳（2.8 s 超时），
  发现原页消失即抢锁自动接管。原页关闭后，其余全新页面点「开始试听」可直接取得发声权。
- **存活兜底**：owner 看门狗核对胜者心跳；新建标签页的首个请求会即时播种存活表，
  避免“新页首个心跳还没发出就被误判关闭”。申请页关闭时 owner 侧同样会中止轮次并继续试听。

## 本地开发

```bash
npm install
npm run dev        # 开发服务器
npm run build      # tsc 类型检查 + Vite 生产构建（输出 dist/）
npm run preview    # 本地预览生产构建（http://localhost:8000）
```

## Docker Compose 启动

```bash
docker compose up --build -d
# 浏览器打开 http://localhost:8080
# 另开一个标签页再打开同一地址，即可体验多页交接
docker compose logs -f
docker compose down
```

多阶段构建：Node 20 构建静态资源 → Nginx 1.27 托管（见 `Dockerfile`、`nginx.conf`）。
交接通信全部走浏览器同源 API（BroadcastChannel / Web Locks），Nginx 只需正常托管静态文件，
无需 WebSocket 或额外服务。

### 人工浏览器试跑（建议按下面两条动线）

1. **留样中接管**：标签页 A 打开 `http://localhost:8080`，设 A=440、B=443，点「开始试听」；
   点「留样 2 秒」；立刻在标签页 B（同一浏览器、同一地址）点「开始试听」。
   观察 B 顶部出现橙色“已获准接管……原页正在留样”横幅；在 B 的调整面板把 B 改成 449 并应用；
   等 A 的 2 秒留样卡片出现后，A 停声、B 自动开播，状态行显示
   “交接完成：本页开始播放 A=440.0 Hz、B=449.0 Hz，拍频≈9.00 Hz”。
   此时用耳朵/电平确认只有 B 在响。
2. **等候时取消**：让 B 成为发声页并再点「留样 2 秒」；标签页 C 点「开始试听」进入等候；
   在 2 秒窗口内点 C 横幅里的「取消接管申请」（或 C 的红色主按钮）。
   C 回到「开始试听」且全程无声；B 始终在响，当前留样照常归档，留样按钮恢复可用。

## 自动化验证

```bash
# 单页基线：启动 + 换频帧号 + 2 秒留样 + WAV 逐点重算核对 + 作废保留
(cd tests && npm install)
npm run preview &            # 根目录，:8000
node tests/e2e.mjs

# 多页交接：同一 BrowserContext 内开多个真实 Chromium 页面，42 项断言覆盖
# 留样中接管 / 等候取消 / 多申请仲裁 / 关闭刷新自动接管 / worklet 404 初始化失败
node tests/handoff.mjs       # 可用 APP_URL=http://localhost:8080 指向 Docker
```

`tests/handoff.mjs` 会在 `tests/artifacts/` 留下关键截图：

- `handoff-1-waiting-during-record.png` —— 留样中接管、申请页等候并已把 B 调到 449
- `handoff-2-takeover-owner.png` —— 交接完成，申请页成为“当前发声页”
- `handoff-3-cancel-waiting.png` —— 等候时取消前的横幅与取消按钮
- `handoff-4-loser-notice.png` —— 同一轮未获准页的红色提示
- `handoff-5-after-owner-closed.png` —— 原页关闭后申请页自动接管

> Linux 沙箱若无 Chromium 系统库，可用 `npx playwright install chromium` 后，
> 把缺失的 `.deb` 依赖解包到本地并以 `LD_LIBRARY_PATH` 指向解包目录运行。

## 目录结构

```
src/
  main.ts                  UI 状态机、交接状态机、录音收集、WAV 归档、样点号换算、测试钩子
  handoff.ts               BroadcastChannel 协议、Web Locks 租约、对端心跳登记表
  style.css
  audio/
    reed-worklet.js        AudioWorklet：合成、相位连续换频、帧号打点、录音抓取
    wav.ts                 Float32 → 16-bit PCM WAV 编码
  types/
    audio-worklet-globals.d.ts   worklet 全局环境的 TS 声明
tests/
  e2e.mjs                  Playwright 单页端到端（含 WAV 逐点重算核对）
  handoff.mjs              Playwright 多标签页交接端到端（5 场景 42 断言，自带 worklet 404 故障站点）
  screenshot.mjs           演示截图
```

## 实现要点说明

- worklet 用**纯 JavaScript** 编写：Vite 把 `new URL(..., import.meta.url)` 指向的
  worklet 作为带哈希的静态资源原样输出（`dist/assets/reed-worklet-HASH.js`），
  浏览器 worklet 作用域不经过打包器转译，写成 `.ts` 会因未转译语法加载失败。
- 主线程与音频线程只通过 `MessagePort` 通信；录音分块（4096 帧）以
  Transferable 传回主线程合并，避免大块拷贝。
- 浏览器需在用户手势后创建/恢复 `AudioContext`（“开始试听”按钮即手势）；
  申请页的音频图在交接前不接 `destination`，因此“已就绪但不出声”。
- 交接协议消息均带发送方 `peerId` 与时间戳；owner 仲裁、心跳超时、Web Lock 释放
  三条路径共同保证“同一时刻最多一页发声”，并覆盖标签关闭/刷新等异常。
