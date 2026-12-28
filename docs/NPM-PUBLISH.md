# 发布到 npm（维护者向）

包以 **裸名 `dsh-about`** 发布。这是官方「添加插件」输入框唯一能直接识别的名字：用户在 DSH 的
**Plugins → Add plugin** 输入 `dsh-about` 即可从 npm 安装。包结构符合从 npm 直接安装的官方形态：
`main` / `exports` / `dsh` 清单 / `files` 白名单 / `scripts` 齐全（无 `bin` 字段——内置看护脚本由
插件内部引用，不作为 CLI 对外暴露）。

> `@yannzhou/dsh-about` 是 1.5.0–1.9.0 的历史 scoped 发布名，从 2.0.0 起不再更新。发布
> `dsh-about@2.0.0` 后请在 npm 上标记 deprecated，提示旧用户迁移。

## 发布

**正常路径：推 tag，CI 自动发。** 合入 `main` 后推标签即可，不需要本地跑 `npm publish`：

```sh
git push origin main
git tag vX.Y.Z && git push origin vX.Y.Z
```

`.github/workflows/publish-npm.yml` 会在 tag 推上去后自动：校验 `tag == package.json.version` +
`docs/versions/vX.Y.Z.md` 存在 + 包名/patch/客户端注册键一致 + `npm run check` 通过 → 该版本没发过才
`npm publish` → 回读 npm 确认 → 建 GitHub Release（标题 = 纯版本号，正文 = 一行版本文档链接）。
任一校验不过就红叉，不会发出错版本；重复推 tag 或手工补跑（Actions → 发布到 npm → Run workflow）
都会识别「已发布」并跳过。

**一次性配置**：仓库 Settings → Secrets and variables → Actions → 新建 secret `NPM_TOKEN`，
值是 npm 网页生成的 Granular Access Token（Read and write、勾 Bypass 2FA、包权限覆盖 `dsh-about`）。
如果 npm 的 granular token 只能按 scope 勾选、无法选中未 scoped 的 `dsh-about`，可以改用
**All packages** 范围。当前 workflow 仍以 `NPM_TOKEN` 发布，同时会请求 OIDC token 生成 npm provenance（`--provenance`）；要完全改用 npm Trusted Publishing，需要把 workflow 里的 `NODE_AUTH_TOKEN` 环境变量移除并按 npm 控制台配置发布者。没配这个 secret，CI 会在发布步骤失败。

**手工兜底**（CI 挂了 / 临时没配 secret）：

```sh
# 1) 确认已登录（whoami 应为 yannzhou）
npm whoami

# 2) 发布（publishConfig 已写为 public；未 scoped 包默认就是公开的）
npm publish --registry=https://registry.npmjs.org
```

## 发布后

CI 已自动建好 GitHub Release（插件「版本更新记录」拉的就是 GitHub Releases，只发 npm 不建 Release
用户端看不到新版本）。手工发布时记得自己补上：

```sh
gh release create vX.Y.Z --title vX.Y.Z \
  --notes "版本说明见 [docs/versions/vX.Y.Z.md](https://github.com/YannZhou/dsh-about/blob/main/docs/versions/vX.Y.Z.md)"
```

无论哪条路径，都回读一次确认：`npm view dsh-about version`、`gh release view vX.Y.Z`。

## 验证（匿名可查可装即成功）

```sh
npm view dsh-about version        # 应输出版本号
dsh plugin --profile web add dsh-about   # 匿名安装应成功
```

> 不要用 `npm install -g` 验证：那会装到全局 npm 目录，与 dsh 的 profile 安装无关，且可能触发权限问题。

## 已知注意点

- **发布后 24 小时内，pnpm 默认安装会回退到旧版**：pnpm 的 minimumReleaseAge 门禁认为新版本太年轻，
  静默保留上一版本且不报错。要立刻验证最新版，请显式指定版本：`dsh plugin add dsh-about@X.Y.Z`。
- **包名只有一个**：从 2.0.0 起 `package.json.name`、`cordis.patch.yml` 的 entry `name`、
  `lib/client.js` 的 `load({ id })` 和 `PLUGIN_PKG` 全部是 `dsh-about`。发布前核对四处一致；
  dsh 0.1.2+ 按包名建客户端图，不一致会导致「关于」分区静默不渲染（路由正常、无报错）。
- **旧 scoped 包**：`@yannzhou/dsh-about` 只保留历史版本，不再发布新版本；旧用户迁移命令见
  [docs/INSTALL.md](./INSTALL.md) 与版本说明。2.0.0 发布后执行一次：

  ```sh
  npm deprecate '@yannzhou/dsh-about@*' '已迁移到 dsh-about，请执行 dsh plugin add dsh-about'
  ```

## 随包发布的文档

`package.json` 的 `files` 白名单包含 `README.md`、`RELEASE.md`、`AI-INSTALL.md`、`LICENSE`、`assets/`、`docs/`、
`screenshots.json`（市场详情截图声明，列出 `assets/dsh-about.png`；awesome-dsh-plugin 夜间构建会读取它，供 dsh-market 卡片与详情展示）、`locale/`、`icon.svg`、`test/`（供包内自检），随 npm 包一并分发。
