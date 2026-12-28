# dsh-about 全链路逻辑与流程图

> 一句话概括：dsh-about 是**一个宿主侧 HTTP 服务（`lib/index.js`）+ 一个设置页客户端半体（`lib/client.js`）**，
> 只回答三个问题：**当前 DSH 是什么版本？有没有更新？怎么安全地装上？**
> 官方桌面端只读（更新交给桌面应用），npm / CLI 宿主可一键更新 DSH 本体，插件版本号跳转到官方插件页面更新。

文档里的「宿主」= 运行插件后端的那半体（Node / Electron-as-Node 进程）；「客户端」= 设置页里「关于」分区的浏览器代码。

---

## 0. 一张总览图

```mermaid
flowchart TD
  subgraph install_phase["安装期"]
    A1["dsh plugin --profile X add dsh-about"] --> A2["profile/package.json<br/>dependencies + dsh.profile.bundles"]
    A2 --> A3["cordis.patch.yml<br/>insert { id/name: dsh-about }"]
    A3 --> A4["宿主组合图重建<br/>挂载 lib/index.js"]
    A4 --> A5["@deepseek-ai/dsh-client-modules<br/>发现 dsh.client 清单 + exports['./client']<br/>打包进 Web 前端"]
  end

  subgraph host_boot["宿主启动"]
    B1["apply(ctx)"] --> B2["desktopRuntimeInfo()<br/>一次性判定是否官方桌面端"]
    B2 --> B3["注册 /dsh-about/* 前缀路由"]
    B2 --> B4["启动 3s 后：ensureNpmrcAllowlist()<br/>扫描原生依赖，追加 allow-scripts 白名单"]
    B2 --> B5["异步预热 registry host<br/>（本地配置源用）"]
  end

  subgraph about_page["打开关于页"]
    C1["客户端挂载"] --> C2["并发请求 describe / source / auth /<br/>compatibility / releases / update-status / plugin"]
    C2 --> C3{"desktop.managed ?"}
    C3 -- "true（官方桌面端）" --> C4["只读版：版本信息 + 版本更新记录<br/>一行蓝字说明（占一行、带分隔线）"]
    C3 -- "false（npm / CLI）" --> C5["完整版：更新源 / 检查更新 / 一键更新<br/>报错历史 / 认证二级窗口 / 版本更新记录"]
  end

  subgraph write_ops["操作入口"]
    D1["检查更新 POST /check<br/>（只读，不写盘）"]
    D2["一键更新 DSH POST /update<br/>（独立 worker 事务 + 看护重启）"]
    D3["插件版本号 → 官方插件页面<br/>（pluginNavigation.openBundle → Plugins）"]
  end

  install_phase --> host_boot --> about_page
  C5 --> D1
  C5 --> D2
  C4 --> D3
  C5 --> D3
```

---

## 1. 安装：插件怎么进入 DSH

```mermaid
flowchart LR
  P["npm 包 dsh-about"] --> Q["dsh plugin --profile web add dsh-about"]
  Q --> R["pnpm 写入<br/>$DSH_HOME/profiles/web/node_modules/dsh-about"]
  R --> S["profile/package.json<br/>dependencies: dsh-about ^2.0.8<br/>dsh.profile.bundles += dsh-about"]
  S --> T["dsh 启动时按 bundles 顺序<br/>叠加每个包的 cordis.patch.yml"]
  T --> U["cordis.patch.yml 的 insert 层<br/>挂载插件行 id/name = dsh-about"]
  U --> V["客户端启动图：<br/>包内 dsh.client 清单 + exports['./client']<br/>→ 前端拿到 lib/client.js"]
```

- **宿主半体**由 `cordis.patch.yml` 挂载；**浏览器半体**由包内 `dsh.client` 清单 + `exports["./client"]` 自动发现，不需要手写注册表。
- 包名、patch entry 的 `name`、客户端 `load({ id })`、路由前缀必须严格一致（都是 `dsh-about`），否则会出现「路由正常但「关于」分区静默不渲染」。
- 插件**零运行时依赖**（semver 内嵌在 `lib/semver.js`），所以 clone 即可装、装完即用。

---

## 2. 宿主启动：`apply(ctx)` 干了什么

