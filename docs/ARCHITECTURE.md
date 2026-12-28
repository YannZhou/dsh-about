# 架构简介

双半体插件，宿主侧更新逻辑拆为可测试模块，零构建、零运行时依赖。

| 文件 | 半体 | 职责 |
|---|---|---|
| `lib/index.js` | 宿主（Cordis 加载） | 注册 `/dsh-about/*` 同源 HTTP 路由（source / auth / auth-test / auth-device / ping / describe / releases / check / versions / update / update-status / compatibility / cleanup / plugin / plugin-update）；更新源选择与持久化、GitHub 认证与配额回显、延迟检测；拉取 npm 与 GitHub Releases 数据；执行 `npm install -g`（dsh 本体）与 `dsh plugin add`（旧版插件自更新兼容端点）；自动重启看护；按自动清理设置裁剪诊断历史与快照 |
| `lib/client.js` | 浏览器（`window.__ModuleLoader__` 模块） | 注册「关于」设置分区（`settings.section`，id: `about`）、导航图标（`settings.section.icon`）与插件详情页「设置」的自动清理面板（`plugins.bundle.settings`，id: `dsh-about-cleanup`）：图标在插件有新版时绘制小红点；版本行、插件版本行（点版本号跳转官方插件页面、收起本页弹窗并调用宿主 `close()` 关闭设置界面）、更新源下拉（各源延迟并行检测）、检查更新 / 一键更新弹窗、认证状态按钮与二级窗口（在线认证 / 令牌认证 / 使用教程）、版本更新记录（刷新右对齐） |
| `lib/uninstall-cleanup.mjs` | 共享清理模块 | 卸载后安全删除运行期数据、日志/锁与残留包实体；`scripts/postuninstall.js` / `uninstall.mjs` / `uninstall.sh` 与宿主自动卸载钩子共用 |
| `lib/cleanup.mjs` / `lib/cleanup-policy.mjs` | 自动清理模块 | 诊断历史保留时长（当天 / 7 天 / 30 天 / 永久）与旧版完整快照保留份数（1 或 2）的配置读写、快照列出（版本 + 创建时间）与自动清理；诊断读取按保留时长过滤；默认 30 天 / 保留 1 份 |

- 宿主半体由 `cordis.patch.yml` 挂载；浏览器半体由包内 `dsh.client` 清单 + `exports["./client"]` 自动发现打包（`@deepseek-ai/dsh-client-modules` 机制），无需手动注册。
- **零运行时依赖**：semver 已内嵌（`lib/semver.js`，与 node-semver 语义对齐并经全量对比测试）。clone 即可装、即装即用。

## 安全性设计

- 宿主路由 `/dsh-about/*` **仅允许回环地址访问**：同时校验 socket 对端地址与 `Host` 头（防 DNS 重绑定），因此经远程访问/反向代理公网域名打开时会拒绝——这是有意的本机管理边界；跨站 GET 用 `Sec-Fetch-Site` 拦截，跨站 POST 用 Origin 白名单 + JSON 预检双重防护（CSRF）。
- `/update` 是破坏性端点：并发互斥（同一时刻只允许一个安装任务），且目标版本必须**已存在于 npm 注册表**且比当前新。
- `/plugin-update`（旧版插件自更新兼容端点）同级别防护，且与 `/update` **互相排斥**（都要动包树）；额外拒绝 `link:` / `file:` 本地安装——否则会把开发者的源码目录替换成 npm 包。**客户端已不再调用它**：点击插件版本号改为经官方 `pluginNavigation.openBundle("dsh-about")` 跳转到 Plugins 的官方插件页面，由官方统一更新。
- 官方插件页面与插件市场共用同一套安装/更新校验，避免本插件自维护安装逻辑造成版本不统一。
- `npm install -g` 带 5 分钟超时与进程组终止，安装输出尾部回显到弹窗，便于排查。
- GitHub token（可选）只落盘到 `$DSH_HOME/dsh-about/auth.json`（`0600`）；接口单向写入、只回掩码，响应体与日志都不含明文。`/auth-test` 只发起一次 `api.github.com` 请求，不接受任意 URL 或任意头。
- 更新通过 npm 替换 dsh 包，不编辑核心源码；更新/看护任务可以独立于宿主存活。卸载前检查其他 profile 与活动/恢复任务，避免删除仍被使用的共享数据。
- 自动清理：配置保存在 `$DSH_HOME/dsh-about/cleanup.json`；`GET /dsh-about/cleanup` 返回设置、旧版完整快照列表（版本 / 创建时间 / 是否保留）与诊断摘要。`POST /dsh-about/cleanup` 校验并保存后调用 `applyCleanUpPolicies()`，并返回清理结果（`cleanup.skipped` 表示延后，`cleanup.failed` 表示未全部清理）。宿主启动（3 秒后）、每 6 小时、更新 worker 结束、保存设置时都会按设置清理；清理与更新共用一把锁，锁被占用、更新进行中或待恢复时都跳过。更新旧失败记录读取也会按保留时长过滤隐藏。
- 官方插件侧边栏卸载底层是取消 bundle 再 `pnpm remove`，pnpm 不执行包的 `postuninstall`。宿主在插件被热卸载（`ctx.effect` 清理）后轮询各 profile 清单，等 `pnpm remove` 移除了依赖声明且没有活动更新/看护时，调用 `lib/uninstall-cleanup.mjs` 自动清理 `$DSH_HOME/dsh-about/`、看护日志/锁与残留包实体；命令行卸载仍可用 `scripts/uninstall.mjs` / `uninstall.sh` 手动清理同一组路径。

