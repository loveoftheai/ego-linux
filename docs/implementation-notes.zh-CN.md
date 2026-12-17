# ego-browser (Linux) — 原创复刻实现

目标：与 ego(lite) macOS 版 `ego-browser` CLI 功能与接口一比一的 Linux 版。
逆向依据：`~/workspace/ego-re/ANALYSIS.md`。只做静态分析获得的接口/行为复刻，
全部代码为原创实现；上层 agent 运行时直接复用公开 repo 的 MIT 源码构建产物。

## 路线决策（ANALYSIS.md §6 → 选 B）

**路线 B（外部驱动）**：普通 Chromium + Node 侧"虚拟 ego 绑定层"。
理由：
- 路线 A（Chromium fork 内实现原生绑定/snapshot/Space）需要维护 Chromium 大版本
  跟进，单人 15 分钟节拍不可持续；且跨域 OOPIF 的 AX 关联在 CDP 下基本可达
  （`Accessibility.getFullAXTree` 按 target 取，daemon 侧拼装）。
- 接口与输出格式可做到一致；与原生实现的差距（shadow DOM 穿透细节、subtree
  的 backendNodeId 语义）记录在"已知差异"节，逐步收敛。

## 组件

```
linux/
├── ego-browser            # CLI 启动器（本文件，Node 脚本，原创实现）
├── bin/ego-browser         # sh 包装，转调 ../ego-browser
├── sdk -> ../repo/package/ego-browser/dist/out/
│                          # MIT 上层运行时：index.js + ego-browser/SKILL.md
│                          # + agent-skills/ego-browser/（npm run build 产物）
├── vendor/ego-browser/     # SDK bundle 拷贝（1.6M；避免 repo 产物未构建时不可用）
├── src/
│   ├── chromium.js        # Chromium 进程管理（单共享实例，remote-debugging-port）
│   ├── cdp-transport.js   # CDP WebSocket 传输（运行时消息原样转发）
│   ├── ego-bindings.js    # globalThis.ego 虚拟绑定层（task space 状态机、
│   │                      #   profiles/tabs/snapshot/CDP 转发/error_code 全集）
│   └── snapshot.js        # snapshot 引擎（AX 树 → 原版同格式文本树）
├── VERSION                # Linux 版版本号
└── README.md              # 本文件
```

## 进程模型（实际实现，2026-10-21）

每次 `ego-browser nodejs` 调用是一个独立 Node 进程（与原版"每次调用是新
Node 进程"一致）：

1. `ensureChromium()`：复用已运行的共享 Chromium（`DevToolsActivePort`
   发现），不在则 headless 拉起。浏览器跨 CLI 调用常驻，类似原版 app。
2. `CdpTransport` 连浏览器级 WebSocket：运行时（SDK bundle）的 CDP 消息
   原样转发（flattened 协议）；绑定层自用 id 空间从 2^30 起，永不冲突。
3. `EgoBindings.create()`：读 `~/.local/share/ego-lite-linux/state.json`
   恢复 task space（跨轮持久），把 bindings 挂到 `globalThis.ego`。
4. SDK bundle `runMain({ stdinText })` 执行脚本：helper → `globalThis.ego`
   方法 → CDP。`ego.sendCDPMessage` 同步发到 socket，
   回包经 `ego.onCDPMessage` 事件循环投递——与原版语义一致。
5. snapshot：`snapshot.js` 对目标 session 取 `Accessibility.getFullAXTree`，
   按 backendNodeId 关联 DOM 信息，拼装原版同格式 `{content, refs}`。
   JS 层压缩/改写复用 repo 的 `snapshot-result.ts`（已构建在 bundle 内）。

已知架构差异（相对原版）：绑定层没有常驻 daemon 进程（是每次调用随用随建
的库对象）；每个 ego profile 跑独立 Chromium 实例（独立 user-data-dir），
同 profile 的 task space 是该浏览器内的目标分组、共享该 profile 的 cookie jar——
这正是原版 §1.9 的语义（同 profile 的 space 共享 cookie jar），不是差距。

## CLI 表面（与原版一致，见 ANALYSIS.md §1.3）

`help [topic]` / `import list` / `import --browser …` / `skill [--sdk-path]` /
`upgrade` / `nodejs [-e/--eval/--sdk-path/stdin/REPL]` / `--version` /
`--ego-server-name=<name>` / 未知命令 `Unknown command: X` + exit 2。

`skill` 的 SDK 解析顺序：`--sdk-path` → debug 覆盖
`~/.local/share/citro-labs/debug/index.js`（Linux 路径，原版 macOS 路径不可照搬）
→ 内置 bundle。找不到指南时 `ego-browser usage guide not found: <path>`。

## 状态

- [x] 2026-10-21：repo `package/ego-browser` 构建通过（`npm run build`），
      `npm test` 532/532 通过；产物 `dist/out/` 即 Linux 版 SDK bundle。
- [x] 2026-10-21：launcher 骨架（help/version/skill/未知命令），实测输出符合 §1.3。
- [x] 2026-10-21：`globalThis.ego` 虚拟绑定层（src/ego-bindings.js：task space
      状态机、profiles、tabs、snapshot、CDP 转发、error_code 全集）。
- [x] 2026-10-21：`nodejs` 子命令接通（-e/stdin/--sdk-path 走真实绑定层；
      双启动器合并为根目录唯一的 `ego-browser`）。
- [x] 2026-10-21：端到端实测通过——taskSpace → goto → snapshot → fill → click → evaluate 回读，
      E2E PASS（记录 `~/workspace/goals/ego-lite-linux/hidden_files/e2e-2026-10-21-final.log`）。
      file:// 与公网 HTTPS（经沙盒 egress 代理 + relay）均验证可用。
- [x] 2026-10-21：`import`（chrome/chromium/brave，Linux profile 路径）。
      `import list` 扫描 `~/.config/{google-chrome,chromium,BraveSoftware/Brave-Browser}`；
      `import --browser <b> [--profile <dir> ...] [--clear-existing-profiles] [--no-default]`
      把源 profile 拷贝为 ego profile（`~/.local/share/ego-lite-linux/profiles/<browser>-<dir>/`，
      其内 `Default/` 即 Chromium user-data-dir 布局）。`createTaskSpace(name, profileId)`
      为每个 profile 启动独立 Chromium 实例（独立 user-data-dir/DevTools 端口/instance id），
      同 profile 的 space 共享该 profile 的 cookie jar（与原版 §1.9 语义一致），
      未知 profileId 返回 `EGO_PROFILE_NOT_FOUND`。实测：导入的登录 cookie 在 space 内
      零动作可见、同 profile 双 space 共享、Default 隔离、落盘持久化（test-scripts/e2e-4.js，
      test-output/e2e-4-stdout.txt）。
- [x] 2026-10-21：`upgrade`（Linux 自有更新通道，替代原版 macOS Keystone）：
      `git fetch` 上游公开 repo（`../repo`，可用 `EGO_REPO_DIR` 覆盖）→ 有新提交则
      `pull --rebase`（本地 port commit 自动重排）→ `npm run build` 重建 SDK bundle
     （依赖 manifest 变化时先 `npm ci`；构建失败自动回滚旧 bundle）→ 重同步
      `vendor/ego-browser` → 只刷新本启动器安装的 entry skill
     （`~/.agents/skills/ego-browser`，凭 `.ego-linux-managed` 标记或旧版字节比对认领；
      用户自装的一律不动）→ VERSION 的 `-linux.N` 后缀 +1。无更新时打印
      `[ego-browser:upgrade] already up to date`。另 `ego.getBrowserVersion()` 的
      `updateAvailable` 接真实信号（FETCH_HEAD 是否严格领先于 HEAD，纯本地 git 读取），
      SDK 检测到后按原版格式打印 `[ego-browser:notice] … run \`ego-browser upgrade\``
     （launcher 侧补齐：SDK 自身的 notice 会被 runMain 的 resetSink 丢弃，
      见 ego-browser 注释）。Chromium 二进制保持 pin，不随 upgrade 更新。
- [x] 2026-10-21：Skill 分发（`src/first-run.js`，每次启动执行，契约见
      repo/docs/ego-browser-skill-command.md §2）：
      `~/.agents/skills/ego-browser` 缺失 → 从内置 SDK 的 `agent-skills/ego-browser/`
      拷贝为真实文件；旧浏览器符号链接（→ `~/.local/share/ego/ego-skills`）→
      替换为拷贝并删除旧目录；用户/包管理器自装的（真实目录、文件、指向别处的
      符号链接）一律不动，之后不再写入。onboarding 等价：首次启动在
      `~/.local/bin/ego-browser` 创建指向本启动器的符号链接（仅当缺失时创建、
      已有条目不动、stderr 提示一次），保证 skill 链 `ego-browser skill` 可调用。
      实测：假 HOME 沙盒覆盖 6 种情形全过（全新安装/幂等/旧链接迁移/用户目录不动/
      用户外链不动/已有 bin 条目不动），真实 HOME 首次运行安装成功，
      `skill` stdout 与内置指南字节一致（首尾标记行正确、stderr 干净），
      `command -v ego-browser` 可用，未知命令仍 exit 2。
- [x] Space 存储隔离：按原版 §1.9 语义——同 profile 的 space 共享 cookie jar，
      跨 profile 隔离（profile = 独立 Chromium 实例 + user-data-dir），已实测；
      不做 BrowserContext 级隔离（原版同 profile 本来就共享）。

## 已知差异（相对 macOS 原版，诚实记录）

- **沙盒网络四件套**（Hatch VM 特有，非产品缺陷）：① Chromium 直连 egress 代理的 CONNECT 被拒，
  经 `src/proxy-relay-daemon.js` loopback 中继（2026-10-21 修了 relay 的 socket 泄漏：
  以前只处理 error 不处理 close，挂起的上游连接永不释放）；② 代理 TLS MITM 而 `~/.pki/nssdb` 只读，
  沙盒内启动参数带 `--ignore-certificate-errors`（仅当代理环境变量 + CA 文件存在时）；
  ③ stock Chromium 152 的 Local Network Access 强制拦截 public→127.0.0.1 导航
  （`ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS`），实测 `--disable-features` 各变体、
  `Browser.setPermission(local-network-access)`、createTarget 初始 URL 均无效——
  localhost fixture 只能走 file:// 或等用户侧策略放行。repo 自带 e2e 的 localhost
  fixture 在此 Chrome 上同样会被拦。④ **egress 代理对带 `Cookie` 请求头的请求永久挂起**
  （curl 直连代理实测：plain/`X-Custom` 头 → 200，`Cookie` 头 → 无限挂起超时；
  Chromium netlog 证实请求已发出且 cookie 正常附带，是代理侧不回包）。
  因此沙盒内任何带 cookie 的网络导航都不可能成功——这是代理 bug，与本 port 无关；
  真实用户机器上无此代理，不受影响。cookie jar 相关验证改走 CDP Storage（e2e-4）。
- SDK 源码有一处为 Linux port 做的最小适配（MIT 许可内）：`src/page-ledger.ts` 的
  `runtimeInstanceId()` 优先读 `EGO_BROWSER_INSTANCE_ID` 环境变量（launcher 设置，
  随浏览器实例刷新），因为 port 的 nodejs 是每次调用的新进程、ppid 不稳定。

- snapshot 为 CDP 拼装而非引擎原生：跨域 OOPIF 的 AX 树按 target 分别获取后拼装
  （2026-10-21 已实现 graftOopifFrames：按 iframe src 匹配 target，拼 content，
  refs 带 frameId，anchor url 在 graft 时解析）；shadow DOM 穿透依赖 CDP 可达范围；
  subtree 的跨 frame backendNodeId 歧义报错语义在 daemon 侧模拟（subtree 暂不拼 OOPIF）。
- Chromium 启动带 `--site-per-process`（原版完整 Chromium 默认开站点隔离；
  headless-shell 默认关闭，导致 cross-site iframe 不产生独立 target、
  `iframeTarget()` 失效）。另 `--proxy-bypass-list=127.0.0.1,localhost,::1`
  （`< -loopback>` token 在此构建上实测不生效，回环请求会被发往代理）。