```mermaid
flowchart TD
  A["apply(ctx) 被 Cordis 调用"] --> B["setTimeout 3000ms（unref）<br/>ensureNpmrcAllowlist()"]
  B --> B1["扫描 dsh 实际依赖树里带 install 脚本的包<br/>+ 静态原生依赖表 + 现有 .npmrc 白名单"]
  B1 --> B2{"差集为空?"}
  B2 -- "是" --> B3["不写盘（幂等）"]
  B2 -- "否" --> B4["备份 .npmrc → 追加 allow-scripts=...<br/>（只追加、不动其它配置）"]
  A --> C["void prewarmLocalRegistryHost()<br/>异步预热「本地配置」源，避免首请求 spawnSync 阻塞"]
  A --> D["desktopRuntimeInfo(ctx)<br/>只判定一次，结果贯穿生命周期"]
  D --> D1{"managed = ？"}
  D1 -- "process.versions.electron 存在 且<br/>（profileContext.packageManager 存在 或<br/>profileContext.name == 'desktop' 或<br/>dsh 包根位于 *.asar 内）" --> D2["managed = true"]
  D1 -- "普通 Node 宿主" --> D3["managed = false"]
  A --> E["ctx.effect(() => webServer.register({ kind: 'prefix', path: '/dsh-about' }))"]
  E --> E1["所有子路由都进同一个 handler"]
```

启动期建立的进程级状态（都在 `lib/index.js` 模块作用域）：

| 状态 | 作用 |
|---|---|
| `PROCESS_NONCE` | 每进程随机身份，客户端判断「重启后是不是新进程」用（防「装了新版但还没退出的旧进程」冒充） |
| `desktop` | 桌面端判定结果，决定 `/update` 硬拦截与检查口径 |
| `restartArmed` / `lastRestartError` | 自动重启是否已布防 / 布防失败原因（随 `/describe`、`/plugin` 下发） |
| `updateInFlight` / `pluginUpdateInFlight` | 两个写操作的进程内互斥 |
| `activeSourceId` | 当前更新源（磁盘 `source.json` 读入，可切换） |
| `githubToken` | 当前生效的 GitHub token（磁盘 `auth.json` 或环境变量） |

---

## 3. 打开「关于」页：客户端请求编排

页面挂载后先拿 `/describe` 判断 `desktop.managed`，再按宿主分支并发发后续请求；
「未知态」不会提前渲染 npm 更新区，也不会误发仅 npm 宿主需要的请求：

| 请求 | 时机 | 用途 |
|---|---|---|
| `GET /dsh-about/describe` | 挂载一次 | 平台、**磁盘上的** dsh 版本、web 版本、node、`desktop.managed`、`restartArmed`、nonce |
| `GET /dsh-about/source` | describe 判定为 npm 宿主后一次 | 更新源列表（官方 / 国内镜像 / 本地配置）+ 当前选中 + 解析后的 host；桌面端跳过 |
| `GET /dsh-about/auth` | 挂载一次 | GitHub 认证状态（只回掩码） |
| `GET /dsh-about/compatibility` | describe 判定为 npm 宿主后挂载/聚焦/30s | 当前活动 profile 已安装插件的兼容性提示：优先官方 `pluginManager.listBundles()` 结论，失败时回退官方 `app-boot` 判定函数或本地规则；桌面端跳过 |
| `GET /dsh-about/releases` | 挂载一次 | 版本更新记录（当日门控 + 磁盘缓存 + npm 同步标记） |
| `GET /dsh-about/update-status` | npm 宿主：每 1.5s 轮询一次；空闲时 15s 节流；`focus`/`visibilitychange` 立即拉 | 进行中的更新任务、attempt、任务 `startedAt`、上次失败、结果；桌面端不轮询 |
| `GET /dsh-about/plugin` | 挂载一次 + 每 10 分钟 | 插件自身版本 / 安装形态 / npm 目标版本（决定红点） |
| `GET /dsh-about/failure-history` | npm 宿主 describe 落地后一次（**仅 npm 宿主**） | 报错历史列表 |

