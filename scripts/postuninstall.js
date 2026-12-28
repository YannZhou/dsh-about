// dsh-about 运行期数据清理入口（package.json "scripts".postuninstall 与
// scripts/uninstall.mjs / uninstall.sh 共用；核心逻辑位于 lib/uninstall-cleanup.mjs）。
// 注意：当前 npm 7+ 与 pnpm 不会再执行依赖包的 postuninstall 生命周期，
// `dsh plugin remove` 只是把参数转发给 pnpm，因此用命令行卸载后需要手动执行
// `node scripts/uninstall.mjs`（Windows）或 `bash scripts/uninstall.sh`（POSIX）才能真正清理。
// 官方插件侧边栏卸载由运行中的宿主自动执行同一份清理逻辑（HMR 卸载钩子），无需手动脚本。
// 职责：无人使用且无活动/恢复任务时清理插件运行期数据；保留共享使用的数据。
// 本脚本只清理 dsh-about / dsh-watchdog 明确写入的路径，绝不越界删除用户数据。
import { cleanUninstalled, cleanAllowScriptsEntries } from "../lib/uninstall-cleanup.mjs";

const result = cleanUninstalled();

// ── npm ≥ 12 的 allow-scripts 白名单（写在**用户级** ~/.npmrc）──
// 插件运行期（仅当 npm ≥ 12）会往用户级 .npmrc 追加 dsh 原生依赖的 allow-scripts
// 条目，让「用户手动 npm install -g 升级 dsh」也能跑通原生模块的安装脚本。
//
// 卸载时**默认保留**这些条目：它们保护的是 dsh 本体的手动升级，
// 删掉会让用户下次 `npm install -g @deepseek-ai/dsh` 因脚本被拦而装出坏掉的 dsh。
// 确实要清干净（例如连 dsh 也一并卸载了）时显式开：
//     DSH_ABOUT_NPMRC_CLEANUP=1 dsh plugin --profile web remove dsh-about
// 清理只动「本插件已知的 dsh 原生依赖包名」，用户自己的其它 allow-scripts 条目、
// 以及 registry 凭据等一律原样保留；改写前先备份。
if (!result.stillDeclared && !result.activeTask && /^(1|on|true|yes)$/i.test(String(process.env.DSH_ABOUT_NPMRC_CLEANUP ?? "").trim())) {
	const n = cleanAllowScriptsEntries();
	process.stdout.write(
		n > 0
			? "[dsh-about] 已按 DSH_ABOUT_NPMRC_CLEANUP 清理用户 .npmrc 里的 allow-scripts 条目（已备份原文件）。\n"
			: "[dsh-about] DSH_ABOUT_NPMRC_CLEANUP 已开启，但 .npmrc 里没有本插件写入的 allow-scripts 条目。\n"
	);
} else {
	process.stdout.write(
		"[dsh-about] 提示：用户 .npmrc 里的 allow-scripts 白名单（如有）**已保留**——\n" +
			"           它保护的是「手动 npm install -g 升级 dsh」这条路，删掉会让下次升级装出缺原生模块的 dsh。\n" +
			"           确实要一并清掉时：DSH_ABOUT_NPMRC_CLEANUP=1 dsh plugin remove dsh-about\n"
	);
}

process.stdout.write(
	result.cleaned > 0
		? `[dsh-about] 卸载完成：已清理 ${result.cleaned} 项运行期残留。\n`
		: "[dsh-about] 卸载完成：未发现插件运行期残留。\n"
);
process.stdout.write("[dsh-about] 提示：若曾手动执行过 `cp bin/dsh-watchdog ~/.local/bin/`，请自行删除该文件（插件本身使用包内副本，不受影响）。\n");