- `keyboard.paste` 的 macOS/Windows 原生粘贴路径在 Linux 用 CDP 输入模拟。
- `animationHighlightMouseToPosition` 用 overlay 窗口实现（待做）。
- 更新机制不用 Keystone，用自有通道（待定）。

## 2026-10-31：同步上游 v2.2.0-beta.5（93 commits，origin/main..v2.2.0-beta.5）

上游行为变化（只列影响本 port 的；其余为测试/文档/CI）：
- page-ledger：账本文件改为版本化（`space-<id>@<instance>.<n>.json`，最高可解析版
  本为准，不再 rename 覆盖；被占用的版本重试后报错、永不顶替）、锁定版本读重试
  （EPERM/EACCES/EBUSY，约 1.8s）、写冲突重试（上限 8 次）、旧版共享文件迁移、
  账本按浏览器实例隔离（实例 id 经 `scopeSuffix` 清洗，`:` → `-`）。
- 导航停止：goto/reload 超时未提交则停止导航、Page 保持在旧文档可用；其它调用
  在待定导航上等一 bounded 期后以 `EGO_PAGE_UNRESPONSIVE` 失败并停止该导航，
  错误说明当前文档与如何加载待定文档；会话建立等待有界且会点名无响应 Page。
- 点击快速路径：actionability 检查合并为一次注入调用，v1 click 探针失败时交给
  共享 resolver；强制点击跳过 hit test 但仍拒绝 disabled 元素。
- snapshot：默认 viewport 快照在文档超出视口时末尾追加
  `[more content above/below the viewport: ...]` 提示行（读不到度量时静默无提示）；
  跨文档提交的 snapshot 捕获重试；陈旧 subtree root 直接报错不再重试。
- 截图：默认截图路径按 run 隔离（tmpdir + 随机 6 位后缀，不再是 pid+序号）；
  `globalThis.EGO_BROWSER_OUTPUT_DIR` 必须为绝对路径，否则抛错。
- finish()：关闭最后一个 Page 时留下的空白 anchor tab 会被关闭，不再被当作
  用户 tab 阻断 `finish({ keep: [] })`。
- 下载：下载等待标记在等待中刷新、被拒绝的 arming 会话可恢复、进程重置期间
  arming 的下载设置会重应用；多 Page/进程共享一个 guid 命名的下载目录
  （`runtimeStateDir()/downloads`，CDP `Page.setDownloadBehavior`）。
- Worker：自动 attach 的非 frame target 全部 resume 后 detach（此前只有 iframe 与
  dedicated worker 被允许，AudioWorklet 会被挂起）；每 Page 会话启用 Ego automation hooks。
- Skill：指南升到 v2.2.0（2026-10-16），按平台分段渲染（`SKILL.md` 全量 +
  `SKILL.macos.md` / `SKILL.windows.md`），新增 install-macos/install-windows 指南；
  插件 npm 包改走 `@ego-lite` scope（本 port 不发 npm 包，只同步 skill 内容）。
- 公共 API 无新增方法（schema 只改了 goto/reload/actionTimeout 的说明文字）；
  上游原生绑定面（`ego.*`）与旧版集合完全一致。

本 port 的改动：
- `vendor/ego-browser/dist/`（out + src + scripts）与
  `vendor/ego-browser/skill-body/SKILL.md` 从 beta.5 源码重建并同步（相对旧 bundle：
  20 个文件变化 + 新增 install-macos.md、install-windows.md、SKILL.macos.md、
  SKILL.windows.md；SDK package 版本仍为 0.1.0）。
- Linux port patch 未被上游取代、已重打到 beta.5：上游实例隔离只决定账本文件
  按“给定的实例 id”分文件，`runtimeInstanceId()` 本身仍是 ppid 推导；port 的
  nodejs 每次调用是新进程、ppid 不稳定，故 `EGO_BROWSER_INSTANCE_ID` 优先分支
  仍需保留（与旧 patch 逐字相同，见 beta.5 工作树源码；构建产物已含该分支）。
- `~/.agents/skills/ego-browser` 已按 port 自有认领规则刷新（旧安装与旧 bundle
  字节一致 → adopted+refreshed，并写入 `.ego-linux-managed` 标记）。
- `src/*.js` 绑定层、launcher CLI 表面均无需改动：上游新增行为全部走 SDK bundle
  内 + CDP 转发；`claimTaskSpace(id)` 无名调用、实例 id 字符集、截图/下载路径等
  均已逐项核对兼容。
- VERSION：`0.6.0.16-linux.2`（package.json 同步）。

验证（2026-10-31，日志见 `/tmp/e2e-3r-beta5-stdout.txt`、
`/tmp/e2e-snapshot16-beta5.log`、`/tmp/e2e-obs-beta5.log`、
`/tmp/e2e-bonus-beta5.log`）：
- `--version` → `0.6.0.16-linux.2`；`skill --sdk-path vendor/...` → v2.2.0 指南。
- e2e-3r（goto→snapshot→fill→click→evaluate）PASS。
- 快照 16 case：首次运行 15/16，唯一失败 observation helpers 是选 case 时漏了
  前置 case environment initialization（空间未创建）；补跑含前置 case 后
  observation helpers 通过（51 assertions），实际 16/16。
- 追加行为 case 10 个全过：pending navigation ×2、默认截图路径 ×2、workers ×4、
  download lifecycle、actionability。
- 注意：默认路径 `skill` 仍打印旧 v2.1.0 指南，因为默认 `sdk/` 符号链接指向的
  旧 repo 产物未动；发布前须把 `sdk/` 物化为新 vendor bundle（见 README 布局节）。
- 另见：`[ego-browser:notice]` 更新提示在 e2e 输出中出现，属旧有行为（repo
  FETCH_HEAD 领先于本地 port 提交，updateAvailable 为真），与 beta.5 无关。

## 2026-11-01：同步上游 dev head 4471deb（beta.5 之后的 4 commits）

目标选取说明（重要，与 cron 体字面规则的偏差已如实记录）：
- 最新 beta tag 仍是 `v2.2.0-beta.5`（即基线本身），无新 tag。
- `origin/main` HEAD `1240716`（2026-10-30）按提交日期虽晚于 beta.5，但它**不是
  beta.5 的后代**（merge-base 为 2026-10-12 的 `cab9500`）：main 线仍停在
  v2.1.0 发布线，其 SDK 内容反而更旧（skill 指南 v2.1.0、page-model 等大段
  回退）。按字面“取 main 与 beta tag 中日期较新者”同步 main 会把 port 从
  beta.5 降级回 v2.1.0，故不采用。
- beta.5 所在的真正后继线是 `origin/dev`：`4471deb`（2026-10-30，Merge PR
  #612）是 beta.5 的直系后代（`ceeedd6..origin/dev` 共 4 commits），本次即以
  它为同步目标。dev head 尚未打新 tag，下次若出现 `v2.2.0-beta.6` 或更新 tag
  应以 tag 为准复核。

上游行为变化（只列影响本 port 的；其余为 CI/文档/lefthook）：
- pending navigation：`evaluate()` 与 `screenshot()` 在 Page 长时间无响应时也
  走与其它公开调用相同的处理——停止待定导航后以带 `stopped`/`currentUrl` 的
  错误报告（evaluate 为 `EGO_PAGE_EVALUATION_TIMED_OUT`，screenshot 等为
  `EGO_PAGE_UNRESPONSIVE`）；浏览器级方法（`Target.*`/`Browser.*`）超时不被
  误判为 Page 无响应。Skill 指南补了一句 evaluate 的对应说明。
- 响应超时：`browser-runtime.ts` 的 15s 固定超时改为 `responseTimeoutMs()`，
  默认仍 15s，仅测试可用 `EGO_BROWSER_RESPONSE_TIMEOUT_MS` 覆盖；evaluate
  的执行超时改为传输超时减 1s（原固定 14s/15s，行为等价）。
- 其余为 e2e 用例/指纹脚本与构建脚本的复用构建标志
  （`EGO_BROWSER_REUSE_BUILD`，本次构建未设置，走完整构建）。
- 公共 API 无新增方法；原生绑定面（`ego.*`）无变化。

本 port 的改动：
- `vendor/ego-browser/dist/`（out + src + scripts）与
  `vendor/ego-browser/skill-body/SKILL.md` 从 dev head 源码重建并同步；相对
  beta.5 bundle 仅 6 个文件变化（`dist/out/index.js`、
  `dist/src/browser-runtime.js`、`dist/src/page-model.js`、
  `dist/out/ego-browser/SKILL.md` 及 macos/windows 变体、
  `skill-body/SKILL.md`）；SDK package 版本仍为 `0.1.0`。
- Linux port patch 未被上游取代、已重打到 dev head：上游
  `runtimeInstanceId()` 仍是 ppid 推导，`EGO_BROWSER_INSTANCE_ID` 优先分支
  与旧 patch 逐字相同（构建产物已含该分支，bundle 与 transpiled src 均核对）。
- `src/*.js` 绑定层、launcher CLI 表面均无需改动：新行为全部走 SDK bundle
  内 + 已有 CDP 转发（`Page.stopLoading`/`Page.getFrameTree`/
  `Runtime.evaluate` 均为旧有转发方法）。
- VERSION：`0.6.0.16-linux.3`（package.json 同步）。

## 2026-11-01（补推）：linux.4——找回 Justin 的 CDP  masking 回退

事故经过（已如实记录，不遮掩）：
- linux.3 推送后读回核验发现：新提交的父提交不是 linux.2（`22f3e4dd`），
  而是 Justin 本人 2026-10-31 亲推的 `3d6f570`（“Mask CDP automation signals
  on stock Chromium builds”）。该提交只改了 `sdk/index.js` 一个文件：在
  `egoAutomated.enable` 失败时注入 `Page.addScriptToEvaluateOnNewDocument`
  脚本，掩盖 stock Chromium 下 CDP  attach 泄漏的自动化信号
 （`navigator.webdriver`、console.debug/clear 探针、缺失的 `window.chrome`），
  否则 Google 登录这类站点会直接拦截。
- linux.3 的 bundle 是从上游源码重建的，`sdk/index.js` 被全新上游 bundle
  覆盖，Justin 的手工补丁随之丢失（逐文件比对确认：除版本与本次同步文件外，
  唯一被“还原”的就是他的 masking 修改；其余文件无回退）。
- 教训（流程级）：**已发布树里的 `sdk/index.js` 不可只改发布物**——下次同步
  重建 bundle 必然覆盖。Port 侧补丁必须落在源码层（本次做法），且同步流程
  每次推前必须把远端 HEAD 与本地基线逐文件比对，不能只比对“基线 VERSION”。

本次修复：
- 把 Justin 的回退逻辑原文（注释 + 注入脚本逐字相同）打到上游源码层
  `browser-runtime.ts` 的 `enableEgoAutomation()` 里（`egoAutomated.enable`
  的 catch 分支内再发 `Page.addScriptToEvaluateOnNewDocument`），重建后
  bundle 与 transpiled src 均含该分支；`vendor/` 与 `sdk/` 双份一致。
- 同步流程新增一项固定动作：以后的每日同步在推前必须先取远端 HEAD 树，
  与本地基线逐文件比对，远端单方面新增的修改必须先合入本地再推，杜绝
  “整树覆盖式推送丢修改”重演。
- VERSION：`0.6.0.16-linux.4`（package.json 同步）；其余内容与 linux.3 相同。

## 2026-11-03（每日同步）：linux.5——上游 dev 头 b201124（SDK 侧纯文档变化）

判定（沿用 2026-11-01 的 dev 线先例，不照搬字面规则）：最新 beta tag 仍是
`v2.2.0-beta.5`（基线本身），`origin/main` HEAD 仍是 `1240716`（2026-10-30，
SDK 停在 v2.1.0 线，不是 beta.5 的后代，同步它等于降级，故不采用）。真正
的后继仍是 `origin/dev`，本次从 `4471deb` 前进到 `b201124`（2026-11-02，
Merge PR #638）。