```mermaid
flowchart TD
  M["AboutSection 挂载"] --> R1["/describe → info + desktopManaged"]
  M --> R2["/releases → 版本更新记录"]
  M --> R3["/update-status → lastFailure / inProgress"]
  M --> R4["/plugin → pluginHasUpdate（驱动「关于」导航红点）"]
  M --> R5["/source /auth /compatibility（各自独立刷新）"]
  R1 --> V{"desktopManaged ?"}
  V -- "true" --> V1["只读渲染：无更新区、无更新源、无报错历史<br/>版本信息行下方一行蓝字说明"]
  V -- "false" --> V2["完整渲染：更新源下拉、检查更新、报错历史入口"]
```

---

## 4. 检查更新：`POST /dsh-about/check`

```mermaid
flowchart TD
  A["点击「检查更新」"] --> B["POST /check（同源校验）"]
  B --> C["npm dist-tags（走当前更新源）+<br/>GitHub Releases 检测（并发，GitHub 失败不阻断）"]
  C --> D{"desktop.managed ?"}
  D -- "true（桌面端）" --> D1["候选 = latest / next<br/>alpha 只作为 preview 详情返回"]
  D -- "false（npm 宿主）" --> D2["候选 = latest / next + 其余标签（alpha/beta/rc）"]
  D1 --> E["取语义最新 = newest，并算 newestKind"]
  D2 --> E
  E --> F["查 packument 取该版本 engines.node<br/>→ newestNodeCompatible（只标注，不改变推荐）"]
  F --> G{"semver.lt(current, newest) ?"}
  G -- "是" --> G1["updateAvailable = true<br/>客户端自动打开选版弹窗"]
  G -- "否" --> G2["已是最新版本 / GitHub 领先 npm 的提示"]
  C -. "失败" .-> H["返回 ok:false + unreachableSourceHint<br/>（探测哪个内置源可用，给出「切到哪个源」）"]
```

UI 分级文案：alpha=开发者预览版（红）、beta=Beta 测试版（黄）、rc/next=预览版（蓝）、其余=稳定版。
桌面端永远不推荐 alpha，只按 RC 通道判断——官方桌面端跟随 RC 更新。

---

## 5. 一键更新 DSH：`POST /dsh-about/update`

这是整个插件最重的一条链路：**校验 → 独立 worker 事务（预检 / 快照 / 安装 / 校验 / 回滚）→ 看护重启 → 客户端等 nonce 变化再刷新**。

```mermaid
flowchart TD
  A["选择版本 → 安装所选版本"] --> B["POST /update { version, port }"]
  B --> C{"桌面端?"}
  C -- "是" --> C1["409 desktop-managed<br/>（不进入任何写操作）"]
  C -- "否" --> D["互斥 / 即将重启 / JSON / Origin 校验"]
  D --> E["本地校验：目标 != 当前 且 目标 > 当前"]
  E --> F["向当前源查 packument：版本真实存在 + engines.node"]
  F --> G["runUpdate()：startUpdateJob()"]
  G --> H["把运行时脚本抄到<br/>$DSH_HOME/dsh-about/jobs/&lt;id&gt;/runtime/<br/>写 config.json + update-state.json(stage=launching)"]
  H --> I["后台派生 update-worker.mjs<br/>（Linux 下放独立 systemd transient 单元）"]
  I --> J["202 + job id → 客户端开始轮询 /update-status"]
```

```mermaid
flowchart TD
  W["update-worker"] --> W1["claim lock + 写 ready.json<br/>等宿主 commit.json（20s 超时）"]
  W1 --> W2["runUpdateTransaction()"]
  W2 --> P1["阶段 1 · 隔离预检<br/>临时目录 npm install -g --prefix &lt;tmp&gt; @deepseek-ai/dsh@target"]
  P1 --> P2{"安装 ok?"}
  P2 -- "否" --> F1["诊断：安装失败 / 超时 / 镜像缺包<br/>（E404/ETARGET/EINTEGRITY 自动改官方源重试）"]
  P2 -- "是" --> P3["新版本 CLI 自检：dsh --version"]
  P3 --> P4["在临时 DSH_HOME 起一次 Web：--profile web --port 0<br/>等就绪（30s）"]
  P4 --> P5{"预检通过?"}
  P5 -- "否" --> F2["隔离预检拦截，原安装目录不动"]
  P5 -- "是" --> S1["阶段 2 · 快照当前安装目录（回滚用）"]
  S1 --> S2["阶段 3 · 正式安装到真实 prefix"]
  S2 --> S3["阶段 4 · 校验：磁盘版本 + CLI 健康 + Web 就绪<br/>（Windows 上识别「原生模块被占用」并追加操作指引）"]
  S3 --> S4{"校验通过?"}
  S4 -- "否" --> R1["阶段 5 · 回滚：用快照恢复原版本并重新校验"]
  S4 -- "是" --> OK["ok=true, installedVersion=target"]
  R1 --> F3["失败记录（checks / 脱敏输出 / 修复建议）落盘"]
  OK --> WD["布防看护 armWatchdog()<br/>复制 dsh-watchdog.mjs，一次性进程"]
```

