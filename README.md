# dsh-about

作者：[@YannZhou](https://github.com/YannZhou)

DeepSeek Harness 设置中心「关于」分区插件：查看版本、检查更新、一键更新、看版本更新记录；也能看到**本插件自己的版本**并在有新版时一键更新它。


## 功能

- **版本信息**：平台、当前 dsh 版本与插件版本一目了然；作者署名与 GitHub 项目主页图标并排放在页面右上角。
- **检查更新**：自动对比官方最新版和预发布版，带分级提示，不盲目推荐。
- **一键更新**：选定更新源直接安装，装完自动重启 dsh web；Linux、macOS 与 Windows 的 npm 全局安装都可用，无常驻进程。**官方桌面端不提供「一键更新 DSH」**（运行时打包在只读 `app.asar` 内、随桌面应用整体更新）：「关于」只展示版本与更新记录，并在版本信息行下方用一行蓝字说明「检测到当前环境为桌面应用，更新由桌面应用管理」（与上方各行同款分隔线单开一行；怎么更新见该行悬停提示），页面不再出现更新源、历史失败诊断等区块。
- **更新源切换**：官方源 / 国内镜像 / 跟随本地配置，下拉即切，点击即可实测延迟（官方桌面端由桌面应用整体更新，不展示更新源）。
- **镜像缺包自动回退**：所选镜像尚未同步目标版本新增的依赖包或版本（npm E404 / ETARGET）时，隔离预检会自动改用官方源重试；通过后正式安装沿用官方源，并在诊断中标注回退原因，不再因为镜像同步延迟卡住整次更新。
- **版本更新记录**：官方发布的最新 10 条记录，中文显示，默认收起，每天自动拉取并缓存到本地。匿名调用 GitHub 受 60 次/小时（按出口 IP）限制、共享出口容易被打满而报「拉取失败」——「关于」面板可配置 GitHub token（含测试连接与配额回显），配置后按账号计 5000 次/小时，未配置时行为与从前完全一致。面板里有**在线认证 / 自定义**两个入口：在线认证走 GitHub 设备码授权（点「开始认证」自动打开授权页，输入页面上的一次性码即可，token 由插件直接保存，无需手动复制），也可以自行粘贴 PAT；未认证时面板会提示出口 IP 的 60 次/小时限制。桌面端仍展示同一份更新记录，但 alpha 等开发者预览版会标注「桌面端不安装」——官方桌面端跟随 RC 通道更新。
- **发布同步检测**：代码已发布而 npm 还没跟上时明确提示，npm 发布后提示自动消失。
- **插件自身版本与自更新**：显示 dsh-about 当前版本；npm 上有新版时，版本号旁与「关于」导航项右上角出现小红点，点版本号即可一键更新插件（走 `dsh plugin add`）。npm/CLI 宿主装完自动重启；**官方桌面端装完不自动重启**，提示「退出并重新打开 DeepSeek Harness 才会加载新插件」。**更新 DSH 前会提醒先更新插件**——新版 DSH 下旧插件可能失效，届时就没法再发起更新了。
- **更新结果可信**：安装时的重启完成判定同时校验**进程身份**（进程级随机 nonce）、**本次更新 attempt** 与宿主重启账本，不会被「已装好新版但还没退出的旧进程」或上一次失败/完成的旧账本冒充；重启阶段 10 分钟内未就绪会给出明确提示，长安装不会提前耗尽重启预算。
- **报错历史**：主面板只常驻最新一条仍需处理的更新失败，其余待处理记录自动进入「检查更新」右侧感叹号的报错历史；目标版本已被当前版本覆盖的旧记录以灰色标记保留，历史中最多展示最近 20 条，可查看详情或复制诊断，未处理记录保持亮色（官方桌面端只展示版本信息，不展示报错历史与历史失败诊断）。
- **升级后自动刷新与白屏自救**：刷新由模块作用域的看门狗负责，**关闭设置面板或切到其它分区也不会停止**。它通过 `/dsh-about/ready` 等**新进程**（目标版本 + 进程 nonce 已变化 + 账本已结账）就绪后刷新当前页面，同时保留页面崩成空白时的自救能力；布防记录按标签页写入 sessionStorage，只有发起更新的标签页会自动刷新。后台标签页会在恢复可见/聚焦时补探，手动刷新过的页面会通过单调时长比较识别为“已是新版”而不再多刷一次。
- **已安装插件兼容性提示**：优先复用官方 `pluginManager.listBundles()` 的判定，服务不可用时回退官方 `app-boot` 判定函数，最后才用本地实现；覆盖 `engines.dsh` 优先、运行期版本比对、活动 profile、共享/链接安装树与 `compatibility.json` 精确版本豁免。提示会在聚焦/恢复可见/30 秒周期刷新，修复或卸载插件后无需重开页面。
- **本地源码安装的保护**：若插件是 `link:` / `file:` 方式装的（开发态），自更新会拒绝执行并说明原因，不会把你的源码目录替换成 npm 包。

## 安装

前提：已安装 DeepSeek Harness（`npm i -g @deepseek-ai/dsh`）。Node 版本需满足你所装 DSH 的要求（例如 DSH 0.3.0-rc.2 要求 `^24.22.3 || >=26.13.1`）；本插件自身代码要求 Node ≥ 18。

> [!IMPORTANT]
> **npm ≥ 12 / npm 11.19+ 用户注意**：npm 12 默认拦截依赖的安装脚本，npm 11.19
> 起也把该机制回移到 11.x。dsh 带有原生模块
> （fs-ext、koffi、node-pty 等），被拦截会缺编译产物，装完 dsh 打不开
> （报 `Cannot find module '.../build/Release/fs_ext.node'`）。放行用 npm **官方**的
> `allow-scripts` 机制。
>
> ⚠️ **不要再用 `--dangerously-allow-all-scripts`**：npm 已公告移除该开关，
> 而给 npm 传它不认识的旗标会**直接报错退出**（`EUNKNOWNCONFIG`），不是忽略。
>
> 一次性写进用户配置（推荐，之后手动升级都安全）：
> ```sh
> npm config set allow-scripts=fs-ext,koffi,node-pty,protobufjs,@google/genai,@deepseek-ai/dsh-subprocess-local --location=user
> npm install -g @deepseek-ai/dsh@latest
> ```
> 只想放行这一次：
> ```sh
> npm install -g --allow-scripts=fs-ext,koffi,node-pty,protobufjs,@google/genai,@deepseek-ai/dsh-subprocess-local @deepseek-ai/dsh@latest
> ```
> 本插件「一键更新」已内置同样处理（官方 `--allow-scripts` + 安装后自动校验、不健康自动重装），
> 直接用即可，无需手动。插件每次启动还会扫描 dsh 实际依赖树，把其中带 install 脚本的包
> 以白名单形式追加进你的 `~/.npmrc`（只追加、不动其它配置，写前自动备份）——
> 手动执行 `npm install -g @deepseek-ai/dsh` 升级同样安全。
> 若 dsh 已经打不开：先按上面配好 `allow-scripts`，再 `--force` 重装当前版本即可修复。

> [!IMPORTANT]
> **最省事的装法：把仓库地址直接扔给你的 AI，让它帮你装。** 你只需要说一句"帮我装这个插件"。
> 想自己动手的话，下面二选一：

```sh
# 方式一：npm（官方「添加插件」里直接输入包名 dsh-about 即可）
dsh plugin --profile web add dsh-about

# 方式二：GitHub 安装
dsh plugin --profile web add "git+https://github.com/YannZhou/dsh-about.git"
```

装完刷新 `dsh web`（默认 http://127.0.0.1:3080），打开 **设置 → 关于** 就能看到。

> 也可以在 DSH 官方 **Plugins → Add plugin** 输入框直接输入 `dsh-about` 从 npm 安装本包。

## 卸载

```sh
dsh plugin --profile web remove dsh-about
```

> **旧 scoped 安装迁移**：如果之前装的是 `@yannzhou/dsh-about`，请先
> `dsh plugin --profile web remove @yannzhou/dsh-about`，再按上面的 npm 方式安装 `dsh-about`；
> 运行期数据（`$DSH_HOME/dsh-about/`）会保留。
> 当前 npm 7+ 与 pnpm 不会自动执行依赖包的 `postuninstall` 生命周期，`dsh plugin remove` 只是转发给 pnpm，因此正常卸载后**需要手动补跑清理脚本**：POSIX 用 `bash scripts/uninstall.sh`，Windows 用 `node scripts/uninstall.mjs`（两者清理目标与安全判断一致，详见 [docs/INSTALL.md](./docs/INSTALL.md)「卸载」）。清理脚本会在没有其他 profile 使用、没有更新/恢复/看护任务时才删除运行期数据（包括 `$DSH_HOME/dsh-about/auth.json` 中的 GitHub token）。

## 更多文档

| 文档 | 内容 |
|---|---|
| [安装手册](docs/INSTALL.md) | 完整安装 / 验证 / 卸载 / 故障排查 |
| [架构说明](docs/ARCHITECTURE.md) | 架构简介与安全性设计 |
| [逻辑与流程图](docs/FLOW.md) | 从安装、宿主启动、页面渲染到检查更新 / 一键更新 / 插件自更新的全链路流程图与端点速查 |
| [发布说明](docs/NPM-PUBLISH.md) | 发布到 npm（维护者向） |
| [版本文档](docs/versions/README.md) | 每个已发布版本的详细说明（Release 页正文只引导到这里） |
| [发布流程](RELEASE.md) | 版本发布规矩、Release 文案格式与发布前检查清单（维护者向） |

## License

MIT © YannZhou