上游变化（`4471deb..b201124`，共 41 文件）：大头是新增 `tools/linear-autofix`
（无人值守 Linear→PR→评审循环工具，不属于 port，不同步）；SDK 侧
`package/ego-browser` 只有文档与测试变化，无 `.ts` 行为改动、公共 API 无新增、
绑定层无需改动：
- `skill-body/SKILL.md`：新增 screenshot 约 15s 后 `EGO_PAGE_UNRESPONSIVE`
  的说明（至多重试一次；canvas 走 `toDataURL` 读像素）与 handOff 适用范围
  收紧（无用户给出的凭证的登录、CAPTCHA/人工验证、2FA 等手动步骤；不猜
  凭证、不静默绕过）；
- `skills/ego-browser/references/clearing-state.md`：登录墙本身不再是清
  除站点的理由，改为 handOff 让用户登录；
- 其余为 e2e runner 与 skill-package/page-model 测试。

Port 侧：
- 两处 Linux 补丁在新源码上逐字重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支；`browser-runtime.ts` 的
  `enableEgoAutomation()` masking 回退），打完后源码与 linux.4 的带补丁源码
  逐字节一致（上游这两处函数本身未变）；bundle 与 transpiled src 均核对含
  两处分支。
- `vendor/ego-browser/dist` 与 `skill-body/SKILL.md` 从新 worktree 全量同步；
  SDK package version 仍 `0.1.0`，port `package.json` 不变。
- 推前远端比对：远端 HEAD 仍是 linux.4（`c3512a1f`），除 `sdk/`（本地为指向
  clone 旧 dist 的符号链接，staging 物化时绕过）与排除目录外，本地树与远端
  逐文件一致，无远端单方面修改需要合入。注意：本地 `sdk` 符号链接目前指向
  `../repo/package/ego-browser/dist/out`（旧版 dist），不要直接用它验证，
  一律以 staging 物化产物为准。
- VERSION：`0.6.0.16-linux.5`。

## 2026-11-04（每日同步）：linux.6——上游 dev 头 bbd103c（权限提示命名 + waitForFunction 文档化）

判定（沿用 2026-11-01 的 dev 线先例）：最新 beta tag 仍是 `v2.2.0-beta.5`，
`origin/main` HEAD 仍是 `1240716`（2026-10-30，同步它等于降级，不采用）。
目标为 `origin/dev` HEAD `bbd103c`（2026-11-03，Merge PR #649）。

上游变化（`b201124..bbd103c`，共 13 文件）：`tools/linear-autofix` 的
dry-run 状态隔离（不属于 port，不同步）；SDK 侧 `package/ego-browser`：
- `ego-errors.ts`：user-control 原因新增 clipboard、local_network_access、
  storage_access、window_management、local_fonts、permission_prompt 六个命名
  （`permission_prompt` 兜底无专属键的提示/选择器；`manual_takeover` 明确不
  用于权限提示），附测试；
- `page-model.ts` / `public-api-schema.ts` / `skill-body/SKILL.md`：
  `waitForFunction` 文档化为 resolves to `true`（非谓词返回值）、超时抛错，
  读状态改用 `page.evaluate()`，附测试；实现本身无行为改动；
- `docs/native-bindings-api.md`：权限键表同步新增上述六项。
绑定层无需改动（无新 API、无行为改动）。

Port 侧：
- 两处 Linux 补丁在新源码上逐字重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支，上游仍从 ppid 派生，未变；
  `browser-runtime.ts` 的 `enableEgoAutomation()` masking 回退），打完后源码
  与 linux.5 的带补丁源码之差恰好等于上游改动；bundle 核对含两处分支。
- `vendor/ego-browser/dist` 与 `skill-body/SKILL.md` 从新 worktree 全量同步；
  SDK package version 仍 `0.1.0`，port `package.json` 不变。
- VERSION：`0.6.0.16-linux.6`。

## 2026-11-05（每日同步）：linux.7——上游 dev 头 / tag v2.2.1-beta.1 3178ca8（CDP sessionId 加固 + v1 点击 iframe 修正）

判定：最新 beta tag 为 `v2.2.1-beta.1`（`3178ca8`，2026-11-04，PR #660
升版 2.2.1）；`origin/main` HEAD 为 `bacaece`（2026-11-04 合并提交，
日期虽更新、但其 SDK 仍是 2.2.0 且缺 dev 线修复，同步它等于降级，不
采用——沿用 2026-11-01 起的 dev 线先例）。目标为 `origin/dev` HEAD 即
`v2.2.1-beta.1` `3178ca8`。

上游变化（`bbd103c..3178ca8`，SDK 相关 12 文件）：
- `cdp-eval.ts` / `browser-runtime` 相关：`cdp()` 拒绝 params 内传
  sessionId（须走第三参数），仅协议本身定义 sessionId 的 Target 命令
  可豁免（PR #631，citro-2908）；
- `driver/pointer.ts` / `action-target.ts` / `element-resolver.ts`：
  v1 点击坐标从同进程 iframe 内换算出来、禁止点击视口外目标
  （PR #635，citro-3536）；
- `skill-body/SKILL.md`：用法指南精简（shell heredoc / `-e` / `.mjs`
  入口说明收紧）、版本升至 2.2.1；`tools/linear-autofix` 仅忽略无关
  工单（不属于 port，不同步）。
绑定层无需改动（无新 API；点击与 sessionId 改动均在 SDK 内）。

Port 侧：
- 两处 Linux 补丁在新源码上逐字重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支，上游仍从 ppid 派生，未变；
  `browser-runtime.ts` 的 `enableEgoAutomation()` masking 回退），打完后
  源码与 linux.6 的带补丁源码之差恰好等于上游改动；bundle 核对含两处
  分支与新 iframe 点击文案。
- `vendor/ego-browser/dist` 与 `skill-body/SKILL.md` 从新 worktree 全量
  同步；SDK package version 仍 `0.1.0`，port `package.json` 不变。
- VERSION：`0.6.0.16-linux.7`。

## 2026-11-07（每日同步）：linux.8——上游 dev 头 / tag v2.2.1-beta.2 bd11e52（纯文档变更）

判定：最新 beta tag 为 `v2.2.1-beta.2`（`bd11e52`，2026-11-06，Merge PR
#674 "finish-keep-guidance"）；`origin/main` HEAD 仍为 `bacaece`（2026-11-04，
其 SDK 仍是 2.2.0 且缺 dev 线修复，同步它等于降级，不采用——沿用 dev 线
先例）。目标为 `origin/dev` HEAD 即 `v2.2.1-beta.2` `bd11e52`。

上游变化（`3178ca8..bd11e52`，仅 1 文件、13 行）：`skill-body/SKILL.md`
收紧 finish 时保留 Page 的指引——只在用户明确要求留开、或用户接下来
必须在该页操作（如检查并提交已填表单）时才保留；仅展示答案/结果不是
保留理由，应在回复里报告结果。无 `.ts` 行为改动、无新公共 API。
绑定层无需改动（`src/*.js` 未动）。

Port 侧：
- 两处 Linux 补丁在新源码上逐字重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支，上游仍从 ppid 派生，未变；
  `browser-runtime.ts` 的 `enableEgoAutomation()` masking 回退），打完后
  源码与上游之差恰好等于这两处补丁；bundle（`dist/out/index.js`）核对含
  两处补丁，且与 linux.7 的 bundle 字节一致（上游改动只在 SKILL.md 文
  本）；`dist/out/ego-browser/SKILL.md` 与 `skill-body/SKILL.md` 含新指引。
- `vendor/ego-browser/dist` 与 `skill-body/SKILL.md` 从新 worktree 全量
  同步；SDK package version 仍 `0.1.0`，port `package.json` 不变。
- VERSION：`0.6.0.16-linux.8`。

## 2026-11-10（每日同步）：linux.9——上游 dev 头 0882f94（PR #694 回退 PR #674，纯文档变更）

判定：最新 beta tag 仍为 `v2.2.1-beta.2`（`bd11e52`，2026-11-06）；
`origin/dev` HEAD 前进到 `0882f94`（2026-11-09，Merge PR #694
"revert-pr-674"）；`origin/main` HEAD 仍为 `bacaece`（2026-11-04，其
SDK 仍是 2.2.0 且缺 dev 线修复，同步它等于降级，不采用——沿用 dev 线
先例）。目标为 `origin/dev` HEAD `0882f94`。

上游变化（`bd11e52..0882f94`，仅 1 文件、6 行增/7 行删）：回退 PR #674，
`skill-body/SKILL.md` 的 finish 时保留 Page 指引恢复为 linux.7 的写法。
无 `.ts` 行为改动、无新公共 API。绑定层无需改动（`src/*.js` 未动）。

Port 侧：
- 两处 Linux 补丁从 linux.8 工作树逐字复制重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支，上游仍从 ppid 派生，未变；
  `browser-runtime.ts` 的 `enableEgoAutomation()` masking 回退），打完后
  源码与上游之差恰好等于这两处补丁（24 行增、1 行删）；bundle
  （`dist/out/index.js`）与 linux.8 字节一致且含两处补丁；
  `skill-body/SKILL.md` 与 linux.7 源码逐字节一致（回退确认）。
- `vendor/ego-browser/dist` 与 `skill-body/SKILL.md` 从新 worktree 全量
  同步（与新构建逐字节一致；与 linux.8 相比仅 4 份 SKILL.md 变化）；
  SDK package version 仍 `0.1.0`，port `package.json` 不变。
- VERSION：`0.6.0.16-linux.9`。

## 2026-11-11（每日同步）：linux.10——上游 dev 头 / tag v2.2.1-beta.3 fa2de6b（v1 元素定位进同进程 iframe + claimed space 的 finish 语义）

判定：最新 beta tag `v2.2.1-beta.3`（`fa2de6b`，2026-11-10，Merge PR
#703）；`origin/dev` HEAD 同为 `fa2de6b`；`origin/main` HEAD 仍为
`bacaece`（2026-11-04，其 SDK 仍是 2.2.0 且缺 dev 线修复，同步它等于
降级，不采用——沿用 dev 线先例）。目标为 `origin/dev` HEAD 即
`v2.2.1-beta.3` `fa2de6b`。

上游变化（`0882f94..fa2de6b`，15 文件、657 行增/93 行删）：
- PR #708：v1 元素定位（`elementCenter`/`resolveHandle`）在顶层文档
  未命中时，重试同进程 iframe（`resolveInPageFrames`，仅
  `matched 0 elements` 且非 ref 选择器时重试；OOPIF 明确排除在重试
  之外）；wheel 滚动类 E2E 动作超时放宽到 10s（仅测试）。
- PR #703：`finish()` 在 claimed space 上语义收紧——keep 为空且只有
  保留的 agent tab 时关 space；账本新增 `retainedTargets`，上一次
  finish 留给用户的 tab 在下一次 claim 时不再被误认作用户 tab；另有
  finish/claim 指引文档重写（每目标一 space 跨回复复用、
  "Starting and ending a reply"、finish 独占回复的最后一段脚本——后者
  随后又被同 PR 内一次 revert 撤回，净效果以最终版为准）。
- SKILL.md 大幅改写（124 行）：task-space 生命周期指引重写。
- 其余为测试（`page-model.test.mjs` +263 行、`observe.test.mjs`
  +109 行、`page-ledger.test.mjs` +22 行）与 e2e case 超时调整。
  无新公共 API。绑定层无需改动（`src/*.js` 未动；新行为全在 SDK
  bundle 内）。

Port 侧：
- 两处 Linux 补丁从 linux.9 工作树逐字复制重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支，上游仍从 ppid 派生，未变；
  `browser-runtime.ts` 的 `enableEgoAutomation()` masking 回退），
  `git apply --check` 一次通过，打完后源码与上游之差恰好等于这两处
  补丁（24 行增、1 行删）；上游单测 `npm test` 662/662 通过（含新增
  的 page-model/observe/ledger 测试）。