```mermaid
flowchart LR
  H["当前宿主进程"] -->|"轮询发现 result.restarting && hostNonce 匹配"| X["exitAfterRestartReady(2500)<br/>2.5s 后退出"]
  X --> Watchdog["dsh-watchdog once<br/>等宿主退出 → 3s →<br/>优先 systemctl --user start dsh-web<br/>否则回退 dsh web --no-open"]
  Watchdog --> New["新版本宿主监听同一端口"]
  C["客户端弹窗"] -->|"每 1.5s 轮询 /update-status"| C1["只显示阶段：隔离预检 → 安装 → 校验 → 重启"]
  C1 -->|"结果 ok 且 restarting"| C2["交给**模块级重启看门狗**<br/>（与组件生命周期无关）"]
  C2 -->|"每 1s GET /ready<br/>kind / target / from / attempt"| C3{"就绪判定：<br/>attempt/账本匹配 + 版本匹配 + 账本已由当前进程结账"}
  C3 -- "是" --> C4["location.reload() 刷新**当前标签页**<br/>只刷一次，记下 reloadedForNonce"]
  C3 -- "否" --> C2
  C2 -->|"reason=restart-failed"| C5["转「需要手动重启」+ 原因"]
  C2 -->|"version-mismatch / not-finalized"| C7["连续确认后转手动处理提示"]
  C2 -->|"重启阶段 10 分钟仍未就绪"| C6["转「自动重启未完成」"]
```

**为什么刷新必须外置**：刷新动作原先挂在 `AboutSection` 的组件状态里，用户关掉设置面板 /
切到别的分区，组件卸载 → 定时器清除 → 再也没有人刷新页面；唯一模块级的白屏守卫又只在页面
**崩成空白**时才动作，页面健康时反而直接收摊。现在刷新由模块作用域的看门狗负责：

- 布防记录写 `sessionStorage`（按标签页隔离）并携带本次更新 `attempt` → **只有发起更新的
  那个标签页**会自动刷新；其它打开「关于」的标签页只显示进度，重启完成后给「立即刷新」入口，
  不布防、不自动 reload。`location.reload()` 只作用于本文档，插件不使用 BroadcastChannel /
  storage 事件 / Service Worker，因此不会波及其它页面。
- 后台标签页的定时器会被浏览器节流，故额外监听 `visibilitychange` / `focus` 立刻补探。
- 判断「本页是否已经是新版 bundle」用**单调时长比较**：页面年龄（`performance.now()`）vs
  宿主进程 `uptimeMs`（`process.uptime()`）。
  页面比进程还老 ⇒ 由旧进程发出 ⇒ 刷新；否则只收摊不刷新 —— 这是「手动刷新后又多刷一次」的根治点。
- **超时按阶段计算**：安装/预检阶段总预算 60 分钟；一旦观察到目标版本落盘、收到
  `restarting` 或 `/ready` 返回目标版本，进入重启阶段，预算改为 10 分钟。安装期间
  `/update-status` 的空闲轮询、120 秒断连与重开「关于」页都不会撤掉看门狗。

**宿主侧「重启账本」**（`update-state.json` 的 `restart` 字段）是「重启完成」的唯一真相：