## GitHub 认证（状态按钮 + 二级窗口：在线认证 / 令牌认证）

匿名调用 GitHub REST 按**出口 IP** 计 60 次/小时——共享代理、机房节点、公司出口很容易被打满，
届时「版本更新记录」显示「获取版本更新失败：GitHub 接口返回 403」，且没有任何自助恢复手段。
配置 token 后按**账号**计 5000 次/小时。

「GitHub 认证」行右侧是紧凑的认证状态按钮：未认证显示红色「未认证」，已认证（token 或 `GITHUB_TOKEN`）显示绿色「已认证」；点击打开二级窗口。窗口顶部提示推荐在线认证，并提供两条获取路径，落地同一份凭据、同一套掩码回显：

- **在线认证**：GitHub 设备码授权（`POST /auth-device/start|cancel|poll`）。client_id **随包内置**
  （公开标识符，设备码流程不需要 `client_secret`，所以能随公开仓库分发），可用
  `DSH_ABOUT_GITHUB_CLIENT_ID` 覆盖——判定用 `in process.env`，显式置空表示「本次视为未配置」。
  `start` 取一次性码并下发验证页地址，前端在**点击手势里同步开窗**（异步开窗会被弹窗拦截），
  之后按 GitHub 给的 interval 轮询 `poll`，成功即在同一进程内写盘生效。
  前置条件：OAuth App 上必须**启用 Device Flow**；未启用时 GitHub 对任何 client_id 都返回 404，
  因此**404 不能当 client_id 对错的判据**。
- **令牌认证**（原「输入 token」）：在「认证」按钮打开的二级窗口里手动粘贴 PAT；窗口顶部同时提供「在线认证」与「令牌认证」两个选项，推荐使用在线认证；选中任一选项后下方展示对应使用教程。

- 存储：`$DSH_HOME/dsh-about/auth.json`（`0600`），只含 `token` 一个字段；
  `POST /auth` 传空串即删除该文件（唯一能删凭据的入口）。行距/空白先裁剪再落盘。
- 接口只回**掩码**（长值露前 4 后 4，短值只露前 2），任何响应体都不含明文；token 不写日志。
- 生效优先级：`auth.json` > `GITHUB_TOKEN` 环境变量。环境变量只上报 `fromEnv`，
  不算「已配置」（界面清不掉它，如实说明来源）。
- 生效时机：保存即更新进程内变量，**无需重启 dsh**；`fetchReleases()` 下一次调用就用新值。
- `POST /auth-test` 用界面当前草稿（或已生效值）试打一次 GitHub，回显
  `status / limit / remaining / resetAt`——把「403 是因为没配 token 还是 token 权限不足」
  一次问清楚；网络异常也回 200 + `success:false`，不抛 500。
- 影响面仅限 GitHub 那条请求（`api.github.com/.../releases`）。npm 注册表那几次走的是
  更新源（官方源 / npmmirror / 本地配置），不受本 token 影响。

## 测试

`npm test`（Node 内置 `node --test`，无测试框架、无 devDependencies）。

- 测试在**真实 HTTP 服务**上跑：`test/helpers/host.mjs` 用一个最小 `ctx` 捕获
  `apply()` 注册的路由，再套 `http.createServer`。这样「回环限制 / Origin 白名单 /
  content-type / 请求体上限」这些防护层才在测试路径上——绕过 HTTP 直接调函数等于没测。