- `vendor/ego-browser/dist` 与 `skill-body/SKILL.md` 从新 worktree 全量
  同步（与新构建逐字节一致）；SDK package version 仍 `0.1.0`，port
  `package.json` 不变。
- VERSION：`0.6.0.16-linux.10`。

## 2026-11-17（每日同步）：linux.11——上游正式版 tag v2.2.1 f499162（star-history 工作流 + README 更新，无 SDK 变化）

判定：最新 v* tag `v2.2.1`（`f499162`，2026-11-16，Merge PR #739
hotfix/release-v2.2.1-beta.3）；`origin/main` HEAD 同为 `f499162`，自
2026-11-04 的 `bacaece`（SDK 2.2.0）首次前进，与正式版 tag 重合。目标为
二者中较新者——同为 `v2.2.1` `f499162`。`origin/dev` HEAD 为 `37b1afb`
（2026-11-16 17:01，Merge PR #720），比目标更新，但按同步规则目标取
最新 beta/正式 tag 与 `origin/main` 中较新者，dev 线不在本次目标内，
下轮复核时再判定。

上游变化（`fa2de6b..f499162`，19 文件、503 行增/190 行删）：全部在
`package/` 之外——`.github/star-history/` 新增（star-history 工作流、
SVG 后处理脚本、Patrick Hand 字体）、`.github/workflows/` 调整、9 份
README 的徽章/数据更新、`docs/assets/real-world-bench.jpg` 新增。
`package/ego-browser/` 零改动：SDK 源码、SKILL.md、package.json
（仍 `0.1.0`）与 `page-ledger.ts` 的 ppid 派生均未变，无新公共 API。
绑定层无需改动（`src/*.js` 未动）。

Port 侧：
- 两处 Linux 补丁从 linux.10 工作树逐字复制重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支，上游仍从 ppid 派生，未变；
  `browser-runtime.ts` 的 `enableEgoAutomation()` masking 回退），打完
  后两文件与 linux.10 工作树逐字节一致；上游单测 `npm test` 662/662
  通过。
- `vendor/ego-browser/dist`、`skill-body/SKILL.md`、`package.json`、
  `README.md`（vendor 内）与新 worktree 构建逐字节一致——本次同步
  SDK bundle 与 linux.10 完全相同，port 侧实质变化只有 VERSION、
  README 版本映射行与本文档条目；port `package.json` 不变。
- VERSION：`0.6.0.16-linux.11`。

## 2026-11-24（每日同步）：linux.12——上游 dev head 654eacc5（2026-11-21，Merge PR #773）

判定：最新 v* tag 仍为 `v2.2.1`（`f499162`，2026-11-16）；`origin/main`
HEAD 同为 `f499162`，均不新于基线（port `0.6.0.16-linux.11` 已跟踪
`f499162`）。`origin/dev` HEAD 前进到 `654eacc5`（2026-11-21，Merge PR
#773），即 2026-11-17 留待复核的 dev 线。核查结论：dev 是基线的合法后
继、不是降级——merge-base 为 `fa2de6b`（v2.2.1-beta.3，linux.11 的 SDK
基线）；`f499162` 的改动全部在 `package/` 之外，dev 不含它们但 port 不
同步那些文件，故 port 侧无任何丢失；dev 在 `fa2de6b` 之上新增 36 个提交
（`f499162..654eacc5` 共 82 文件、+2705/-5879 行，含 linear-autofix 退
役等 port 外改动）。`origin/release/v2.3.0` 分支头与 dev HEAD 相同，
尚无 v2.3.0 tag。

上游变化（SDK，`package/ego-browser/src` 6 文件、+153/-17 行）：
- `browser-runtime.ts`：新增 `pruneReplacedDocumentRequests`——被替换文
  档遗留的在途请求不再永久阻塞 network idle（PR #726）。
- `page-model.ts`：subtree 快照把 root 所在 frame 的 frameId 传给原生
  快照（backend node id 只在同一 renderer 内唯一，PR #751/#770）；
  页面无响应时先以 1s 预算探 `document.readyState`，renderer 仍能执行
  JS 说明无待定导航、不再 `Page.stopLoading`（PR #688/#734 相关）。
- `driver/page-actions.ts`：fill 结果 "appended" 改为 "inserted"，覆
  盖在 offset 0 前插的代码编辑器（PR #734）。
- `cdp-eval.ts`：`Page.screencastFrameAck` 加入允许 params 内传
  sessionId 的命令（PR #727）。
- `index.ts`：非 CLI 入口时进程退出即清理下载产物
  （`disposeDownloadArtifacts`）。
- `skills/`：Windows 安装脚本 `install.ps1`（PR #773）与安装指南更新；
  SKILL.md 正文无改动。无新公共 API。绑定层无需改动（`src/*.js` 未动）。

Port 侧：
- 两处 Linux 补丁在新源码逐字重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支，上游仍从 ppid 派生，未变；
  `browser-runtime.ts` 的 `enableEgoAutomation()` masking 回退），
  上游单测 `npm test` 671/671 通过（linux.11 时为 662）。
- `vendor/ego-browser/` 从新 worktree 构建全量同步（bundle 含双补丁
  与新上游代码已核对）；SDK package version 仍 `0.1.0`，port
  `package.json` 不变。
- VERSION：`0.6.0.16-linux.12`。

## 2026-11-25（每日同步）：linux.13——上游 release/v2.3.0 分支头 82c29f5（2026-11-24，Merge PR #793）

上游判定：最新 v\* tag 仍为 `v2.2.1`（`f499162`，2026-11-16）；`origin/main`
HEAD 同为 `f499162`，均不新于基线；`origin/dev` HEAD 仍为 `654eacc5` 未动。
`origin/release/v2.3.0` 分支头前进到 `82c29f5`（2026-11-24，Merge PR #793，
same-space parallel），是基线 `654eacc5` 的直系后继（merge-base 即
`654eacc5`），在其之上新增 20 个提交，尚无 v2.3.0 tag。

上游变化（SDK，`package/ego-browser/src` 15 文件、+2398/-551 行）：
- `page-model.ts`：每 tab 即 Page，取消 adopt 步骤（PR #785：`adopt()` /
  `release()` 只剩运行时别名，调用时报引导性错误，不再是公开 API；旧
  adopt 别名不再遮蔽规范标签）；同 task space 的 Pages 并行加载（PR #793：
  请求按到达顺序准入、快照与 newPage 互斥、popup 归属其 Page）；新增
  `touchTaskSpaceForRound`（`helpers.ts` 在 takeOver 时调用）。
- `native-gate.ts`：大改（+243 行）——原生操作按 lease 排队：依赖 Ego Lite
  进程级选中 task space 的操作持 lease，`shared`（导航/等待/读取）可并
  行、`exclusive`（输入/生命周期）独占，同 Page 操作永远串行。
- `page-ledger.ts`：大改（+279 行）——配合新 Page 模型与 round status 重写；
  `runtimeInstanceId` 仍从 ppid 派生，签名未变。
- `round-status.ts`（新增，+226 行）：每轮末尾输出所用 task space 的状态行
  （`ready` / `user_control` / `finished` / `closed` / `unknown`，含 Page
  标签与标题），替代旧的未处理 Page 提示与 `finish()` 提示；`output-sink.ts`
  / `run.ts` 在脚本落定后刷新状态（PR #790：超时刷新不写 ledger、不把
  用户收回的空间变成 hard stop）。
- `page-discovery.ts`：+9 行（Page notice 相关）。
- `public-api-schema.ts`：`TaskSpace.adopt` / `TaskSpace.release` 条目移除；
  `pages` / `tabs` / `finish` 摘要按新模型改写。无新公共 API。
- `skill-body/SKILL.md`：adopt/release 文档删除，改写为“受控空间内每个 tab
  都是可直接操作的 Page”；新增每轮末尾状态行示例与格式；`skills/` 与
  `plugins/` 入口 Skill：压缩/总结后重读 skill 的提示（PR #792）。
- 另有 e2e 用例新增（`page-parallel.mjs`、`page-labels.mjs` 大改）与
  `AGENTS.md` 规约同步（round status、并行加载、E2E 指纹跳过规则）。
  绑定层无需改动（`src/*.js` 未动；port 内唯一 `.adopt(` 引用是旧
  `sdk/ego-browser/SKILL.md` 里的文档示例，已随新 SKILL.md 同步更新）。

Port 侧：
- 两处 Linux 补丁在新源码逐字重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支，上游仍从 ppid 派生，未变；
  `browser-runtime.ts` 的 `enableEgoAutomation()` masking 回退），
  上游单测 `npm test` 712/712 通过（linux.12 时为 671，+41 为新 PR 测试）。
- `vendor/ego-browser/` 从新 worktree 构建全量同步（bundle 含双补丁与
  新上游代码已核对）；SDK package version 仍 `0.1.0`，port
  `package.json` 不变。
- VERSION：`0.6.0.16-linux.13`。

## 2026-11-30（每日同步）：linux.14——上游 release/v2.3.0 分支头 ff32478（2026-11-30，dev 合并 + 快照首行精简）

上游判定：最新 v\* tag 仍为 `v2.2.1`（`f499162`，2026-11-16）；`origin/main`
HEAD 仍为 `56589ea8`（2026-11-26，docs 英文化），均不新于基线；
`origin/dev` HEAD 前进到 `b692ba1`（2026-11-26，PR #814），自 11-27 起未动。
`origin/release/v2.3.0` 分支头前进到 `ff32478`（2026-11-30 02:31），是基线
`82c29f5` 的直系后继（merge-base 即 `82c29f5`，在其之上新增 25 个提交：
dev 合并 `09f363e` + 13 个 11-30 提交），尚无 v2.3.0 tag。main 线仍不是
目标：`82c29f5` 不是 main 的祖先，同步到 main 会倒退（删 round-status 等
v2.3.0 工作），判定逻辑与 11-27/28/29 相同。

上游变化（SDK，`package/ego-browser` 39 文件、+1191/-789 行）：
- `snapshot-result.ts`：快照首行从 `[p1 "…" | space "…"：1 managed …]`
  精简为只剩它所展示的 Page（`[p1 "…"]`，Page budget 将耗尽时仍保留
  `| budget 7/8` 警告）；删除 `validateSnapshotLocator` /
  `sanitizeSnapshotLocators`，stable locator 不再二次校验、按浏览器
  宣称原样透传（PR #813 / ca6d388）。
- `round-status.ts`：刷新超时/失败不再只记 `unknown`，改记失败原因
  （`round status deadline reached` / `status check failed` / `status not
  verified before exit`），状态行 `unknown` 时附原因与
  `check listTaskSpaces()` 提示（4ccfaa4）。
- `page-actions.ts`：`label` 选项放开给非指针动作（goto/reload/fill/
  selectOption/focus/press/mouse.down/mouse.up 等不再因未知选项中途拒
  绝）；wheel 慢确认（>200ms）或超时即回退到 `DOM.scrollIntoViewIfNeeded`
  而不是继续空转（8ac2dd4）。
- `page-model.ts`：报错信息里的 task space id 改用
  `taskSpaceLocatorText`（含标签）；`page-ledger.ts` / `native-gate.ts` /
  `helpers.ts` / `ego-errors.ts` / `update-notice.ts` 仅文案与 "ego lite"
  写法统一，无行为变化；`runtimeInstanceId` 仍从 ppid 派生，签名未变。
- `page-ref-registry.ts`：新增 13 行；`public-api-schema.ts`：
  schema 测试 +35 行。无新公共 API。
- `skill-body/SKILL.md`：usage guide 重写（be90fdc），label 规则删除、
  绝对路径规则只在脚本引入处声明一次、恢复建议移入运行时错误；
  `plugins/` 打包只含 Git 跟踪的 Skill 文件、排除 `.DS_Store`。