| 阶段 | 写入方 | 含义 |
|---|---|---|
| `armed` | 布防方（update-worker / 旧版插件自更新兼容端点） | 已布防看护，等新进程起来；带 `attempt/target/fromNonce` |
| `done` | **新宿主启动时结账** | 记账 `bootNonce` 与磁盘版本，同时把 `result.restarting` 归一为 `false` |
| `failed` | 布防方 | 看护没能布防，仅对同一 `attempt` 的本次请求立即转手动重启提示 |

结账是幂等的，且要求账本 `fromNonce` 不等于本进程 nonce；进程身份（nonce/启动时间）存放在
`globalThis`，HMR 在同一 PID 内重新求值宿主模块不会换身份、也不会误结账。`/ready` 只认与本次
`attempt`、`kind`、`target` 匹配的账本，并且 `done` 还要求 `bootNonce === 当前进程`；旧尝试的
失败/完成账本不会终止或污染新一次重试。没有匹配账本时，旧版本兼容回退还要求状态文件里的
`result.hostNonce` 与客户端 `from` 一致，不能凭任意旧 nonce 判 ready。

客户端看到的完成态由 `restartCompletedNonce === 当前 nonce` / 账本 `phase=done && bootNonce === 当前 nonce`
识别，不会再被 `result.restarting=false` 误判成“宿主没布防重启”。`POST /update` 接受客户端生成的
`attempt` 并写入账本；旧版兼容端点 `POST /plugin-update` 同样处理。

要点：

- 更新**从不编辑 dsh 源码**，只用 `npm install -g` 换包；事务与安装分属独立进程，宿主死掉也会继续跑完。
- `update.lock` 同时保护「DSH 本体更新」和旧版插件自更新兼容端点；失败记录不删除，只影响展示。
- 看护是**一次性**的（零常驻）：启动确认端口就绪后自己退出。

---

## 6. 插件版本与官方插件页面：`GET /plugin` + `pluginNavigation.openBundle`

```mermaid
flowchart TD
  A["GET /plugin"] --> B["读自身 package.json version"]
  B --> C["detectPluginInstall()：<br/>遍历 profiles 的 dependencies 找 dsh-about<br/>spec 是 link:/file: → local，否则 npm"]
  C --> D["查 npm dist-tags（当前更新源）<br/>目标 = latest；当前是预发布且 next 更新时用 next"]
  D --> E{"newest > version ?"}
  E -- "是" --> E1["updateAvailable=true<br/>版本号旁 + 「关于」导航项出现小红点"]
  E -- "否" --> E2["已是最新（仍可点版本号前往官方插件页面查看）"]
  E1 --> F["点版本号 → pluginNavigation.openBundle('dsh-about')"]
  F --> G["跳转到官方 Plugins 的 dsh-about 详情页"]
  G --> H["由官方页面提供更新入口并执行安装/重启校验"]
  F -. "旧宿主无 pluginNavigation" .-> I["退到 GitHub 项目页"]
  H -. "本插件界面不再调用" .-> J["旧版宿主兼容端点 POST /plugin-update<br/>仍在宿主保留用于向后兼容"]
```

版本号点击不再打开本插件自己的更新弹窗，也不调用 `/plugin-update`；跳转前会收起本页的二级窗口与弹窗（含 GitHub 认证窗口），并通过 `settings.section` 下发的 `close()` 关闭设置界面，让官方插件页面直接露出；插件版本统一交给官方插件页面更新。

---

## 7. 官方桌面端：只读分支

判定信号（宿主侧，见 `desktopRuntimeInfo`）：`process.versions.electron` 存在，且满足任一项——
`profileContext.packageManager` 存在 / `profileContext.name === "desktop"` / 运行的 dsh 包根位于 `*.asar` 内。

| 环节 | 桌面端行为 |
|---|---|
| `/describe` | `desktop.managed = true`（附 profile、appVersion、installRoot） |
| `/check` | 只按官方 RC 通道 `latest` / `next` 判断；alpha 仅作为 `preview` 详情返回 |
| `/versions` | 返回空列表（不访问 registry，不提供任何可安装版本） |
| `/update` | 直接 `409 desktop-managed`（旧客户端 / 手调 API 的最后防线） |
| 客户端「关于」 | 只读：版本信息 + 一行蓝字「检测到当前环境为桌面应用，更新由桌面应用管理」（与上方各行同款分隔线单开一行，悬停有升级指引）+ GitHub 认证 + 版本更新记录；**不渲染**更新源、检查更新、选版弹窗、报错历史、历史失败诊断 |
| 插件版本 | 点击版本号跳转到官方插件页面（Plugins → dsh-about），由官方页面处理更新；本插件不再自行安装 |