- 出站 `fetch` 被整体替换为进程内 stub，**测试不访问外网**：既不会被本机匿名配额
  （60 次/小时/IP）耗尽搞成假红，也不会因网络抖动误报。
- 每个测试文件用独立临时 `DSH_HOME`（`test/helpers/env.mjs` 在 import 被测模块**之前**
  改写环境变量），因此不碰真实 `~/.dsh`；同时设 `DSH_ABOUT_NPMRC=off` 避免测试改写用户 `~/.npmrc`。
- 跨进程语义（「重启后新进程能否读到 token」）用子进程探针
  `test/helpers/probe-auth.mjs` 验证，而不是同进程再 `apply()` 一次——后者测不出模块级
  `let githubToken = readGithubToken()` 的真实行为。
- 更新测试使用临时包树、npm/systemd 命令替身和随机端口服务，覆盖父进程死亡、超时、回滚与看护拉起；不会操作真实 dsh。
- CI：`.github/workflows/ci.yml` 在 Linux / macOS / Windows、Node 18/24/26 矩阵运行，并按用例总数、通过数与跳过上限
  设下限，防「用例被删光但 CI 仍绿」。

## 更新与自动重启

`POST /update` 验证目标已发布后返回 `202` 与任务 ID。独立事务复制运行代码到数据目录，按“隔离预检 → 快照 → 安装 → 校验 → 重试/回滚”执行，并把阶段和最终结果原子写入 `update-state.json`。隔离预检若遇到所选镜像缺少目标版本新增依赖或版本（npm `E404` / `ETARGET` / `EINTEGRITY`），会自动改用 npm 官方源重跑预检，并在通过后用官方源完成正式安装；其它错误不触发换源。`GET /update-status` 提供可接续的任务状态和上次失败诊断；`GET /failure-history` 返回保留在磁盘上的历次失败（最多展示最近 20 条）。失败记录不删除，展示时按版本判断：主面板只展示最新一条待处理失败，其余待处理记录进入报错历史；目标版本小于等于当前已安装版本即标记为已覆盖并灰显（数据本身留在磁盘供诊断）。`update.lock` 同时保护 dsh 与插件更新。

| 模块 | 职责 |
|---|---|
| `install-context.mjs` | 实际 dsh 包根、当前 Node/npm、prefix、CLI 链接、官方兼容性判定加载（`pluginManager` / `app-boot`）与本地兜底扫描；拒绝 `*.asar` 只读运行时 |
| `update-jobs.mjs` / `update-worker.mjs` | 分离任务、复制运行代码、启动确认和持久结果 |
| `update-transaction.mjs` | 试装和正式安装共用 npm 与版本核验流程，以及快照、重试和回滚；npm 12 / 11.19+ 才传 `--allow-scripts`；Windows 正式安装遇到普通失败直接回滚，Linux/macOS 保留原有的一次 `--force` 重试；安装脚本被拦时仍可补偿重试 |
| `update-preflight.mjs` / `update-diagnostics.mjs` | 隔离数据目录与 Web 就绪检查，逐阶段失败诊断与脱敏 |
| `process-runner.mjs` | 进程组/Windows 进程树终止、systemd 安装单元停止确认 |
| `background-launch.mjs` / `background-entry.mjs` | 脱离宿主派发和安全传递环境 |
| `update-state.mjs` / `update-recovery.mjs` | 文件锁、任务所有者与异常恢复 |

Linux systemd 下，事务与 npm 安装分属独立 transient unit。安装超时必须确认其 `KillMode=control-group` 单元已停止后才回滚。敏感环境以 `0600` 临时文件传递。正式安装中断时保留已有快照并阻止新安装，使用 `node scripts/recover-update.mjs` 显式恢复。成功更新默认保留最近 1 份快照，可改为 2 份。含 `failure.json` 的任务目录按诊断历史保留时长清理。

> **部署限制**：后台 worker/看护依赖 systemd **user** transient unit（Linux）或 detached 进程（macOS/Windows）。如果 dsh 以 system 级 systemd 服务运行且没有可用的 user manager，更新 worker 会留在宿主 service 的 cgroup 中，宿主退出时可能被 systemd 一并清理；Windows 宿主机若被一个 `KILL_ON_JOB_CLOSE` 的 Job Object 管理，detached 子进程也可能随宿主 Job 关闭而终止。这两种部署请改用用户级 unit/由 service 自身管理重启，或自行确保 worker 能脱离宿主生命周期。