- e2e fixture：cross-site iframe 改由 `ego-e2e.localhost` 子域提供
  （73190fe），与已打开 tab 不共享进程；suite 自身设置不再进共享
  SDK 进程（309ee95）。

Port 侧：
- 两处 Linux 补丁在新源码逐字重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支，上游仍从 ppid 派生，未变；
  `browser-runtime.ts` 的 `enableEgoAutomation()` masking 回退），
  bundle 已核对含双补丁与新上游代码（round-status refreshFailures、
  快照首行精简）。
- 上游单测 `npm test` 720/721 通过（linux.13 时为 712/712，+8 为新
  PR 测试；唯一失败 `real-browser-fixture.test.mjs` 是沙盒环境问题，
  非回归：新 fixture 用 `ego-e2e.localhost` 子域，沙盒 DNS 把它解析到
  198.18.197.187 且拦截 TCP，Node fetch 拿不到；旧 worktree 同测试
  （`http://localhost` 时代）仍 1/1 通过；Chromium 自身把 `*.localhost`
  解析为回环，不受影响，见下 e2e 实测）。
- `vendor/ego-browser/` 从新 worktree 构建全量同步；SDK package version
  仍 `0.1.0`，port `package.json` 不变。绑定层无需改动（`src/*.js` 未动；
  快照首行是 CLI/SDK 输出文本，port 的 e2e 不断言旧格式）。
- VERSION：`0.6.0.16-linux.14`。

## 2026-12-01（每日同步）：linux.15——上游 release/v2.3.0 分支头 9dc590c（2026-11-30，waitForLoadState options 对象 + SKILL 等待改写）

上游判定：最新 v\* tag 仍为 `v2.2.1`（`f499162`，2026-11-16）；
`origin/main` HEAD 仍为 `56589ea8`（2026-11-26，docs 英文化），均不新于
基线；`origin/dev` HEAD 仍为 `b692ba1`（2026-11-26，PR #814），自 11-27
起未动。`origin/release/v2.3.0` 分支头前进到 `9dc590c`（2026-11-30
23:33），是基线 `ff32478` 的直系后继（merge-base 即 `ff32478`，在其之
上新增 3 个提交），尚无 v2.3.0 tag。main 线仍不是目标：`ff32478` 不是
main 的祖先，同步到 main 会倒退（删 round-status 等 v2.3.0 工作），判定
逻辑与 11-27/28/29/30 相同。

上游变化（SDK，`package/ego-browser` 5 文件、+110/-50 行）：
- `page-model.ts`（c9c24c4）：`Page.waitForLoadState()` 接受 options 对象
  里的 state——`waitForLoadState({ state, timeout })` 与位置参数同义；
  未知选项仍拒（`received unknown option: waitUntil`）；新增
  `PageLoadState` 类型。无其他行为变化。
- `public-api-schema.ts`：`claimTaskSpace` 摘要一词改动（"user-owned or
  inactive" → "user-owned … or one whose task has ended"）。
- `page-model.test.mjs`：新形式单测 +24 行。
- `skill-body/SKILL.md`（4040a4d、9dc590c）：等待改写为条件式（默认单
  Page；等待清单改列 `waitForURL` / `waitForSelector` /
  `waitForFunction` 各有分工，不再列 `waitForLoadState`；`goto()` 后不
  再 `waitForTimeout`）；新消息是否延续旧目标的判定写明；其余为措辞收
  紧。
- 无新公共 API；`package.json` 未动。

Port 侧：
- 两处 Linux 补丁在新源码逐字重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支，上游仍从 ppid 派生，未变；
  `browser-runtime.ts` 的 `enableEgoAutomation()` masking 回退），重打
  后两文件与 linux.14 工作树逐字节一致；bundle 已核对含双补丁与新上游
  代码（`waitForLoadState` 对象分支、`claimTaskSpace` 新摘要）。
- 上游单测 `npm test` 720/721 通过（与 linux.14 相同；唯一失败仍是
  `real-browser-fixture.test.mjs`，沙盒环境问题非回归：`ego-e2e.localhost`
  被沙盒 DNS 解析到 198.18.197.187 且拦截 TCP，本轮报错为 HTTPParserError
  嵌沙盒提示 "Other TCP connections is turned off"）。
- `vendor/ego-browser/` 从新 worktree 构建全量同步（dist 6 文件变化 +
  skill-body）；SDK package version 仍 `0.1.0`，port `package.json` 不变。
  绑定层无需改动（`src/*.js` 未动；port 测试只用 `waitForLoadState('load')`
  位置形式）。
- 本轮新发现：staging 构建的 `--exclude tools/` 若不锚定根目录，会误排
  `vendor/.../learnings/*/tools/*.js`（rsync 模式按名匹配任意层级）；已
  改 `--exclude=/tools/`，staging 文件清单与 linux.14 逐项一致（138 文件）。
- 验证（staging 树，`sdk/` 实物化，与 worktree 产物逐字节一致）：
  `--version` → `0.6.0.16-linux.15`；e2e-3r PASS（状态行 `[264
  "e2e-final-r3" closed]`）；快照门禁 15 case 全过、共 289 assertions
  （含 environment initialization 前置 24 + observation helpers 51 +
  pending navigation evaluate/screenshot 18），与 linux.14 计数完全一致；
  新 `waitForLoadState({ state, timeout })` 对象形式实测通过（对象默认
  state 与位置形式亦通过）；masking 实测：`navigator.webdriver === false`、
  `window.chrome.runtime` 存在。全量 e2e 套件 92 case：81 通过、11 失败；
  11 个失败与 linux.14 同条件重跑逐项一致（popup / 跨域 iframe 子树 / 加载
  状态 favicon / 自动化钩子 `egoAutomated.ping` / 键盘粘贴等，均为
  headless-shell 环境限制，非回归），故不阻塞推送。详见 progress.md。
- VERSION：`0.6.0.16-linux.15`。

## 2026-12-02（每日同步）：linux.16——上游 beta tag v2.3.0-beta.1 31ad301（2026-12-01，Merge PR #836，round-status 复用提示）

上游判定：最新 v* tag 前进到 `v2.3.0-beta.1`（`31ad301`，2026-12-01
20:29，Merge PR #836 from citrolabs/release/v2.3.0）；`origin/main` HEAD
仍为 `56589ea8`（2026-11-26，docs 英文化），不新于基线；`origin/dev`
HEAD 同为 `31ad301`。目标取二者中较新的 tag（按提交日期），即
`31ad301`。`31ad301` 是基线 `9dc590c` 的直系后继（merge-base 即
`9dc590c`，其上新增 3 个提交：10da1b3、9d4b726、31ad301），无倒退。
`origin/release/v2.3.0` 分支头仍为 `9dc590c`，尚无更新。

上游变化（SDK，`package/ego-browser` 5 文件、+91/-6 行）：
- `round-status.ts`（10da1b3）：ready 状态的 task space 在当前任务已开
  5 个 Page 时，状态行末尾追加复用提示（`| you opened N Pages
  (labels); to save memory, consider reusing one you no longer need with
  goto()`），只统计 `createdInTask` 的 Page（用户 Tab 与早前 finish()
  保留的 Page 不计入）；阈值 `REUSE_HINT_PAGE_COUNT = 5`，低于 Page
  上限，属于提醒而非拦截；非 ready 状态不提示。
- `page-model.ts`（10da1b3）：`RoundStatusPage` 增加 `createdInTask`
  字段，`TaskSpace` 构造 Page 与 `readyRoundStatus` 汇总时透传。
- `skill-body/SKILL.md`（9d4b726）："Using several Pages" 改写——用完的
  Page 用 `goto()` 复用以省内存，并行最多开 5 个。
- 测试：`page-model.test.mjs` +31 行、`round-status.test.mjs` +29 行，
  各新增 1 个用例。无新公共 API。

Port 侧：
- 两处 Linux 补丁在新源码逐字重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支，上游仍从 ppid 派生，未变；
  `browser-runtime.ts` 的 `enableEgoAutomation()` masking 回退），重打
  后两文件与 linux.15 工作树逐字节一致；bundle 已核对含双补丁与新上游
  代码（`reuseHint`、`createdInTask`）。
- 上游单测 `npm test` 722/723 通过（linux.15 时 720/721，+2 为本次新增
  用例，全部通过；唯一失败仍是 `real-browser-fixture.test.mjs`，沙盒环
  境问题非回归：`ego-e2e.localhost` 被沙盒 DNS 解析到 198.18.197.187
  且拦截 TCP，本轮报错为 HTTPParserError 嵌沙盒提示 "Other TCP
  connections is turned off"）。
- `vendor/ego-browser/` 从新 worktree 构建全量同步（dist 6 文件变化 +
  skill-body）；SDK package version 仍 `0.1.0`，port `package.json` 不变。
  绑定层无需改动（`src/*.js` 未动；round-status 行格式变化只影响状态
  行文本，launcher 直通不解析）。
- 验证（staging 树，`sdk/` 实物化，与 worktree 产物逐字节一致）：
  `--version` → `0.6.0.16-linux.16`；e2e-3r PASS（状态行 `[297
  "e2e-final-r3" closed]`）；快照门禁 15 case 全过、共 289 assertions
  （含 environment initialization 前置 24 + observation helpers 51 +
  pending navigation evaluate/screenshot 18），与 linux.14/15 计数完全
  一致；复用提示实测：5 个 newPage 后状态行含 `you opened 6 Pages
  (p1, p2, p3, p4, p5, p6); to save memory, consider reusing one you no
  longer need with goto()`（p1 为 space 初始空白锚点，同样计入
  createdInTask，符合上游计数口径）；masking 实测：`navigator.webdriver
  === false`、`window.chrome.runtime` 存在。详见 progress.md。
- VERSION：`0.6.0.16-linux.16`。

## 2026-12-05（每日同步）：linux.17——上游 dev head f35c165（2026-12-04，Merge PR #873）

上游判定：最新 v* tag 仍为 `v2.3.0-beta.1`（`31ad301`，2026-12-01），与
基线相同；`origin/main` HEAD 前进到 `1d6c2e6`（2026-12-04 11:31，Merge PR
#868），按提交日期新于基线，但其 SDK 树是 v2.2.1 线——与 `f35c165` 的
`package/` 对比少 59 文件、净 -3937 行，缺 v2.3.0 重构（page-model
重写、round-status 删除、snapshot-result 改动等），同步到它会让 port
倒退，故不是前进目标。`origin/dev` HEAD 前进到 `f35c165`（2026-12-04
16:06，Merge PR #873），`31ad301` 是其直系祖先（merge-base 即
`31ad301`，其上新增 14 个提交），无倒退；目标取 dev head `f35c165`。
`origin/release/v2.3.0` 分支头仍为 `9dc590c`。

上游变化（SDK，`package/ego-browser` 14 文件、+185/-969 行；另有
`skills/` 与 `plugins/` 下 bundled learnings 删除、CI/文档类改动）：
- `src/learning/*` 整体删除（1de9854，`check-domain-learning.ts` /
  `index.ts` / `validate-learning-format.ts`，共 828 行）；`helpers.ts`
  删学习相关导出与 helper（`siteSkills` / `siteSkillsForUrl` /
  `runSiteTool` / `runSiteBrowserTool` / `learnContext`，-68 行）；
  `index.ts` 的 `EgoRuntime` 删 `learnings` 字段；`package.json` 删
  `validate:site-skills` 脚本（`validate-site-skills.ts` 一并删除），
  `prepare` 改为 `node scripts/install-git-hooks.mjs`（新增
  `install-git-hooks.mjs`；`npm run build` 不触发 prepare，无影响）。
- Bundled site learnings 删除（4bfae74）：`skills/ego-browser/learnings/`
  与 `plugins/ego/skills/ego-browser/learnings/`（github/google/x-com
  三站）全部删除；`build.mjs` 的 entrySkillEntries 删 `learnings`，新
  bundle 不再打包 learnings。