为什么：桌面端把 dsh 打包在只读 `app.asar` 内，版本随桌面应用整体更新（electron-updater 换安装包），
与 npm 全局安装是两套东西；对它做 npm 一键更新必然在预检/写入/回滚阶段碰壁。

---

## 8. 更新源与镜像回退

```mermaid
flowchart LR
  A["REGISTRY_SOURCES"] --> A1["官方 registry.npmjs.org"]
  A --> A2["国内镜像 registry.npmmirror.com"]
  A --> A3["本地配置：npm config get registry"]
  A3 --> A4["异步 spawnSync 解析（预热缓存）<br/>同步版兜底"]
  B["切换源 POST /source"] --> B1["落盘 source.json<br/>清 npm / 插件版本缓存"]
  B --> B2["点击源行的「未检测」→ POST /ping<br/>各源独立并行，可同时测多个；回显 ms / 不可达"]
  C["隔离预检安装失败"] --> C1{"npm E404 / ETARGET / EINTEGRITY ?"}
  C1 -- "是" --> C2["改用官方源重跑预检<br/>通过后正式安装沿用官方源<br/>诊断里标注回退原因"]
  C1 -- "否" --> C3["不换源，按普通失败处理"]
```

---

## 9. GitHub 认证与版本更新记录

```mermaid
flowchart TD
  A["版本更新记录"] --> B{"当日已成功拉取?"}
  B -- "是" --> B1["直接用磁盘缓存，不访问网络"]
  B -- "否" --> C{"当日已尝试失败?"}
  C -- "是" --> C1["返回旧内容 + 失败原因"]
  C -- "否" --> D["拉取 GitHub Releases（默认取中文段，最多 10 条）"]
  D -->|"成功"| D1["写缓存 releases-cache.json"]
  D -->|"失败"| D2["记 attemptedOn，保留旧列表"]
  D1 --> E["npmSyncFor：对比 npm 上的版本<br/>标「npm 未发布 / 未标记 latest-next」角标"]
  A --> F["GitHub 认证（可选）：<br/>匿名 60 次/小时（按出口 IP）→ 认证 5000 次/小时"]
  F --> F0["认证状态按钮：未认证（红）/ 已认证（绿）<br/>点击 → 二级窗口（推荐在线认证，下列两个选项与使用教程）"]
  F0 --> F1["在线认证：GitHub 设备码授权<br/>start → 打开验证页 → 轮询 poll → 写 auth.json"]
  F0 --> F2["令牌认证：粘贴 GitHub 个人访问令牌（PAT）"]
  F1 --> F3["优先级：auth.json > GITHUB_TOKEN 环境变量"]
```

- token 只回**掩码**，落盘 `$DSH_HOME/dsh-about/auth.json`（0600），任何响应/日志都不含明文。
- 「刷新」按钮 = `?force=1` 实时拉取，并顺带强刷插件自身版本。

---

## 10. 失败诊断与报错历史

```mermaid
flowchart TD
  A["更新结束（ok=false 或回滚）"] --> B["update-state.json 落盘：<br/>stage / checks / 脱敏输出 / 修复建议"]
  B --> C["recordUpdateFailure → jobs/<id>/failure.json<br/>（按设置保留，关于页最多展示 20 条）"]
  C --> D["/update-status 返回 lastFailure"]
  C --> E["/failure-history 返回全部记录"]
  D --> F{"目标版本 <= 当前已装版本?"}
  F -- "是" --> F1["标 superseded：仍留在磁盘，展示时灰显"]
  F -- "否" --> F2["仍需处理：面板只常驻最新一条"]
  E --> G["感叹号二级菜单 / 历史弹窗：<br/>全部记录（含已覆盖）可看详情、复制诊断"]
```