启动器成功且看护确认初始化后，宿主才会退出。更新成功后，dsh web 的自动重启委托给包内的一次性看护 `dsh-watchdog once`：等宿主退出 → 等 3 秒 → 优先 `systemctl --user start dsh-web`，systemd 不可用才退回落 `dsh web --no-open` → 端口就绪后看护自动退出、零常驻。决策日志在 `$DSH_HOME/dsh-watchdog.log`。

- **重启账本与 attempt**：布防方在 `update-state.json.restart` 写入 `kind / target / attempt / fromNonce / phase`；新宿主启动时 `apply()` 把同一 `attempt` 的 `armed` 账本结账为 `done` 并记录 `bootNonce` 与磁盘版本，同时把 `result.restarting` 归一为 `false`。`/ready` 只承认与本次 `attempt`、`kind`、`target` 完全匹配的账本，旧尝试的失败/完成账本不会终止或污染新一次重试；没有匹配账本时，旧版本兼容回退还要求状态文件里的 `result.hostNonce` 与客户端 `from` 一致，不能凭任意旧 nonce 判就绪。
- **进程级身份**：`PROCESS_NONCE` / 启动时间保存在 `globalThis`（`Symbol.for("dsh-about.process-identity")`）上，DSH 的 HMR 在同一 PID 内重新求值宿主模块时不会换身份、不会误结账；`uptimeMs` 来自 `process.uptime()` 单调时长，客户端页面年龄用 `performance.now()` 比较。
- **客户端看门狗**：模块级看门狗按 `attempt` 绑定本次更新，只在发起更新的标签页布防；其它打开「关于」的标签页只显示进度，完成后提示手动刷新。看门狗按阶段计时：进入重启阶段（目标版本落盘/`/ready` 观测或收到 `restarting`）后 10 分钟，安装阶段总预算 60 分钟。`/update-status` 的空闲轮询、120 秒断连、重开「关于」页均不会撤掉仍在等待重启的看门狗；`version-mismatch` / `not-finalized` 连续确认后会转为手动处理提示。`/update-status` 返回的 `startedAt` 仍是任务开始时间（进程身份先展开，不能覆盖任务字段）。

- `bin/dsh-watchdog.mjs`（Node 主体）：三平台首选，node 是 dsh 运行时必有依赖；一次性看护使用系统已有的进程锁原语（Windows 命名 Mutex、macOS `lockf`、Linux `flock`），不引入 npm 依赖。原语在这台机器上不存在时（如未装 util-linux 的精简 POSIX 环境）回退到旧的 PID 标记文件逻辑，看护仍能拉起服务，不会静默退出。
- `bin/dsh-watchdog`（bash）：Linux 专用，覆盖「常驻 + systemd 用户服务」高级场景。
- **Linux + systemd 的特殊性**：看护进程放进独立 transient 单元（独立 cgroup）。实测宿主退出时 systemd 会清空 dsh-web 服务 cgroup 内的全部子进程，普通 detached 派生必死；transient 单元不受影响。更新后"白屏无人拉起"的根因即此。
- **macOS / Windows**：无 systemd，宿主 detached 派生 Node 看护。npm 优先由当前 Node 执行 npm CLI JS；Windows 在安装命令运行前将其加入 Job Object。命令退出或超时时，只有确认该作业中没有存活进程，才允许回滚；不能确认时保留快照。

## 兼容性