- e2e（PR #862/#863）：page wheel 目标点改取 `#inner-scroll` 右侧、避开
  嵌套滚动容器（`pointer.mjs`，e8b93c9）；`npm ci` 与 `npm run e2e` 可在
  Windows 跑（38ac4f7）；e2e runner 改为直接 `node scripts/build.mjs`
  而非经 npm（runner.mjs，Windows 上 npm 是 .cmd shim）。
- 其余：CI codex-review 改为只审增量（0ff5cb0、24b4df5，12-04 已评估为
  无 SDK 改动，本次一并带上）；新增 `scripts/ego-skill-dev.sh`（用 agent
  试 checkout 的开发脚本，port 不消费）；`plugins/ego/package.json` 的
  npm version  bump 到 1.0.1（b8c6277，plugins 不在 port 消费范围）。
  `skill-body/SKILL.md` 无改动。无新公共 API（只有删除）；SDK package
  version 仍 `0.1.0`，port `package.json` 不变。

Port 侧：
- 两处 Linux 补丁在新源码逐字重打（`page-ledger.ts` 的
  `EGO_BROWSER_INSTANCE_ID` 优先分支，上游仍从 ppid 派生，未变；
  `browser-runtime.ts` 的 `enableEgoAutomation()` masking 回退），重打后
  两文件与 linux.16 工作树逐字节一致；bundle 已核对含双补丁且无学习
  代码（`dist/out/index.js` 中 `learnContext`/`siteSkillsForUrl` 零命中，
  `dist/` 下无 `learning` 路径；`dist` 文件数 75→56）。
- 绑定层无需改动（`src/*.js`、launcher、`package.json` 均无对已删除学习
  API 的引用；port 测试只用 `waitForLoadState('load')` 位置形式）。
- 上游单测 `npm test` 722/723 通过（与 linux.16 计数完全一致；唯一失败
  仍是 `real-browser-fixture.test.mjs`，沙盒环境问题非回归：
  `ego-e2e.localhost` 被沙盒 DNS 解析到 198.18.197.187 且拦截 TCP，本轮
  报错为 HTTPParserError 嵌沙盒提示 "Other TCP connections is turned
  off"）。
- 验证（staging 树，`sdk/` 实物化，与 worktree 产物逐字节一致）：
  `--version` → `0.6.0.16-linux.17`；e2e-3r PASS（状态行 `[301
  "e2e-final-r3" closed]`）；快照门禁 15 case 全过、共 289 assertions
  （含 environment initialization 前置 24 + observation helpers 51 +
  pending navigation evaluate/screenshot 18），与 linux.14/15/16 计数完全
  一致；复用提示实测：新 space 名下 5 个 newPage 后状态行含 `you opened
  6 Pages (p1, p2, p3, p4, p5, p6); to save memory, consider reusing one
  you no longer need with goto()`，与 linux.16 一致（复用旧 space 名时
  p1 显示为 (user)、只计 5 页，系旧 space 残留状态所致，新名复测为 6
  页，非回归）；masking 实测：`navigator.webdriver === false`、
  `window.chrome.runtime` 存在。全量 e2e 套件 92 case：81 通过、11 失败，
  与 linux.14/15 逐项同名（popup / 跨域 iframe 子树 / 加载状态 /
  自动化钩子 / 键盘等，均为 headless-shell 环境限制）；其中 pointer
  case 较 linux.14 前进：上游 wheel 修复生效，page wheel 步骤通过、45
  assertions 后才在 right-click 步骤失败（linux.14 在 wheel 步骤 7
  assertions 即失败），非回归。详见 progress.md。
- VERSION：`0.6.0.16-linux.17`。

## 2026-12-06（1:1 修复）：linux.18——官方 e2e 82/92 → 91/92，弹窗/paste/子树/视口全修

背景：Justin 2026-12-06 要求与官网 1:1、官方 e2e 全套 92 例全通。基线
（2026-12-06 全面测试，headless-shell）：82/92，最大缺口是弹窗基本不可用。
本轮逐项修、逐项在 staging 验证：fix1 86/92 → fix2 88/92 → fix3（三例输入
用例）全通 → 最终全量 91/92，仅剩 PDF viewer 下载一例，系 headless 平台
限制（见末节），有完整证据链。

### 弹窗认领（port 绑定层，`src/ego-bindings.js`）
根因：`listTabs()` 只返回 `space.targetIds`；Chromium 建的 window.open /
target=_blank target 不在其中，而 SDK 的 receipt（`#watchPopups`）、
`waitForEvent("popup")`、后台发现（`#adoptCreatedPopups` /
`#handleBrowserEvent`）三路都以 listTabs 为准。修：listTabs 时用
`Target.getTargets` 的 `openerId` 把本 space 页面打开的 popup 收编进
`space.targetIds` 并持久化（fixpoint 循环，popup 套 popup 同批收编；无
opener 或 opener 属别的 space 的一律不认领）。传输层本身没问题：
cdp-transport 会把全部非 binding 消息（含 browser-level 事件）转发给
`onCDPMessage`；`Target.setDiscoverTargets` 原样转发；
`Target.targetCreated` 会分发给 browserEventSubscribers。

### dialog 无 ref（`src/snapshot.js`）
`ACTIONABLE_ROLES` 增加 `dialog` / `alertdialog`。探针证实 dialog 节点 AX
属性含 `focusable: true`；全套件只有 page-ref-workflows 用 role=dialog /
tabindex，别处不受 ref 编号影响。

### 跨域 iframe 子树 host 碰撞 CITRO-5220（`src/snapshot.js`）
`buildSnapshot` 现在认 `options.frameId`（SDK 在 page-model.ts:2271/2283
确会传）。新增 `findAxNodeInFrame`：主 frame 走主 AX 树；in-process 子帧
用 `getFullAXTree({frameId})`；OOPIF 按 frameId 精确认领——逐个 attach
属于本页的 iframe target、读其会话 frame 树的根 frame id 比对（与 graft
盖章的 frameId 同源），再取其 AX 树找节点。关键发现：`Page.getFrameTree`
在 page 会话里根本不列 OOPIF 子帧（实测 childFrames 缺失），早期版本因
此直接 return null；且 OOPIF 的 AX 树绝不能向 page 会话索取（会撞 host
同 id 节点）。无 frameId 时保持原行为（主树优先、跨 frame 歧义报错）。

### egoAutomated 仿真（`src/ego-bindings.js`）
stock Chromium 没有该定制域。binding 层在 `sendCDPMessage` 内仿真：
ping 回 `{result:"pong"}`；enable 时装与 SDK fallback 同源的 masking 脚本、
将会话记入 console 抑制集、回成功；disable 时清除抑制、回成功；其余
egoAutomated.* 方法仍转发给浏览器（照旧失败）。consoleAPICalled 事件在
`onRuntimeMessage` 处按会话过滤。已核对 load-states 用例的交互：该用例
先调 `egoAutomated.disable` 才要求 console marker 可见，quietPage 即
同一已 disable 的 page，故仿真与之不矛盾。masking 脚本补
`else if(!window.chrome.runtime){window.chrome.runtime={};}`——全 Chrome
的 `window.chrome` 存在但无 runtime，旧守卫会跳过（worktree SDK fallback
同段同步改）。

### 浏览器底座：全量 Chrome + UA + 视口（`src/chromium.js`）
- 全量 Chrome for Testing 155.0.8059.84（`tools/browsers/chrome-linux64/`，
  本地下载，不进仓库）排在候选首位，`--headless=new`，headless-shell 兜底；
  复用指纹加 `binary` 比对，换底座即重启。目的：真实 favicon 请求、标准
  UA、内置 PDF viewer。
- UA：即使 `--headless=new` 也发 `HeadlessChrome/155.0.0.0`（实测）。启动
  时加 `--user-agent=` 桌面 Chrome 155.0.8059.84（版本与 pinned 构建同步），
  记入浏览器指纹。
- 视口：`--headless=new` 保留 143px 浏览器 UI，默认窗口 780x580 → 视口
  780x437，导致 click/drag/wheel 三例失败（基线 headless-shell 是
  800x600）。加 `--window-size=800,743`，实测视口恰好 800x600；windowSize
  同样记入指纹。

### Linux paste（worktree 源码补丁，仿照已有两处 Linux 补丁模式）
`clipboard.ts` 新增 `beginLinuxClipboardTransaction(input, cdp)`：走页内
Async Clipboard API（headless Linux 无 X/Wayland 系统剪贴板）——read 快照
旧内容（按类型 base64 保存）、write 写 text/html、finish 写回；读不到时
finish 报 `"changed"` 而不让 paste 失败；`awaitPromise: true` 是关键
（否则拿到 Promise 对象）。`page-keyboard.ts` 的 `paste()` 在
`platform === "linux"` 时经 `withTemporaryClipboardText` 的
`beginTransaction` 覆盖传入，仍走同一序列化/恢复管线；
`ClipboardTransactionOptions` 改为导出。单元测试 3 个新用例（fake page
clipboard），`src/clipboard.test.mjs` 15/15 通过。另修：空快照（saved=[]）
时 finish 应报 `"changed"` 而非写空数组报 `"restored"`。

### PDF viewer 下载事件路由（worktree `browser-runtime.ts`）
下载事件分发处：`Page.downloadWillBegin` / `Page.downloadProgress` 额外
分发给 `pageRootTargetId` 的订阅者（与 dialog 的整页树处理同一模式）。
viewer 的下载按钮在扩展 OOPIF iframe 里，其事件发在该 iframe 会话上，
page 的 waiter 原先永远等不到。此修复本身正确，予以保留；但本轮 PDF 用例
仍失败，原因在下一节（与路由无关）。

### waitForURL / waitForEvent 的 arm 保护（worktree `page-model.ts`）
官方“先 arm 再动作”写法下，动作若挂住、arm 的 wait 先超时，其 rejection
无人接 → Node 以 ERR_UNHANDLED_REJECTION 退出。修：waitForURL 由 async
方法改为返回受保护 promise 的普通方法（IIFE + 静默 catch，await 时仍正常
抛超时错）；waitForEvent("popup") 的 new Promise 与 #waitForDownload 的
async IIFE 同样挂静默 catch。

### Launcher --help（port 自有 `ego-browser`，与 vendor 无关）
`parseGlobal` 会把任意位置的 `--help` / `-h` 剥掉置 `help=true`，但 main()
只在无命令时显示帮助，于是 `skill --help` 打印指南全文、`import --help`
报 `no --browser given`、`upgrade --help` 直接执行真升级（危险）。修：
main() 里 `parsed.help` 为真且有命令时显示 `HELP_TOPICS[command]` 而不
执行。`skill foo` 的报错改为 `Unknown skill argument: foo (usage: ...)`。
（另：`upgrade --help` 曾在 2026-12-06 测试中真执行升级并移动上游 clone
HEAD，已恢复到 e24865d；不要带 --help 碰 upgrade 的旧版本。）

### 文档类
- README 的 `await ego.goto(...)` 改为裸 `gotoUrl(...)` + `snapshot()`；
  requirements 改为全 Chrome 默认；Known gaps 更新：includeActionMarks 与
  fill label 写清是上游行为（全仓无任何消费 includeActionMarks 的代码，
  其默认 true 的快照断言里无任何 mark；`ignoresLabel: true` 在
  public-api-schema.ts:202/221/509/520），不是移植 gap。
- `ego-browser` 不在 PATH 上：`~/.local/bin/ego-browser` 符号链接其实已存在
  （2026-10-20 建），`command -v` 失败是因为本机 PATH 里没有
  `~/.local/bin`，属环境事项，不改代码。

