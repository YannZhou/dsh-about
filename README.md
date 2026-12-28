# dsh-about

作者：[@YannZhou](https://github.com/YannZhou)

在 DeepSeek Harness 的设置中心添加「关于」页面。

## 功能

- 查看 DSH 和 dsh-about 的当前版本，前往插件页更新 dsh-about。
- 检查 DSH 稳定版和预发布版更新，查看已安装插件的兼容性提示。
- 在 npm 官方源、国内镜像和本地配置之间切换，测试各源延迟。
- 选择 DSH 版本安装，更新完成后自动重启并刷新页面。
- 查看最近 10 条 GitHub 更新记录和 npm 发布状态，支持 GitHub 在线认证或令牌认证。
- 查看更新失败历史，复制诊断信息。
- 设置诊断历史保留时长和旧版完整快照保留份数。

官方桌面版由桌面应用负责更新。

## 安装

前提：已安装 DeepSeek Harness。安装本插件有两种方式，任选其一：

1. **复制仓库链接交给 AI**：复制 `https://github.com/YannZhou/dsh-about` 发给你的 AI，让它帮你安装。
2. **在官方插件侧边栏安装**：在 DeepSeek Harness 左侧的插件侧边栏点击「添加插件」，直接输入 `dsh-about` 安装。

装完刷新 `dsh web`（默认 http://127.0.0.1:3080），打开 **设置 → 关于** 就能看到。

> 更完整的安装、验证、卸载与故障排查见 [安装手册](docs/INSTALL.md)。

## 卸载

推荐直接在 DeepSeek Harness 左侧的插件侧边栏点击「卸载」。官方卸载会移除 profile 依赖、挂载层与客户端模块；运行中的宿主随后会自动清理本插件写入的 `$DSH_HOME/dsh-about/` 运行期数据（版本记录缓存、更新源、GitHub token、更新状态/失败记录/快照/任务）、看护日志与锁文件以及残留的包实体/回退镜像，不把残留留给用户。没有其他 profile 仍声明本插件、且没有正在进行的更新/恢复任务或活动看护时才会删除；否则保留共享数据。

若使用命令行卸载（pnpm 不会执行依赖包的 `postuninstall` 生命周期），请在完整项目目录补跑一次清理脚本：POSIX 用 `bash scripts/uninstall.sh`，Windows 用 `node scripts/uninstall.mjs`。两个入口与宿主自动清理共用同一份判断逻辑。

> 用户级 `~/.npmrc` 中保护 `dsh` 本体手动升级的 `allow-scripts` 白名单默认保留（不删掉它，否则下次手动升级 dsh 可能缺原生模块）；确实要一并清掉时用 `DSH_ABOUT_NPMRC_CLEANUP=1` 运行清理脚本。

**旧 scoped 安装迁移**：如果之前装的是 `@yannzhou/dsh-about`，请先卸载 `@yannzhou/dsh-about`，再按上面的安装方式安装 `dsh-about`。

## 更多文档

| 文档 | 内容 |
|---|---|
| [安装手册](docs/INSTALL.md) | 完整安装 / 验证 / 卸载 / 故障排查 |
| [架构说明](docs/ARCHITECTURE.md) | 架构简介与安全性设计 |
| [逻辑与流程图](docs/FLOW.md) | 从安装、宿主启动、页面渲染到检查更新 / 一键更新 / 插件版本跳转官方插件页面全链路流程图与端点速查 |
| [发布说明](docs/NPM-PUBLISH.md) | 发布到 npm（维护者向） |
| [版本文档](docs/versions/README.md) | 每个已发布版本的详细说明（Release 页正文只引导到这里） |
| [发布流程](RELEASE.md) | 版本发布规矩、Release 文案格式与发布前检查清单（维护者向） |

## License

MIT © YannZhou