**桌面端不渲染这一整块**（页面只承担版本展示）；历史数据仍保留在磁盘，只影响展示。

---

## 11. 安全边界与互斥

| 防护 | 规则 |
|---|---|
| 回环限制 | 所有 `/dsh-about/*` 路由同时要求 socket 对端地址与 `Host` 头为 `localhost` / `[::1]` / `127.x`（防 DNS 重绑定）；远程访问或反代公网域名会被拒绝 |
| 跨站 GET | `Sec-Fetch-Site: cross-site` 直接 403（防 `<img>` / `<script>` 放大出站请求） |
| 跨站 POST | `Origin` 必须是回环来源 + `Content-Type: application/json`（跨站 form 无法伪造 JSON 预检） |
| 请求体 | 64 KiB 上限 + 30s 读取超时（避免慢客户端拖住互斥） |
| 写操作互斥 | 进程内 `updateInFlight` / `pluginUpdateInFlight` + 跨进程 `update.lock`；已有任务时 409 |
| 目标真实性 | `/update`、`/plugin-update` 都要求目标版本**真实存在于 npm** 且**比当前新** |
| 只读运行时 | 桌面端 `/update` 硬拒绝；`resolveInstallContext()` 也拒绝 `*.asar` 包根作为第二道防线 |
| 进程身份 | 每次应答带 `nonce`，客户端只认「新版本 + 新 nonce」为重启完成 |

---

## 12. 数据落盘（`$DSH_HOME/dsh-about/`）

| 文件 | 内容 |
|---|---|
| `source.json` | 当前更新源 |
| `auth.json` | GitHub token（0600，可选） |
| `releases-cache.json` | 版本更新记录 + 当日已拉取/已尝试标记 |
| `update-state.json` | 最近一次更新任务状态（阶段、结果、诊断） |
| `cleanup.json` | 自动清理设置：诊断历史保留时长（`today`/`7d`/`30d`/`never`，默认 `30d`）与快照保留份数（1/2，默认 1） |
| `last-update-failure.json` | 最近一次失败诊断（历史合并 `jobs/<id>/failure.json`，「关于」最多展示 20 条） |
| `update.lock` | 跨进程互斥与任务主人 |
| `jobs/<id>/failure.json` | 历次失败诊断（按设置保留，插件设置页展示全部保留记录的摘要） |
| `jobs/<id>/` | 一次更新任务：`runtime/` 事务脚本、`config.json`、`ready.json`、`claim.json`、`commit.json`、`preflight-*/` 临时安装目录；非失败任务目录启动/任务结束时按最近 10 个与 7 天清理，含 `failure.json` 的按诊断策略清理 |
| `backups/<snapshot>/` | DSH 更新前的完整旧版快照（约 1.2–1.4 GB）；按设置保留最近 1 或 2 份，待恢复时暂停清理 |
| `update.log`（超 1 MiB 轮换 `update.log.1`） | 阶段流水（便于排查） |
| `$DSH_HOME/dsh-watchdog.log`、`.dsh-watchdog*.lock(.guard)`、`.dsh-watchdog-launch-*` | 看护日志、锁与临时载荷（在数据目录之外，同属插件需要清理的残留） |

**卸载清理**：官方侧边栏卸载底层是取消 bundle + `pnpm remove`，不触发 `postuninstall`。宿主在插件热卸载的 `ctx.effect` 清理里启动轮询，等 `pnpm remove` 移除所有 profile 的依赖声明后调用 `lib/uninstall-cleanup.mjs`，清理 `$DSH_HOME/dsh-about/`、看护日志/锁与残留包实体/回退镜像；仍有 profile 共享声明、活动更新/恢复任务或看护运行时保留。命令行卸载用 `scripts/uninstall.mjs` / `uninstall.sh` 执行同一份逻辑。pnpm/npm 共享包缓存不在插件目录，由 pnpm/npm 管理。

**自动清理设置**位于插件详情页的「设置」标签。上方选择诊断历史保留时长（当天 / 7 天 / 30 天 / 永久）和旧版完整快照保留份数（最近 1 份 / 2 份），下方列出快照版本、创建时间、保留状态及诊断摘要。减少份数会删除已有快照时，先确认再保存。`GET /dsh-about/cleanup` 读取设置和明细，`POST` 保存并尝试清理。启动、更新任务结束和每 6 小时也会检查。更新锁占用、更新中或待恢复时延后清理。