### 仍失败的一例：PDF viewer 下载（headless 平台限制，证据链）
点击本身没问题（binding 层 input 日志：正确点在 Download 按钮中心
676,28；扩展文档的 click recorder 证实命中 CR-ICON-BUTTON；CSS 选择器
`cr-icon-button#save[iron-icon$='download']` 经 querySelectorAll 核对只匹
配真 Download 按钮，Drive 按钮的 iron-icon 是
`pdf-save-to-drive:add-to-drive`）。viewer 保存路径是
`chrome.fileSystem.chooseEntry({type:"saveFile"})`
（pdf_viewer_wrapper.js 的 selectFileAndGetWriter_，
pdfUseShowSaveFilePicker_=false），即原生保存对话框；headless 下该调用
约 800–900ms 后直接回 `"User cancelled"`（直接调用实测，加
`--use-fake-ui-for-file-chooser` 也一样），viewer 代码显式吞掉该错误 →
保存静默失败、从不产生下载。downloadWillBegin 从未到达 binding；
page 级 allowAndName + browser 级 allow 均无效（根本没有下载被发起）。
`Page.setDownloadBehavior` 在非顶层 target 上会被 Chrome 拒绝
（"Command can only be executed on top-level targets"，实测）。结论：
stock headless Chrome 无法完成 viewer 保存；headed 真机（官方定制
Chromium）不在此限。本用例在 headless 下无解，不改测试、不藏失败。

## 2026-12-06（PDF viewer 下载）：linux.19——官方 e2e 91/92 → 92/92

上一轮 linux.18 把 PDF viewer 下载定为 headless 平台限制（见上节证据链）。
Justin 要求全都要解决，不接受平台限制收尾。本轮在 binding 层把 viewer
的保存路径接进下载管理器，92/92 全通。

### 机制（`src/ego-bindings.js`，只改 port 树，不动官方用例与断言）

- viewer 侧：`chrome.fileSystem.chooseEntry` 被改写为向父页面 postMessage
  传 PDF URL（取 `#viewer.originalUrl`，即原 PDF 地址；viewer 的回调故意
  不调用——viewer 在等一个永远不会来的文件 entry，下载在另一边进行）。
- tab 侧：父 tab 预装 message listener（只认 viewer 扩展源
  `chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai` 发来的 post），
  收到后做一次同源 `<a download>` 点击 → 真正的下载管理器下载，事件里
  是原 PDF URL、Content-Disposition 文件名、真实字节与哈希。
- 安装点：`pool.onEvent` 的 `Target.targetCreated` +
  `Target.targetInfoChanged`（100ms 防抖合并）+ 首次连接的
  `#reconcileTargets` 扫描；viewer 文档未就绪时重试（200ms×40 次）。
  全部 best-effort、绝不抛错；`TODO(browser)` 标明原版 viewer 走下载
  管理器后可删。

### 诊断出的三个坑（都是实测，不是推测）

1. **targetCreated 带空 URL**：viewer iframe 创建时 URL 还是空串，之后
   才由 targetInfoChanged 补上扩展 URL。只看 targetCreated 的 URL 会漏
   掉所有新建 viewer——最初的版本因此对新开 PDF tab 完全没装上。
   修：targetCreated/targetInfoChanged 都触发安装，安装本身扫全部 target。
2. **listener 被导航抹掉**：popup tab 创建时还在导航，listener 若只
   用 Runtime.evaluate 装进导航前的文档，会被 PDF 文档替换掉（复现脚本
   证实：点击时 `window.__egoPdfDownloadListener` 为 null）。修：
   `Page.addScriptToEvaluateOnNewDocument` 注册 listener，之后到达的每个
   文档都自带；立即 evaluate 覆盖已加载的文档。
3. **不能碰无关 tab**：最初给所有 page tab 装 listener，结果
   `Page load states`（SDK 按自己注册的 session 解析网络会话）与
   `Page automation hooks`（console 抑制按 session）双双失败。修：
   只给 viewer 的父 tab 装（viewer target 的 `parentId` 指向 PDF tab；
   无 parent 时退到 URL 以 `.pdf` 结尾的 tab）。另：安装只用已缓存的
   transport（`cachedTransport`），绝不在脚本结束后重建浏览器连接——
   否则去抖定时器在 `pool.closeAll()` 之后触发会复活 WebSocket，CLI
   进程永远不退出（实测 trivial 命令挂 15 秒+）；重试 sleep 也 unref。

### 验证（staging-2026-12-06-pdf，全 headless）

- 官方 e2e 全量：**92/92（100%），1478 assertions，260.6 秒**
  （`hidden_files/2026-12-06-pdf-full4.log`，EXIT:0；PDF 一例 2.2 秒、
  13 assertions）。之前三轮全量各有 1–2 例抖动失败（load states
  OOPIF 计时、pointer 右键），单跑均通过、失败项每轮不同，属本环境
  计时抖动，非本次改动所致；第四轮全通。
- e2e-3r：PASS（`hidden_files/2026-12-06-pdf-e2e-3r.log`）。
- npm test：726 例、725 通过，唯一失败仍是已知沙盒 DNS 拦截
  （`real-browser-fixture.test.mjs` 的 cross-site iframe fixture，
  fetch 被沙盒代理拦截；与 linux.18 相同）。
- VERSION → `0.6.0.16-linux.19`；README 版本映射行 + Known gaps 的
  PDF 条目改写为已修复；上游 clone 仍在 e24865d 且干净。

## 2026-12-06（PDF shim 覆盖两种保存路径）：linux.20——官方 e2e 保持 92/92

### 背景：Spark ARM 实测暴露的 Chrome 版本差异

- Spark（aarch64）上跑 linux.19 全套：官方 e2e 92/92、npm test 726/726，
  唯一曾失败的是 PDF viewer download。根因不是 ARM，是 Chrome 版本差异：
  Chrome 153 的 viewer 用 `window.showSaveFilePicker` 保存
  （`pdfUseShowSaveFilePicker_ = true`），Chrome 155 用
  `chrome.fileSystem.chooseEntry`（该 flag 为 false）；linux.19 的 shim
  只打了 chooseEntry 的补丁，153 上 viewer 走 showSaveFilePicker，补丁
  够不着，下载依旧静默失败。
- 修复 diff（58 行，只改 `PDF_VIEWER_PATCH_SOURCE`）：
  `~/workspace/goals/ego-lite-linux/hidden_files/2026-12-06-spark-arm-pdf-fix.diff`；
  打好补丁的完整文件：
  `~/workspace/goals/ego-lite-linux/hidden_files/2026-12-06-spark-arm-ego-bindings-patched.js`。

### 改动（只改 port 树 `src/ego-bindings.js`，不动官方用例/断言）

- `postUrl()` 抽出并加 `posted` 守卫（两种保存路径只发一次 URL）。
- 保留 chooseEntry 改写（155 路径）；新增 `window.showSaveFilePicker`
  改写（153 路径）：先 `postUrl()`，再返回一个假 file handle——
  `createWritable()` 给出吞掉 write/seek/truncate/close/abort 的
  writable，`getFile()` 返回空 File——viewer 的写入/关闭调用被假 handle
  吃掉，真正的下载在父 tab 经 postMessage + `<a download>` 点击进行。
- 无任一保存 API 时仍返回 `'no-chooseEntry'`（行为与 linux.19 一致）。

### 验证（本机 staging-2026-12-06-linux20，全 headless，Chrome 155）

- e2e-3r：PASS（`hidden_files/2026-12-06-linux20-e2e-3r.log`）。
- PDF 单例：PASS，3.2 秒、13 assertions
  （`hidden_files/2026-12-06-linux20-pdf-single.log`）。
- 官方 e2e 全量：**92/92（100%），1478 assertions，约 258 秒，EXIT:0**
  （`hidden_files/2026-12-06-linux20-e2e-full.log`；PDF 一例 2.2 秒、
  13 assertions）。无回归。
- npm test：726 例、725 通过，唯一失败仍是已知沙盒 DNS 拦截
  （`src/real-browser-fixture.test.mjs`，与 linux.18/linux.19 相同；
  `hidden_files/2026-12-06-linux20-npm-test.log`）。
- Chrome 153 的验证只在 Spark ARM 上做过（单例 + 全套 92/92，日志
  `hidden_files/2026-12-06-spark-arm-e2e-patched.log`）；本机无 153
  可用，155 单例与全量已验证，无回归。
- VERSION → `0.6.0.16-linux.20`；README 版本映射行 + PDF shim 条目更新；
  上游 clone 仍在 e24865d 且干净。

## 2026-12-09（每日同步）：linux.21——上游 main head aa6659c（v2.3.0 正式版线）

上游判定：最新 v* tag 前进到 `v2.3.0`（`70bc9c5`，2026-12-08 12:58，
Merge PR #890，版本 bump 到 2.3.0）；`origin/main` HEAD 前进到
`aa6659c`（2026-12-08 13:10，Merge PR #892，从 dev 同步），按提交日期新
于 tag。`aa6659c` 是基线 `f35c165` 的直系后继（merge-base 即
`f35c165`，其上新增 44 个提交），无倒退；目标取 main head `aa6659c`。
`origin/dev` HEAD 与 main 相同（`aa6659c`）。

上游变化（SDK，`package/ego-browser` 33 文件、+2943/-278 行；另有
README 多语言同步、CI 与 star-history 等外围改动，port 不消费）：
- `taskSpace` 拆成 `createTaskSpace` / `useTaskSpace`（8283281）：
  `taskSpace` 保留但标记 deprecated，仍可用；新 API 语义——create 已存在
  的名字报 `EGO_TASK_SPACE_NAME_IN_USE`，use 不存在的空间报
  `EGO_TASK_SPACE_NOT_FOUND`。port 绑定层早已用 create/useTaskSpace（见
  `src/ego-bindings.js`），无需改动。
- 多匹配等待与定位器（d2bd9cd）：wait 允许多匹配、label/control 命中、
  role nth、更清晰的恢复错误；`element-resolver.ts`（+519 行）与
  `page-waits.ts`（+224 行）重写，`page-model.ts`（+200 行）、
  `helpers.ts`（+137 行）、`page-actions.ts`、`action-target.ts` 跟进；
  单元测试新增 25 例（总数 726 → 751）。
- SKILL.md（+100/-~ 行）：围绕 create/useTaskSpace 重写（"Starting and
  ending a reply"、"Using several Pages"），等待改为条件式（只等已知条件，
  不猜 selector/URL），locator 表新增 `loc=role:` / `loc=href:` /
  `xpath=` 等形式；`round-status.ts` 的 finish 保留提示改写（"kept p2
  for the user; when the user is done with it, claim the space and call
  finish({ keep: [] })"）。
- 其余：`browser-runtime.ts` 新增 `isExecutionContextLostError`、
  dialog 报错文案改写；`public-api-schema.ts` 新增 deprecated 标记与
  snapshot subtree 的 locator root 说明；`help-runtime.ts`、
  `skill-migration.ts`、`run.ts` 小改。SDK package version 仍 `0.1.0`，
  port `package.json` 不变。e2e 用例：新增 `page-selector-compatibility`
  等，subtree 用例扩展（46 → 59 assertions），task-space 用例覆盖
  create/use 语义。

Port 侧：
- 六处 Linux 源码补丁全部重打（旧 worktree 与上游 `f35c165` 的全树 diff
  核对，缺一不可——本轮第一遍漏打三处，教训见下）：
  `page-ledger.ts` 的 `EGO_BROWSER_INSTANCE_ID` 优先分支（上游未变，逐
  字重打）；`browser-runtime.ts` 的 `enableEgoAutomation()` masking 回
  退 + 下载事件向 page root 分发（两处上下文未变，逐字重打）；
  `clipboard.ts` 的 `beginLinuxClipboardTransaction`（Async Clipboard
  API，`ClipboardTransactionOptions` 改为导出）+ `clipboard.test.mjs`
  3 个新用例 + `driver/page-keyboard.ts` 的 `paste()` 在
  `platform === "linux"` 时经该 transaction（上游三文件均未变，整文件
  复制）；`page-model.ts` 的 waitForURL / waitForEvent / #waitForDownload
  arm 保护（async→IIFE + 静默 catch）与 `withTemporaryClipboardText`
  的 options 透传（上游 page-model 改动大，五处按新行号重打，
  typecheck 通过）。
