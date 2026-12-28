// dsh-about 运行期残留清理核心（手动卸载脚本与宿主自动卸载清理共用）。
// 职责：无人使用且无活动/恢复任务时清理插件运行期数据；保留共享使用的数据。
// 本模块只清理 dsh-about / dsh-watchdog 明确写入的路径，绝不越界删除用户数据。
import { rmSync, existsSync, readdirSync, lstatSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { secureBackup, writeSecretFile } from "./secure-file.mjs";
import { readUpdateStatus, ownerAlive, readJson } from "./update-state.mjs";
import { spawnSync } from "node:child_process";

export const PACKAGE_NAMES = ["dsh-about", "@yannzhou/dsh-about"];
export const DSHA_NATIVE_DEPS = ["fs-ext", "koffi", "node-pty", "protobufjs", "@google/genai", "@deepseek-ai/dsh-subprocess-local"];
export const DSHA_ALLOW_MARK_PREFIX = "# dsh-about: npm>=12 allow-scripts";

export function defaultHome() {
	return process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

export function manifestDeclares(manifest) {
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

function readProfiles(home) {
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
	return { profilesRoot, profiles };
}

/** 任一 profile 或共享清单是否仍声明本插件（清理与自动清理都要据此保守判断）。 */
export function isPackageStillDeclared(home = defaultHome()) {
	const { profilesRoot, profiles } = readProfiles(home);
	const sharedManifests = [path.join(home, "package.json"), path.join(profilesRoot, "package.json")].filter(existsSync);
	return [...profiles.map((dir) => path.join(dir, "package.json")), ...sharedManifests].some(manifestDeclares);
}

function lstatSyncSafe(p) {
	try {
		return lstatSync(p).isSymbolicLink();
	} catch {
		return false;
	}
}

/** 按需清理本插件写进用户 .npmrc 的 allow-scripts 条目（返回清理项数，0 表示未改动）。 */
export function cleanAllowScriptsEntries(env = process.env) {
	const rcPath = env.NPM_CONFIG_USERCONFIG || env.npm_config_userconfig || path.join(os.homedir(), ".npmrc");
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

/** 清理不再被任何 profile 声明、且没有活动更新/恢复/看护的插件运行期残留。
 *  @param options.home - DSH 家目录；默认取 DSH_HOME 或 ~/.dsh。
 *  @param options.write - 日志输出函数；默认写入 stdout（手动卸载脚本用）。
 *  @returns 清理摘要：保留原因与清理项数。
 */
export function cleanUninstalled({ home = defaultHome(), write = (text) => { process.stdout.write(text); } } = {}) {
	const targets = [
		path.join(home, "dsh-about"), // 插件数据目录（版本记录缓存 / 更新源 / 更新快照与任务）
		path.join(home, "dsh-about-restart.log"), // 旧版内嵌看护遗留日志
		path.join(home, "dsh-watchdog.log"), // once 一次性看护决策日志
		path.join(home, ".dsh-watchdog.lock"), // 常驻看护单实例锁（如有）
		path.join(home, ".dsh-watchdog-once.lock"), // once 锁（如有）
		path.join(home, ".dsh-watchdog-once.lock.guard"), // once 内核锁 guard（如有）
		path.join(home, ".dsh-watchdog.lock.guard") // 常驻看护 guard（如有）
	];
	const { profilesRoot, profiles } = readProfiles(home);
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
	let cleaned = 0;
	if (stillDeclared || activeTask) {
		write("[dsh-about] 保留共享数据（仍有 profile 声明、更新待恢复或看护正在运行）。\n");
	} else {
		for (const target of targets) {
			try {
				if (existsSync(target)) {
					rmSync(target, { recursive: true, force: true });
					cleaned += 1;
					write(`[dsh-about] 已清理残留: ${target}\n`);
				}
			} catch (error) {
				write(`[dsh-about] 清理 ${target} 失败(已忽略): ${String(error.message)}\n`);
			}
		}
		// 看护在异常路径下可能留下含完整环境变量的 systemd-run 载荷文件。
		try {
			for (const name of readdirSync(home)) {
				if (!/^\.dsh-watchdog-launch-.+\.(?:json|sh)$/.test(name)) continue;
				const file = path.join(home, name);
				rmSync(file, { force: true });
				cleaned += 1;
				write(`[dsh-about] 已清理残留: ${file}\n`);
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
			write(`[dsh-about] 已清理残留: ${entityDir} (${describe})\n`);
		} catch (error) {
			write(`[dsh-about] 清理 ${entityDir} 失败(已忽略): ${String(error.message)}\n`);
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
			write(`[dsh-about] 保留（仍有 profile 声明）: ${sharedMirror}\n`);
		} else {
			removeIfUnused(sharedMirror, "共享模块回退镜像");
		}
	}
	return { stillDeclared, activeTask, cleaned };
}