- Windows / macOS / Linux 三平台完整支持。`v1.8.2` 引入过的「即将停止支持 Windows/macOS」一次性提示已在 `v2.0.4` 移除（平台已适配，不再提示）。
- dsh CLI：0.1.2 起的 0.x 支持（`engines.dsh` 声明 `>=0.1.2-0 <1.0.0`；`dsh plugin add/remove` + `cordis.patch.yml` insert 层）。
- 已安装插件兼容性提示直接复用官方接口：运行期优先调用官方 `pluginManager.listBundles()` 的 `error.incompatible`（与官方插件栏同源）；服务不可用时加载 DSH 安装树里的 `@deepseek-ai/dsh-app-boot` 公开导出 `evaluatePluginCompatibility` / `readProfileVersionExemptions`；只有两者都不可用才退回本地实现。官方以后调整 `engines.dsh` / peer 规则、豁免格式或判定字段时会自动跟随。
- 本地兜底仍按官方语义实现：`engines.dsh` 优先于 peer，对照运行期 DSH 版本（预发布参与匹配，peer 的 `workspace:^` / `:~` / `:*` 代表运行期版本）；只扫描**当前活动 profile** 的已安装 bundle 插件（无法确定 profile 时 API 才显式回退遍历全部 profile），按安装树优先解析并覆盖共享 `profiles/node_modules`，支持 profile `compatibility.json` 的精确 `name@version` 豁免。更新预检加载**目标安装树**的官方判定函数，对照目标 DSH 版本。`profileContext.installAnchor` 与 `runtimeVersion` 优先于重新探测安装树；未提供 `profileContext`/环境变量时按官方 `dsh [--profile] <name>` 语法把首个位置参数当作 profile 名，而不是只认 web/desktop/headless/acp 白名单。
- 官方 `listBundles()` 把畸形清单（如 `engines.dsh` 非字符串）包成 `operation-error`；这类带 `Plugin manifest …` / `Invalid dsh runtime version …` 诊断的活跃 bundle 也会转成提示，与 app-boot 兜底及更新预检口径一致。官方 app-boot 加载失败不会永久缓存 `null`，下一次请求会重试。
- 客户端图机制分界：dsh **0.1.2 起**按「包自身 name」给插件建客户端启动图，之前的版本接受裸名。本插件从 2.0.0 起把包名统一为裸名 `dsh-about`。

## 官方桌面端（只读运行时）

官方 Windows/macOS 桌面端把 dsh 打包在只读 `app.asar` 内，版本随桌面应用整体更新（electron-updater 换安装包），与 npm 全局安装是两套东西。插件在宿主侧用两个信号判定这种形态（`desktopRuntimeInfo`）：

1. `process.versions.electron` 存在（Electron-as-Node 宿主）；
2. 下列任一决定性信号：`ctx.get("profileContext").packageManager` 存在（打包应用注入自带运行时）、`profileContext.name === "desktop"`（部分版本暴露 profile 身份），或运行中的 dsh 包根位于 `*.asar` 路径内。

两者同时成立即 `managed=true`，此时：

- `POST /dsh-about/update` 直接 `409 desktop-managed`（不再进入预检/安装），`GET /dsh-about/versions` 返回空列表，避免旧客户端或手调 API 触发对只读 `app.asar` 的写入与不可恢复的回滚；
- `POST /dsh-about/check` 只按官方 RC 通道（npm `latest/next`）判断是否有更新，alpha 等开发者预览版仅作为 `preview` 详情返回——官方桌面端跟随 RC、不安装预览版；
- 客户端「关于」变为只读展示：显示平台、当前版本（随桌面应用更新）、插件版本与版本更新记录，隐藏「检查更新 / 选择版本安装」；整块更新区（含更新源下拉、报错历史入口、历史失败诊断）都不渲染，也不再显示「桌面应用管理」卡片与页底小字，只在版本信息行下方保留一行说明（与上方各行同款分隔线单开一行、蓝字，引导文案放悬停提示）；
- 点击插件版本号仍会跳转到官方插件页面（Plugins → dsh-about），由官方页面处理插件更新；本插件界面不再自行发起插件安装。

`resolveInstallContext()` 额外拒绝 `*.asar` 内的包根，作为预检修复后仍可能触发写入的第二道防线。普通 npm/Node 宿主（含 Linux）`managed=false`，原有行为不变。

## 包名约定（重要）

从 2.0.0 起，本包统一使用裸名 **`dsh-about`**：npm 发布名、profile 依赖名、patch 层 entry `name`、客户端模块注册键和插件身份全部相同。

各位置的取值必须严格一致：

| 位置 | 取值 |
|---|---|
| `package.json` `name` | `dsh-about` |
| `cordis.patch.yml` insert 的 `name` | `dsh-about` |
| `lib/client.js` `load({ id })` 与 `PLUGIN_PKG` | `dsh-about` |
| `lib/index.js` `export const name`、路由前缀、设置分区 id | `dsh-about` |
| `cordis.patch.yml` insert 的 `id` | `dsh-about` |

> **为什么必须这样**：dsh 0.1.2+ 的 `@deepseek-ai/dsh-client-modules` 把插件纳入客户端启动图时，会严格比对「loader 条目名」与「包自身 name」，不一致就丢弃。若只改宿主侧不改客户端注册键，表现为 `/dsh-about/*` 路由正常但「关于」分区静默不渲染、无任何报错。
>
> `@yannzhou/dsh-about` 是 1.5.0–1.9.0 的历史 scoped 发布名，2.0.0 起不再更新；旧安装迁移见 `docs/INSTALL.md`。