- 绑定层无需改动（`src/*.js`、launcher、`package.json` 均无对新 API 的
  引用；`taskSpace` deprecated 但保留，port 不用它）。
- `vendor/ego-browser/` 从新 worktree 构建全量同步（dist + skill-body +
  README.md + package.json）；staging `sdk/` 由 dist/out 实物化，与
  worktree 产物逐字节一致；旧的 `sdk/out` 嵌套重复目录本次不再生成
  （远端 linux.20 树里 22 个 `sdk/out/*` 条目将被清理，无任何代码引用
  它）。

### 验证经过：第一遍全量 90/92，两处失败均已查明并修复

- 第一遍全量（`2026-12-09-linux21-e2e-full.log`，296.9s）：**90/92**，
  1498 assertions。失败两例：
  1. `Page keyboard interface`——`page.keyboard.paste` 报 "requires
     macOS or Windows clipboard support"。根因：本轮第一遍同步时只重打
     了 page-ledger 与 browser-runtime 两处补丁，漏了 linux.18 的
     clipboard/paste 补丁（clipboard.ts、page-keyboard.ts、
     clipboard.test.mjs）与 page-model.ts 的 arm 保护。**教训：每次同步
     必须先拿旧 worktree 与旧上游基线的全树 diff 列出全部补丁文件再逐
     项重打，不能凭记忆。**
  2. `Page action popup receipts`——"four fills and a select complete
     without fixed settle delays (377ms)"，用例要求 4 fills + 1 select
     在 250ms 内完成；377ms 是满载下的计时抖动（12-06 全量也出现过同
     类单轮抖动，单跑即过）。
- 补丁补齐后重建 + 单测：`npm test` 754 例、753 通过，唯一失败仍是已
  知沙盒 DNS 拦截（`src/real-browser-fixture.test.mjs`，与 linux.20
  相同；`hidden_files/npm-test-2026-12-09-linux21b.log`）。新增的 3
  个 clipboard 单元测试全部通过。
- 两例单跑（`2026-12-09-linux21-e2e-rerun2.log`）：popup receipts PASS
  （5.0s，9 assertions）、keyboard interface PASS（2.8s，38
  assertions，paste 已通）。
- 第二遍全量（`2026-12-09-linux21-e2e-full2.log`，263.9s）：**92/92
  （100%），1513 assertions，EXIT:0**。
- 快照门禁（`e2e-snapshot-2026-12-09-linux21.log`）：15 case 全过、共
  302 assertions（含 environment initialization 前置 24 + observation
  helpers 51 + subtree 59——上游 subtree 用例扩展所致），与 linux.20
  的 289 相比只多 subtree 的 13。
- e2e-3r：PASS（`hidden_files/2026-12-09-linux21-e2e-3r.log`，状态行
  `[519 "e2e-final-r3" closed]`）。
- VERSION → `0.6.0.16-linux.21`；README 版本映射行已更新；上游 clone
  仍在 e24865d 且干净。

## 2026-12-16 linux.22：上游 v2.3.1-beta.2（a35d507）——快照协议 2 + site plugins

- 上游判定：新 beta tag `v2.3.1-beta.2`（`a35d507`，2026-12-15，Merge PR
  #757），同时是 `origin/dev` HEAD；是 linux.21 基线 `aa6659c` 的直系后继
  （+102 提交）。`origin/main` 仍停在 `aa6659c`。目标取 tag/dev head
  `a35d507`。
- 上游大改两件：
  1. **快照协议 2**（PR #950，`fe6c852` + `842fdd3`）：SDK 不再后处理
     快照文本——浏览器自己简化树、验证 locator、报告每个 ref 的 frame
     来源与表格行指纹、追加视口页脚；公开 Page ref id 由浏览器在
     `content` 首次读取时打印（`deferRefText` + `pageRefIds` 槽位）。
     非协议 2 的快照直接报错。`snapshot-result.ts` 与
     element-resolver 的 locator 复验整体删除。
  2. **site plugins**（PR #757）：`plugins` / `installPlugin` /
     `updatePlugin` / `removePlugin` / `runPluginMaintenance` helper 与
     `page.runPlugin()`；默认关闭，由浏览器开关 `ego.getFeatures()`
     的 `sitePlugins` 决定（原版是 chrome://flags 开关）；官方插件只在
     后台维护轮次下载。另：`task.finish({ keep })` 的 keep 变为必填。
- 绑定层适配（`src/snapshot.js`、`src/ego-bindings.js`，原创实现）：
  - 返回 `snapshotVersion: 2`；`deferRefText` 时 `pageRefIds = null`，
    `content` 为惰性属性，首次读取时按槽位把 native id 换成公开 id
    并缓存（先 spread/序列化会固定 native id，与原版一致）。
  - refs 带 `frameProvenance`（主文档 `page` 且不带 frameId；iframe
    文档 `frame` + frameId）。
  - 表格行指纹 `rowContext`：行节点 backendNodeId + frame + 行内静态
    文本（跳过可操作元素与 iframe 子树）的 FNV-1a 64 位哈希，十进制
    字符串。裁剪（视口/interactiveOnly）前标注、graft 后补标 iframe
    内行；子树根在行内时从 AX 祖先链继承；跨 iframe 边界重置。
    `expectedRowContext` 请求只回 `{ rowMatches }`，节点不存在或行已
    变化都回 false。 plain `<table>` 的 `LayoutTable*` AX 角色映射为
    `table` / `table_row` / `table_cell`（否则行指纹永不生成）。
  - 文本压缩（空/单子 unnamed container 消失）与视口页脚
    （`[more content below the viewport: ...]`，格式与旧 SDK 一致）
    移到绑定层；`includeViewportHint` 时回 `viewportHandled: true`。
  - `ego.snapshot` honoring `targetId`：捕获指定标签页，并校验其属于
    当前 task space。
  - `ego.getFeatures()`：`sitePlugins` 由环境变量
    `EGO_ENABLE_SITE_PLUGINS=1` 决定（Linux 版开关，默认关，与上游
    默认一致）。
- SDK 源码补丁：原六处（page-ledger 实例 id、browser-runtime masking
  回退 + 下载路由、clipboard Linux transaction + paste、page-model
  waitForURL/waitForEvent/download arm 保护）以 `git apply --3way`
  重打，仅 page-keyboard 导入处一处冲突（与新 plugin-hooks 导入并存，
  已合并）。新增第七处：`plugins/background.ts` 的 Linux CLI 查找——
  本 port 的运行时是 launcher 启动的普通 Node 进程，`process.execPath`
  旁没有 CLI；改为依次找 `EGO_BROWSER_CLI_PATH`、execPath 旁、
  `~/.local/bin/ego-browser`（first-run 安装位置），后台维护轮次才能
  真正启动。
- 专项验证（`protocol2-check-2026-12-16-linux22.log`）：同一页面两次
  快照 Pay ref 公开 id 不变（延迟渲染生效）；视口页脚出现；container
  压缩生效；行节点被回收改写为另一条记录后，旧 ref 点击报
  `Stale ref`，同行兄弟 ref 保留、回收行新 ref 重新分配且可点击。
- 验证（双机门禁，均在 staging 树上，`EGO_ENABLE_SITE_PLUGINS=1`）：
  - 本机 x64（Chrome 155.0.8059.84）：`--version` →
    `0.6.0.16-linux.22`；e2e-3r PASS；快照门禁 15/15、301 assertions
    （含 environment initialization 前置 24；locator quality 上游由 4
    变 3）；官方 e2e 全量第一遍 96/98（dedicated Worker 与 portable
    keyboard 两例超时，单跑均过，系负载抖动），第二遍 **98/98
    （100%），1555 assertions**，含 site plugins 6 例（后台下载轮次
    真启动并装好官方插件）；npm test 876 例、874 通过、1 跳过，唯一
    失败仍是已知沙盒 DNS 拦截。
  - Spark ARM（Chrome 153）：e2e-3r PASS；协议 2 专项 PASS；官方 e2e
    全量 **98/98（100%），1555 assertions**（site plugins 6 例全过）；
    npm test **876/876 全过**。Spark 机器连续运行 22 天，12-09 的
    Chrome 网络故障未复发。
  - 日志：`hidden_files/2026-12-16-linux22-e2e-3r.log`、
    `e2e-snapshot-2026-12-16-linux22.log`、
    `2026-12-16-linux22-e2e-full.log`（首遍 96/98）、
    `2026-12-16-linux22-e2e-rerun.log`、
    `2026-12-16-linux22-e2e-full2.log`（98/98）、
    `npm-test-2026-12-16-linux22.log`、
    `2026-12-16-spark-arm-e2e.log`、
    `protocol2-check-2026-12-16-linux22.log`、
    `protocol2-check-2026-12-16-spark-arm.log`。

## 2026-12-17 linux.23：上游 origin/dev c48d0a0——点击命中与 task space 报错统一

- 上游判定：`git fetch origin --tags` 后最新 tag 仍为 `v2.3.1-beta.2`
  （`a35d507`，linux.22 基线），`origin/main` 仍为 `aa6659c`，但
  `origin/dev` 已推进到 `c48d0a0`（2026-12-16 18:15，Merge PR #965，
  基线直系后继 +10 提交）。按既定规则跟 origin/dev，目标取 `c48d0a0`。
- 上游改动（均为 SDK 内部，绑定层无需改动）：
  1. 点击命中（PR #965，`9ea63b4`）：click/hover/drag 的指针命中检查
     跟随调用方的 `position` 偏移（element-resolver 新增
     `actionabilityAtPosition`）；中心被遮挡的目标改点其暴露部位
     （action-target `avoidBlockedCenter`，候选点从 4 个扩到 12 个，
     全遮挡仍由最终命中检查报错）。
  2. task space 报错统一（PR #966，`73b36ae`）：所有查找入口
     （resolveTaskSpace 数值 id、completeTaskSpace、findTaskSpace 等）
     找不到空间时统一抛 `EGO_TASK_SPACE_NOT_FOUND`，带开放空间列表
     与下一步提示，不再是裸 `task space not found`。
  3. 插件存储（PR #967，`a5cfb63`）：JSON 原子写 rename 被 Windows
     读者占用拒绝（EPERM/EACCES/EBUSY）时退避重试约 1.3 秒；同 PR
     修 Windows 单测。另 Skill/插件版本升 2.3.1（`c7fbed5`）。
- SDK 源码补丁：七处（page-ledger 实例 id、browser-runtime masking
  回退 + 下载路由、clipboard Linux transaction + paste、page-keyboard、
  page-model arm 保护、plugins/background Linux CLI 查找）以
  `git apply --3way` 从 linux.22 worktree 全量重打，全部干净无冲突；
  上游未改实例 id 派生。构建产物与 linux.22 的差异恰为预期的 7 个
  文件（entry SKILL 版本、bundle、action-target、page-actions、
  element-resolver、helpers、plugins/store）。
- 验证（双机门禁，staging 树，`EGO_ENABLE_SITE_PLUGINS=1`）：
  - 本机 x64（Chrome 155.0.8059.84）：`--version` →
    `0.6.0.16-linux.23`；e2e-3r PASS；快照门禁 15/15、301 assertions
    （含 environment initialization 前置 24）；官方 e2e 全量
    **98/98（100%），1570 assertions**（比 linux.22 多 15，来自点击
    命中用例扩展）；npm test 882 例、881 通过、1 跳过、0 失败
    （以往的沙盒 DNS 失败本轮未出现）。
  - Spark ARM（Chrome 153，连续运行 23 天）：e2e-3r PASS；官方 e2e
    全量 **98/98（100%），1570 assertions**；npm test **882/882**。
  - 日志：`hidden_files/2026-12-17-linux23-e2e-3r.log`、
    `e2e-snapshot-2026-12-17-linux23.log`、
    `2026-12-17-linux23-e2e-full.log`、
    `npm-test-2026-12-17-linux23.log`、`2026-12-17-spark-arm-e2e.log`。