---

## 13. 端点速查

| 方法 | 路径 | 作用 | 写盘 |
|---|---|---|---|
| GET | `/dsh-about/describe` | 版本 / 平台 / `desktop.managed` / nonce / 重启布防状态 | 否 |
| GET | `/dsh-about/ready` | **重启看门狗专用**：`kind/target/from/attempt` 校验后判断新版本是否装好 + 服务是否已启动（不打 npm，可 1s 轮询） | 否（懒结账时写 `update-state.json`） |
| GET | `/dsh-about/source` | 三个更新源 + 当前选中 | 否 |
| POST | `/dsh-about/source` | 切换更新源 | `source.json` |
| GET/POST | `/dsh-about/auth` | 读认证状态 / 保存或清除 token | `auth.json` |
| POST | `/dsh-about/auth-test` | 试打一次 GitHub，回配额 | 否 |
| POST | `/dsh-about/auth-device/start\|poll\|cancel` | 设备码授权流程 | `auth.json`（成功后） |
| POST | `/dsh-about/ping` | 测某源延迟（单源 / 全部） | 否 |
| GET | `/dsh-about/releases` | 版本更新记录（`?force=1` 实时刷新） | `releases-cache.json` |
| GET/POST | `/dsh-about/cleanup` | 读取自动清理设置 + 快照/诊断列表；保存设置并立即清理 | `cleanup.json`、`backups/`、`jobs/`、`last-update-failure.json` |
| POST | `/dsh-about/check` | 检查 DSH 是否有更新 | 否 |
| GET | `/dsh-about/versions` | 可安装版本列表（含 Node 兼容性，桌面端为空） | 否 |
| POST | `/dsh-about/update` | 发起 DSH 本体更新（body 可带 `attempt`） | `update-state.json`、`jobs/` |
| GET | `/dsh-about/update-status` | 任务状态（保留任务 `startedAt`）+ 进程身份 + 上次失败 | 否 |
| GET | `/dsh-about/failure-history` | 报错历史 | 否 |
| GET | `/dsh-about/compatibility` | 已安装插件兼容性提示（活动 profile，官方 `pluginManager` / `app-boot` 判定，末级本地兜底） | 否 |
| GET | `/dsh-about/plugin` | 插件自身版本 / 安装形态 / 目标版本 | 否 |
| POST | `/dsh-about/plugin-update` | 旧版插件自更新兼容端点（body 可带 `attempt`；界面不再调用） | profile 依赖 + `update-state.json` |

---

## 14. 常见疑问

**Q：桌面端为什么看不到「更新源」和「历史失败诊断」了？**
A：桌面端的 DSH 只读、随桌面应用整体更新，更新动作根本不会在插件里发生，所以这两个区块没有意义；页面只留版本信息、一行说明和版本更新记录。

**Q：为什么「检查更新」有时会推荐 alpha？**
A：npm / CLI 宿主会读到所有 dist-tag，开发者预览版也在候选里，但会红色标注风险；官方桌面端只跟随 RC 通道，不推荐 alpha。

**Q：更新失败了，我的 dsh 会不会坏？**
A：不会。正式安装前先做隔离预检（临时目录装 + CLI 自检 + Web 起一次），失败就在预检阶段拦下；正式安装失败会用快照回滚并重新校验，原版本保持不变。

**Q：为什么更新完要「退出并重新打开桌面应用」？**
A：桌面端把 dsh 打包在只读 `app.asar` 里，插件只能更新自己的 profile 依赖，无法重启桌面应用本身；必须由用户重开应用才会加载新版本插件。

**Q：为什么桌面端「检查更新」结果和 npm 上看到的版本不一样？**
A：桌面端只按官方 RC 通道（`latest` / `next`）判断，alpha 等预览版只作为详情展示；npm 上能看到更多标签。

**Q：更新卡在「正在自动重启」怎么办？**
A：宿主会把「看护没能布防」的原因随 `/describe` 下发，面板会立刻转成手动重启提示（附原因），不用等到 2 分钟超时。
