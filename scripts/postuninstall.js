// dsh-about 运行期数据清理入口（package.json "scripts".postuninstall 与
// scripts/uninstall.mjs / uninstall.sh 共用）。
// 注意：当前 npm 7+ 与 pnpm 不会再执行依赖包的 postuninstall 生命周期，
// `dsh plugin remove` 只是把参数转发给 pnpm，因此正常卸载后需要手动执行
// `node scripts/uninstall.mjs`（Windows）或 `bash scripts/uninstall.sh`（POSIX）才能真正清理。
// 职责：无人使用且无活动/恢复任务时清理插件运行期数据；保留共享使用的数据。
// 本脚本只清理 dsh-about / dsh-watchdog 明确写入的路径，绝不越界删除用户数据。
import { rmSync, existsSync, readdirSync, lstatSync, readFileSync, writeFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { secureBackup, writeSecretFile } from "../lib/secure-file.mjs";
import { readUpdateStatus, ownerAlive, readJson } from "../lib/update-state.mjs";
import { spawnSync } from "node:child_process";

const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const targets = [
	path.join(home, "dsh-about"), // 插件数据目录（版本记录缓存 releases-cache.json / 更新源 source.json）
	path.join(home, "dsh-about-restart.log"), // 旧版内嵌看护遗留日志
	path.join(home, "dsh-watchdog.log"), // once 一次性看护决策日志
	path.join(home, ".dsh-watchdog.lock"), // 常驻看护单实例锁（如有）
	path.join(home, ".dsh-watchdog-once.lock"), // once 锁（如有）
	path.join(home, ".dsh-watchdog-once.lock.guard"), // once 内核锁 guard（如有）
	path.join(home, ".dsh-watchdog.lock.guard") // 常驻看护 guard（如有）
];

let cleaned = 0;
// ── 残留的包实体目录：pnpm remove 之后插件实体可能残留在三类位置 ──
//   1) <profile>/node_modules/dsh-about（当前裸名）或 node_modules/@yannzhou/dsh-about（旧 scoped）
//   2) <profile>/.dsh-module-fallback/node_modules/<name>（该 profile 的模块回退镜像）
//   3) $DSH_HOME/profiles/node_modules/<name>（跨 profile 共享的模块回退镜像；
//      只随 dsh-install 依赖闭包自动维护，本包不在闭包内故从不会被自动清理）
// 清理守则（绝不越界删用户数据）：仅当「没有任何」profile 的 package.json 仍声明
// 本包（dependencies/devDependencies 与 dsh.profile.bundles 均无）时才删除。
// 本钩子由 `dsh plugin remove`（pnpm remove）触发，此时 bundles 已对账，判断才准确。
//
// 包名双形态：当前裸名 dsh-about 与旧 scoped @yannzhou/dsh-about。清理时两种形态的
// 实体目录都要考虑，判断「是否仍在声明」必须命中两者。
const PACKAGE_NAMES = ["dsh-about", "@yannzhou/dsh-about"];
function manifestDeclares(manifest) {
	try {
		const text = readFileSync(manifest, "utf8");
		JSON.parse(text); // Invalid manifests must conservatively retain shared data.
		// 命中任何形式的包名（scoped 串前导是 "/" 而非引号，故用子串 includes 命中两者；
		// 每个候选都带引号，避免误命中 null/裸串形式的相邻文本）
		return PACKAGE_NAMES.some((name) => text.includes(`"${name}"`));
	} catch {
		return true; // 清单读不到时保守保留，绝不误删
	}
}

const profilesRoot = path.join(home, "profiles");
let profiles;
try {
	profiles = readdirSync(profilesRoot, { withFileTypes: true })
		.filter((entry) => { try { return statSync(path.join(profilesRoot, entry.name)).isDirectory(); } catch { return false; } })
		.map((entry) => path.join(profilesRoot, entry.name))
		.filter((dir) => existsSync(path.join(dir, "package.json")));
} catch {
	profiles = [];
	// An unreadable profile tree must not authorize deletion.
	if (existsSync(profilesRoot)) profiles.push(profilesRoot);
}

const sharedManifests = [path.join(home, "package.json"), path.join(profilesRoot, "package.json")].filter(existsSync);
const stillDeclared = [...profiles.map((dir) => path.join(dir, "package.json")), ...sharedManifests].some(manifestDeclares);
const directory = path.join(home, "dsh-about");
const status = readUpdateStatus(directory);
const updateLockFile = path.join(directory, "update.lock");
let liveUpdateLock = false;
if (existsSync(updateLockFile)) {
	try {
		const lock = readJson(updateLockFile);
		liveUpdateLock = Date.now() - statSync(updateLockFile).mtimeMs < 20000 || Boolean(lock && ownerAlive(lock.owner));
	} catch {
		liveUpdateLock = true;
	}
}
const activeWatchdog = [".dsh-watchdog.lock", ".dsh-watchdog-once.lock", ".dsh-watchdog-once.lock.guard", ".dsh-watchdog.lock.guard"].some((name) => {
	const file = path.join(home, name);
	try {
		const text = readFileSync(file, "utf8").trim();
		if (text !== "") {
			const holder = /^\d+$/.test(text) ? { pid: Number(text) } : JSON.parse(text).owner;
			return ownerAlive(holder);
		}
		// bash 看护的 flock 锁文件内容为空：用 flock 试锁判断是否仍被持有；
		// 不能因为「文件存在」就永远阻塞卸载清理。
		if (process.platform !== "win32") {
			const probe = spawnSync("flock", ["-n", file, "true"], { timeout: 1500, windowsHide: true });
			return probe.error !== undefined || probe.status !== 0;
		}
		return true;
	} catch { return existsSync(file); }
});
const activeTask = status.inProgress || status.needsRecovery || liveUpdateLock || activeWatchdog;
if (stillDeclared || activeTask) {
	process.stdout.write("[dsh-about] 保留共享数据（仍有 profile 声明、更新待恢复或看护正在运行）。\n");
} else {
	for (const target of targets) {
		try {
			if (existsSync(target)) {
				rmSync(target, { recursive: true, force: true });
				cleaned += 1;
				process.stdout.write(`[dsh-about] 已清理残留: ${target}\n`);
			}
			} catch (error) {
				process.stdout.write(`[dsh-about] 清理 ${target} 失败(已忽略): ${String(error.message)}\n`);
			}
		}
		// 看护在异常路径下可能留下含完整环境变量的 systemd-run 载荷文件。
		try {
			for (const name of readdirSync(home)) {
				if (!/^\.dsh-watchdog-launch-.+\.(?:json|sh)$/.test(name)) continue;
				const file = path.join(home, name);
				rmSync(file, { force: true });
				cleaned += 1;
				process.stdout.write(`[dsh-about] 已清理残留: ${file}\n`);
			}
		} catch { /* 目录不存在或不可读时跳过 */ }
	}


function removeIfUnused(entityDir, describe) {
	if (activeTask) return;
	let isLink = false;
	let exists;
	try {
		const entry = lstatSync(entityDir);
		exists = true;
		isLink = entry.isSymbolicLink();
	} catch {
		return; // 不存在或读不到 → 无需清理，静默
	}
	if (!exists && !isLink) return;
	try {
		rmSync(entityDir, { recursive: true, force: true });
		cleaned += 1;
		process.stdout.write(`[dsh-about] 已清理残留: ${entityDir} (${describe})\n`);
	} catch (error) {
		process.stdout.write(`[dsh-about] 清理 ${entityDir} 失败(已忽略): ${String(error.message)}\n`);
	}
}

// 1) 各 profile 自身 node_modules（对 scoped 与裸名两种形态各探一次）
for (const dir of profiles) {
	const manifest = path.join(dir, "package.json");
	if (manifestDeclares(manifest)) continue;
	for (const name of PACKAGE_NAMES) {
		removeIfUnused(path.join(dir, "node_modules", name), "remove 后遗留的包实体目录");
	}
}

// 2) 各 profile 的 .dsh-module-fallback 回退镜像
for (const dir of profiles) {
	const manifest = path.join(dir, "package.json");
	if (manifestDeclares(manifest)) continue;
	for (const name of PACKAGE_NAMES) {
		removeIfUnused(path.join(dir, ".dsh-module-fallback", "node_modules", name), "profile 模块回退镜像");
	}
}

// 3) 跨 profile 共享回退镜像：任一 profile 仍声明即保留；两种形态各探一次
for (const name of PACKAGE_NAMES) {
	const sharedMirror = path.join(profilesRoot, "node_modules", name);
	const sharedExists = existsSync(sharedMirror) || lstatSyncSafe(sharedMirror);
	if (stillDeclared && sharedExists) {
		process.stdout.write(`[dsh-about] 保留（仍有 profile 声明）: ${sharedMirror}\n`);
	} else {
		removeIfUnused(sharedMirror, "共享模块回退镜像");
	}
}

function lstatSyncSafe(p) {
	try {
		return lstatSync(p).isSymbolicLink();
	} catch {
		return false;
	}
}
// ── npm ≥ 12 的 allow-scripts 白名单（写在**用户级** ~/.npmrc）──
// 插件运行期（仅当 npm ≥ 12）会往用户级 .npmrc 追加 dsh 原生依赖的 allow-scripts
// 条目，让「用户手动 npm install -g 升级 dsh」也能跑通原生模块的安装脚本。
//
// 为什么是用户级而不是 profile 级：npm 自己的官方建议就是
// `npm config set allow-scripts=... --location=user`，且**用户级是唯一对
// `npm install -g` 生效的层**——profile 级 .npmrc 只在 dsh 自己的安装流程里被读到，
// 改过去会把「手动升级」这条兜底路径打断（取舍结论见交付包 §4-L3）。
//
// 卸载时**默认保留**这些条目：它们保护的是 dsh 本体的手动升级，
// 删掉会让用户下次 `npm install -g @deepseek-ai/dsh` 因脚本被拦而装出坏掉的 dsh。
// 确实要清干净（例如连 dsh 也一并卸载了）时显式开：
//     DSH_ABOUT_NPMRC_CLEANUP=1 dsh plugin --profile web remove dsh-about
// 清理只动「本插件已知的 dsh 原生依赖包名」，用户自己的其它 allow-scripts 条目、
// 以及 registry 凭据等一律原样保留；改写前先备份。
// ⚠️ 包名清单与 lib/index.js 的 DSHA_KNOWN_NATIVE_DEPS 保持一致（那不能直接 import：
//    本脚本由卸载流程直接执行，引入 lib/index.js 会连带拉起宿主侧依赖）。
const DSHA_NATIVE_DEPS = ["fs-ext", "koffi", "node-pty", "protobufjs", "@google/genai", "@deepseek-ai/dsh-subprocess-local"];
const DSHA_ALLOW_MARK_PREFIX = "# dsh-about: npm>=12 allow-scripts";

/** 按需清理本插件写进用户 .npmrc 的 allow-scripts 条目（返回清理项数，0 表示未改动）。 */
function cleanAllowScriptsEntries() {
	const rcPath = process.env.NPM_CONFIG_USERCONFIG || process.env.npm_config_userconfig || path.join(os.homedir(), ".npmrc");
	let raw;
	try {
		raw = readFileSync(rcPath, "utf8");
	} catch {
		return 0; // 没有 .npmrc，无事可做
	}
	const remove = new Set(DSHA_NATIVE_DEPS);
	const entries = [];
	let touched = false;
	for (const line of raw.split(/\r?\n/)) {
		if (line.trim().startsWith(DSHA_ALLOW_MARK_PREFIX)) {
			entries.push({ text: line, kind: "mark" });
			touched = true;
			continue;
		}
		const m = /^(\s*allow-scripts)(\s*\[\s*\])?(\s*=\s*)(.*?)(\s*)$/.exec(line);
		if (m === null) {
			entries.push({ text: line, kind: "line" });
			continue;
		}
		const names = m[4].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter((s) => s !== "");
		const left = names.filter((n) => !remove.has(n));
		if (left.length === names.length) {
			entries.push({ text: line, kind: "line" }); // 与本插件无关的条目，原样保留
			continue;
		}
		touched = true;
		entries.push(left.length === 0 ? null : { text: `${m[1]}${m[2] ?? ""}${m[3]}${left.join(",")}${m[5] ?? ""}`, kind: "line" });
	}
	if (!touched) return 0;
	// 标记注释描述的就是「本插件写入的 dsh 原生依赖条目」：既然这次已经拆掉了自己的条目，
	// 标记就一并去掉，不留下悬空/误导的注释。
	const next = entries.filter((e) => e !== null && e.kind !== "mark").map((e) => e.text).join("\n");
	if (next === raw) return 0;
	try {
		const backup = `${rcPath}.dsh-about-uninstall.bak-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`;
		secureBackup(backup, raw);
		writeSecretFile(rcPath, next);
		return 1;
	} catch {
		return 0;
	}
}

if (!stillDeclared && !activeTask && /^(1|on|true|yes)$/i.test(String(process.env.DSH_ABOUT_NPMRC_CLEANUP ?? "").trim())) {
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
	cleaned > 0
		? `[dsh-about] 卸载完成：已清理 ${cleaned} 项运行期残留。\n`
		: "[dsh-about] 卸载完成：未发现插件运行期残留。\n"
);
process.stdout.write("[dsh-about] 提示：若曾手动执行过 `cp bin/dsh-watchdog ~/.local/bin/`，请自行删除该文件（插件本身使用包内副本，不受影响）。\n");
