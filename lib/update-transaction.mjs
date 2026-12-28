import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import * as semver from "./semver.js";
import { ensureCliLink, packageRootFromEntry, pluginCompatibilityWarningsFor } from "./install-context.mjs";
import { runCommand } from "./process-runner.mjs";
import { fileURLToPath } from "node:url";
import { subdirectories, writeJsonAtomic } from "./update-state.mjs";
import { missingModuleExport, redactUpdateOutput, registryMissingPackage, updateCheck } from "./update-diagnostics.mjs";
import { checkPreflightWeb, nodeCompatibility, preflightEnvironment } from "./update-preflight.mjs";

export const BLOCKED_SCRIPTS = /(?:had|have|were)\s+install scripts blocked|not covered by allowScripts/i;

/** npm 官方源：镜像缺包时唯一能保证目标版本依赖完整的回退源。 */
export const OFFICIAL_REGISTRY = "https://registry.npmjs.org";

function normalizedRegistry(value) {
	return String(value ?? "").replace(/\/+$/, "");
}

export function isOfficialRegistry(value) {
	return normalizedRegistry(value) === normalizedRegistry(OFFICIAL_REGISTRY);
}

// Windows keeps the original materialized-tree approach (junctions are not
// relocatable with relative targets). On POSIX, internal symlinks are recreated
// with relative targets so snapshot/rollback preserve pnpm and .bin link
// structure, while links leaving the installation are materialized so they
// cannot change when the live tree or an external target is replaced.
function copyMaterializedTree(source, destination, copied = new Map(), finalDestination = destination) {
	const real = fs.realpathSync(source);
	const info = fs.statSync(real);
	if (info.isDirectory()) {
		if (copied.has(real)) {
			fs.symlinkSync(process.platform === "win32" ? copied.get(real) : path.relative(path.dirname(finalDestination), copied.get(real)), destination, process.platform === "win32" ? "junction" : "dir");
			return;
		}
		copied.set(real, finalDestination);
		fs.mkdirSync(destination, { mode: 0o700 });
		for (const name of fs.readdirSync(real)) copyMaterializedTree(path.join(real, name), path.join(destination, name), copied, path.join(finalDestination, name));
		fs.chmodSync(destination, info.mode & 0o777);
	} else if (info.isFile()) {
		fs.copyFileSync(real, destination);
		fs.chmodSync(destination, info.mode & 0o777);
	} else throw new Error(`快照不支持的文件类型：${source}`);
	fs.utimesSync(destination, info.atime, info.mtime);
}

function withinRoot(root, candidate) {
	const relative = path.relative(root, candidate);
	return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function copyFileEntry(source, destination, state, info) {
	const hardlinkKey = info.ino ? `${info.dev}:${info.ino}` : null;
	if (hardlinkKey && info.nlink > 1 && state.hardlinks.has(hardlinkKey)) {
		fs.linkSync(state.hardlinks.get(hardlinkKey), destination);
	} else {
		fs.copyFileSync(source, destination);
		if (hardlinkKey && info.nlink > 1) state.hardlinks.set(hardlinkKey, destination);
	}
	fs.chmodSync(destination, info.mode & 0o777);
	fs.utimesSync(destination, info.atime, info.mtime);
}

function copyIndependentTree(source, destination, state) {
	const linkInfo = fs.lstatSync(source);
	if (linkInfo.isSymbolicLink()) {
		const real = fs.realpathSync(source);
		if (withinRoot(state.sourceRoot, real)) {
			const targetRelative = real === state.sourceRoot ? "" : path.relative(state.sourceRoot, real);
			const targetDestination = targetRelative === "" ? state.destRoot : path.join(state.destRoot, targetRelative);
			const linkTarget = path.relative(path.dirname(destination), targetDestination) || ".";
			const type = fs.statSync(real).isDirectory() ? "dir" : "file";
			fs.symlinkSync(linkTarget, destination, type);
			try { fs.lutimesSync(destination, linkInfo.atime, linkInfo.mtime); } catch { /* Symlink timestamps are best-effort. */ }
			return;
		}
		const targetInfo = fs.statSync(real);
		if (targetInfo.isDirectory()) {
			if (state.memo.has(real)) {
				const existing = state.memo.get(real);
				fs.symlinkSync(path.relative(path.dirname(destination), existing) || ".", destination, "dir");
				return;
			}
			state.memo.set(real, destination);
			fs.mkdirSync(destination, { mode: 0o700 });
			for (const name of fs.readdirSync(real)) copyIndependentTree(path.join(real, name), path.join(destination, name), state);
			fs.chmodSync(destination, targetInfo.mode & 0o777);
			fs.utimesSync(destination, targetInfo.atime, targetInfo.mtime);
			return;
		}
		if (targetInfo.isFile()) { copyFileEntry(real, destination, state, targetInfo); return; }
		throw new Error(`快照不支持的文件类型：${source}`);
	}
	if (linkInfo.isDirectory()) {
		fs.mkdirSync(destination, { mode: 0o700 });
		for (const name of fs.readdirSync(source)) copyIndependentTree(path.join(source, name), path.join(destination, name), state);
		fs.chmodSync(destination, linkInfo.mode & 0o777);
		fs.utimesSync(destination, linkInfo.atime, linkInfo.mtime);
		return;
	}
	if (linkInfo.isFile()) { copyFileEntry(source, destination, state, linkInfo); return; }
	throw new Error(`快照不支持的文件类型：${source}`);
}

/** Best-effort durability pass. Snapshot and restored trees are the recovery
 * source of truth; a lost file after a power failure can make the persisted
 * state point at an incomplete tree. Errors are ignored on filesystems that do
 * not support directory fsync. */
function fsyncTree(root) {
	const syncFile = (entry) => {
		try {
			const fd = fs.openSync(entry, "r");
			try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
		} catch { /* Best effort. */ }
	};
	const walk = (entry) => {
		let info;
		try { info = fs.lstatSync(entry); } catch { return; }
		if (info.isSymbolicLink()) return;
		if (info.isDirectory()) {
			let names = [];
			try { names = fs.readdirSync(entry); } catch { /* 目录不可读时仍尝试同步目录本身。 */ }
			for (const name of names) walk(path.join(entry, name));
			syncFile(entry);
		} else if (info.isFile()) {
			syncFile(entry);
		}
	};
	walk(root);
}

export function snapshotInstall(context, backupDir) {
	const realRoot = fs.realpathSync(context.installRoot);
	if (JSON.parse(fs.readFileSync(path.join(realRoot, "package.json"), "utf8")).version !== context.currentVersion) throw new Error("当前 dsh 版本已发生变化，请重新检查更新");
	fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
	const backupRoot = fs.realpathSync(backupDir);
	if (backupRoot === realRoot || backupRoot.startsWith(realRoot + path.sep)) throw new Error("备份目录不能位于 dsh 安装目录中");
	const snapshot = path.join(backupDir, `dsh-${context.currentVersion}-${Date.now()}-${process.pid}`);
	// 完成复制后才出现在快照列表中，避免中途退出留下的半份快照挤掉上次备份。
	const staging = snapshot + ".partial";
	try {
		if (process.platform === "win32") copyMaterializedTree(realRoot, staging, new Map(), snapshot);
		else copyIndependentTree(realRoot, staging, { sourceRoot: realRoot, destRoot: staging, hardlinks: new Map(), memo: new Map() });
		fsyncTree(staging);
		fs.renameSync(staging, snapshot);
	} catch (error) { fs.rmSync(staging, { recursive: true, force: true }); throw error; }
	return { root: context.installRoot, snapshot, version: context.currentVersion };
}

/** 预览与实际清理共用同一排序。旧格式目录没有毫秒时间戳，按修改时间排序。 */
export function backupSnapshots(backupDir) {
	const entries = [];
	for (const name of subdirectories(backupDir)) {
		const match = /^dsh-(.+)-(\d+)-(\d+)$/.exec(name);
		if (!match || !semver.valid(match[1])) continue;
		const stamp = Number(match[2]);
		const createdAt = match[2].length >= 10 && Number.isFinite(new Date(stamp).getTime()) && stamp > 0
			? stamp : fs.lstatSync(path.join(backupDir, name)).mtimeMs;
		entries.push({ name, version: match[1], createdAt });
	}
	return entries.sort((a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name));
}

export function pruneBackups(backupDir, { keep = 1, exclude = [], onError = () => {} } = {}) {
	const skip = new Set(exclude);
	const sorted = backupSnapshots(backupDir).filter(({ name }) => !skip.has(name) && !skip.has(path.join(backupDir, name)));
	let removed = 0;
	for (const { name } of sorted.slice(keep)) {
		try {
			fs.rmSync(path.join(backupDir, name), { recursive: true, force: true });
			removed += 1;
		} catch (error) { onError(error); }
	}
	return removed;
}

function versionInOutput(output, target) {
	return output.split(/\r?\n/).some((line) => {
		const clean = line.trim().replace(/^(?:@deepseek-ai\/dsh|dsh)(?:\s+version)?[\s/:]+/i, "");
		return semver.valid(clean) !== null && semver.valid(clean) === semver.valid(target);
	});
}

/** 正式安装前的可写性预检（Linux root-owned prefix 的常见故障源）。
 *  隔离预检永远写在用户可写的临时目录，无法发现 /usr/local 之类的只读前缀。 */
function installWritableError(context) {
	const targets = [path.dirname(context.installRoot), context.prefix, context.binDir].filter(Boolean);
	for (const directory of targets) {
		let probe = directory;
		while (!fs.existsSync(probe)) {
			const parent = path.dirname(probe);
			if (parent === probe) break;
			probe = parent;
		}
		try {
			fs.accessSync(probe, fs.constants.W_OK | fs.constants.X_OK);
		} catch {
			return `当前用户对 ${probe} 没有写权限，无法安全地安装并回滚 DSH。请用有权限的账号更新（例如 sudo），或把 npm 全局 prefix 改到用户可写目录后重试；本次未改动原安装。`;
		}
	}
	return null;
}

function resolvedDependency(spec, output, entry) {
	const importer = /^(file:\/\/[^\r\n]+?):\d+(?::\d+)?\r?$/m.exec(output)?.[1];
	for (const anchor of [importer, entry].filter(Boolean)) {
		try {
			const resolve = createRequire(anchor === importer ? new URL(anchor) : anchor).resolve;
			let manifest;
			try { manifest = resolve(spec + "/package.json"); }
			catch {
				const root = packageRootFromEntry(resolve(spec), spec);
				if (root) manifest = path.join(root, "package.json");
			}
			if (manifest) return { name: spec, version: JSON.parse(fs.readFileSync(manifest, "utf8")).version };
		} catch { /* Preserve the original error if resolution is unavailable. */ }
	}
	return { name: spec };
}

export async function verifyInstall(context, target, installOutput = "", options = {}) {
	if (BLOCKED_SCRIPTS.test(installOutput)) return { ok: false, stopped: true, issue: "install-scripts", reason: "npm 拦截了依赖的安装脚本" };
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(context.installRoot, "package.json"), "utf8"));
		if (pkg.name !== "@deepseek-ai/dsh" || semver.valid(pkg.version) !== semver.valid(target)) return { ok: false, stopped: true, reason: "磁盘上的 dsh 版本与目标不符" };
		const incompatible = options.checkNodeCompatibility && nodeCompatibility(pkg.engines?.node);
		if (incompatible) return incompatible;
		const entry = ensureCliLink(context);
		// Use the host's Node even if a service PATH contains another Node version.
		const result = await runCommand(process.execPath, [entry, "--version"], { ...options, timeoutMs: options.verifyTimeoutMs ?? 30000, outputLimit: 16000 });
		const ok = result.ok && versionInOutput(result.stdout || "", target);
		if (ok) return result;
		const exportError = missingModuleExport(result.stderr || result.out);
		return {
			...result, ok: false, issue: exportError ? "module-export" : "cli",
			reason: exportError ? exportError.package + " 缺少导出 " + exportError.name : "dsh CLI 校验失败（--version 异常或版本不符）",
			dependency: exportError ? resolvedDependency(exportError.package, result.stderr || result.out, entry) : undefined,
			detail: result.out.slice(-1400)
		};
	} catch (error) { return { ok: false, stopped: true, reason: error.message }; }
}

export async function restoreSnapshot(context, saved, options = {}) {
	const suffix = `${process.pid}-${Date.now()}`;
	const stage = path.join(path.dirname(saved.root), `.dsh-rollback-${suffix}`);
	const failed = path.join(path.dirname(saved.root), `.dsh-failed-${suffix}`);
	try {
		if (process.platform === "win32") copyMaterializedTree(saved.snapshot, stage, new Map(), saved.root);
		else copyIndependentTree(saved.snapshot, stage, {
			sourceRoot: fs.realpathSync(saved.snapshot), destRoot: stage, hardlinks: new Map(), memo: new Map()
		});
		fsyncTree(stage);
		try { fs.lstatSync(saved.root); fs.renameSync(saved.root, failed); } catch (error) { if (error.code !== "ENOENT") throw error; }
		try { fs.renameSync(stage, saved.root); } catch (error) {
			if (fs.existsSync(failed) && !fs.existsSync(saved.root)) fs.renameSync(failed, saved.root);
			throw error;
		}
		const check = await verifyInstall(context, saved.version, "", options);
		if (!check.ok) throw new Error(`${check.reason}${check.detail ? `：${check.detail}` : ""}`);
		fs.rmSync(failed, { recursive: true, force: true });
		// Keep the snapshot until the caller has durably recorded the restored
		// state. Deleting it here creates a crash window where update-state still
		// references a snapshot that no longer exists and recovery refuses to run.
		return { ok: true, version: saved.version };
	} catch (error) {
		// 权限问题可能让回滚在 root-owned 父目录建 stage 失败；若旧安装树仍
		// 完整且可运行，就不应把用户锁进 needsRecovery：视为「无需回滚」。
		try {
			const pkg = JSON.parse(fs.readFileSync(path.join(saved.root, "package.json"), "utf8"));
			if (pkg.name === "@deepseek-ai/dsh" && semver.valid(pkg.version) === semver.valid(saved.version)) {
				const check = await verifyInstall(context, saved.version, "", { ...options, timeoutMs: options.verifyTimeoutMs ?? 30000 });
				if (check.ok) {
					try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
					try { fs.rmSync(failed, { recursive: true, force: true }); } catch {}
					return { ok: true, version: saved.version, skipped: true };
				}
			}
		} catch { /* 继续按失败处理 */ }
		try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
		// `failed` 是回滚前被换下的树；`saved.snapshot` 已保存同一份旧树，
		// 留下它只会额外占一份 1.2–1.4G。保留 snapshot 供人工重试即可。
		try { fs.rmSync(failed, { recursive: true, force: true }); } catch {}
		return { ok: false, version: saved.version, error: error.message, snapshot: saved.snapshot };
	}
}

/** Entire transaction runs inside the independent worker, including recovery. */
export async function runUpdateTransaction(config, onStage = () => {}) {
	const { context, target, backupDir } = config;
	let registry = config.registry || OFFICIAL_REGISTRY;
	let registryFallback = null;
	let { allowScriptsArgs, allowAllScripts } = config;
	const createEnv = (registryValue) => {
		const next = { ...process.env, ...config.processOptions?.env, npm_config_registry: registryValue, NPM_CONFIG_REGISTRY: registryValue, npm_config_prefix: context.prefix, NPM_CONFIG_PREFIX: context.prefix };
		const inheritedPath = Object.entries(next).find(([key]) => key.toUpperCase() === "PATH")?.[1] || "";
		for (const key of Object.keys(next)) if (key.toUpperCase() === "PATH") delete next[key];
		next.PATH = [path.dirname(process.execPath), inheritedPath].filter(Boolean).join(path.delimiter);
		return next;
	};
	let env = createEnv(registry);
	const optionsFor = () => ({ ...config.processOptions, env, cwd: context.prefix, outputLimit: 16000 });
	let options = optionsFor();
	const checks = [];
	let saved;
	let writersStopped = true;
	let result = { ok: false, code: null, out: "", timedOut: false };
	let failureStage = config.preflight ? "preflight" : "snapshotting";
	let preflightWarnings = [];
	const output = [];
	const diagnostic = () => ({
		currentVersion: context.currentVersion, checks, failureStage, preflightWarnings,
		registry, ...(registryFallback !== null ? { registryFallback } : {})
	});
	const complete = (change) => ({
		...result, ...diagnostic(), ...change,
		...(registryFallback !== null ? { registryFallback } : {}),
		out: redactUpdateOutput(change.out ?? result.out, env),
		stdout: redactUpdateOutput(result.stdout, env),
		stderr: redactUpdateOutput(result.stderr, env)
	});
	const trackPid = (pid) => onStage({ installerPid: pid });

	const runNpm = async (args, targetContext, installOptions, jobStep) => {
		const npmArgs = [...context.npm.argsPrefix, ...args, "@deepseek-ai/dsh@" + target];
		const unit = config.systemdRun ? "dsh-about-install-" + config.lock.id + "-" + jobStep : null;
		let payload;
		let command = context.npm.command;
		let argv = npmArgs;
		if (unit) {
			payload = path.join(config.jobDir, "npm-" + jobStep + ".json");
			writeJsonAtomic(payload, { command, args: npmArgs, env: installOptions.env, cwd: installOptions.cwd });
			command = config.systemdRun;
			argv = ["--user", "--collect", "--wait", "--pipe", "--quiet", "--unit=" + unit, "--property=Type=exec", "--property=KillMode=control-group", "--property=TimeoutStopSec=5s", process.execPath, fileURLToPath(new URL("./background-command.mjs", import.meta.url)), payload];
		}
		onStage({ installerUnit: unit });
		try {
			return await runCommand(command, argv, { ...installOptions, shell: targetContext.npm.shell, unit, onSpawn: trackPid });
		} finally {
			try { if (payload) fs.rmSync(payload, { force: true }); }
			catch { /* The background command also removes its payload before running npm. */ }
		}
	};

	const installAndVerify = async ({ isolated, targetContext, installOptions, verifyOptions }) => {
		const phase = isolated ? "preflight-" : "";
		const base = ["install", "-g", "--prefix", targetContext.prefix, "--no-audit", "--no-fund"];
		let blocked = false;
		let install;
		let check;
		for (let attempt = 0; attempt < 2; attempt++) {
			if (attempt && blocked && allowAllScripts === undefined && allowScriptsArgs.length) {
				const probe = await runCommand(context.npm.command, [...context.npm.argsPrefix, "config", "get", "dangerously-allow-all-scripts"], { ...installOptions, timeoutMs: 15000 });
				allowAllScripts = probe.ok && /^(?:true|false)$/i.test((probe.stdout || "").trim());
			}
			const args = attempt && blocked && allowAllScripts ? ["--dangerously-allow-all-scripts"] : allowScriptsArgs;
			if (!isolated) onStage({ stage: attempt ? "retrying" : "installing" });
			failureStage = isolated ? "preflight" : "installing";
			install = await runNpm([...base, ...args, ...(attempt ? ["--force"] : [])], targetContext, installOptions, phase + attempt);
			writersStopped = install.stopped;
			if (!isolated) result = install;
			const installReason = install.timedOut ? "npm 安装超时" : !install.stopped ? "无法确认 npm 安装进程已停止" : "npm 安装命令失败";
			const installIssue = install.ok ? undefined : install.timedOut ? "install-timeout" : registryMissingPackage(install.out) !== null ? "registry-missing" : undefined;
			checks.push(updateCheck(phase + "install", { ...install, issue: installIssue, reason: install.ok ? undefined : installReason }, env));
			output.push(install.out);
			if (install.stopped) onStage({ installerPid: null, installerUnit: null });
			if (!install.stopped || install.timedOut) return { install };
			if (install.ok) {
				failureStage = isolated ? "preflight" : "verifying";
				if (!isolated) onStage({ stage: "verifying" });
				check = await verifyInstall(targetContext, target, install.out, { ...verifyOptions, onSpawn: trackPid });
				writersStopped = check.stopped;
				checks.push(updateCheck(phase + "cli", check, env));
				if (check.stopped) onStage({ installerPid: null });
				if (check.ok) return { ok: true, selfHealed: attempt > 0 };
				output.push(check.reason + (check.detail ? "：" + check.detail : ""));
			} else {
				check = { stopped: true };
				output.push("npm 安装命令失败");
			}
			blocked = BLOCKED_SCRIPTS.test(install.out);
			if (!check.stopped || check.timedOut || ["module-export", "node-version"].includes(check.issue)) break;
			// An ordinary failure can be retried on a live POSIX tree, but not on a locked Windows tree.
			if (!blocked && (isolated || process.platform === "win32")) break;
		}
		return { install };
	};

	try {
		if (!semver.gt(target, context.currentVersion)) throw new Error("仅支持安装比当前更新的版本");
		const writableError = installWritableError(context);
		if (writableError !== null) {
			return complete({ ok: false, installedVersion: context.currentVersion, error: writableError });
		}
		if (config.preflight) {
			onStage({ stage: "preflight" });
			const incompatible = nodeCompatibility(config.nodeRange);
			if (incompatible) {
				checks.push(updateCheck("preflight-node", incompatible, env));
				return complete({ ok: false, installedVersion: context.currentVersion, error: incompatible.reason });
			}
		}
		if (!allowScriptsArgs) {
			if (!config.preflight) onStage({ stage: "checking-npm" });
			const probe = await runCommand(context.npm.command, [...context.npm.argsPrefix, "--version"], { ...options, timeoutMs: 15000 });
			const raw = probe.ok ? (probe.stdout || "").trim() : "";
			const tuple = /^(\d+)\.(\d+)\.(\d+)/.exec(raw);
			const major = tuple === null ? NaN : Number(tuple[1]);
			const minor = tuple === null ? NaN : Number(tuple[2]);
			// npm 12 引入 allow-scripts；npm 11.19 起也把该机制回移到 11.x
			// （实测 Node 24.22.3 自带 npm 11.19.1 会打印 install-scripts 拦截警告）。
			const supportsAllowScripts = Number.isInteger(major) && (major > 11 || (major === 11 && Number.isInteger(minor) && minor >= 19));
			allowScriptsArgs = supportsAllowScripts && config.allowScriptNames?.length ? ["--allow-scripts=" + config.allowScriptNames.join(",")] : [];
		}
		if (config.preflight) {
			const directories = [];
			const runPreflightAttempt = async (registryValue) => {
				const directory = fs.mkdtempSync(path.join(config.jobDir || os.tmpdir(), "preflight-"));
				directories.push(directory);
				env = createEnv(registryValue);
				options = optionsFor();
				const isolation = preflightEnvironment(directory, env);
				const targetContext = { ...isolation.context, npm: context.npm };
				const installOptions = { ...options, env: isolation.npmEnv, cwd: targetContext.prefix };
				const verifyOptions = { ...options, env: isolation.runtimeEnv, cwd: directory, checkNodeCompatibility: true };
				const trial = await installAndVerify({ isolated: true, targetContext, installOptions, verifyOptions });
				return { targetContext, verifyOptions, trial };
			};
			try {
				let attempt = await runPreflightAttempt(registry);
				// 镜像可能只同步了 @deepseek-ai/dsh 本体，却没同步目标版本新增的
				// 依赖包或版本（npm E404 / ETARGET）。此时用 npm 官方源完整重跑一次
				// 隔离预检，成功则后续正式安装也固定在官方源，避免「查到版本却装不下来」。
				if (!attempt.trial.ok && attempt.trial.install.stopped === true && attempt.trial.install.timedOut !== true
					&& !isOfficialRegistry(registry) && registryMissingPackage(attempt.trial.install.out) !== null) {
					const from = registry;
					checks.push(updateCheck("preflight-registry-fallback", {
						ok: true, code: null, stopped: true,
						reason: `所选更新源缺少目标版本所需的依赖包或版本，正在改用官方源 ${OFFICIAL_REGISTRY} 重试`
					}, env));
					attempt = await runPreflightAttempt(OFFICIAL_REGISTRY);
					if (attempt.trial.ok) {
						registry = OFFICIAL_REGISTRY;
						registryFallback = { from, to: OFFICIAL_REGISTRY };
					}
				}
				if (!attempt.trial.ok) {
					return complete({
						ok: false, installedVersion: context.currentVersion, code: attempt.trial.install.code, timedOut: attempt.trial.install.timedOut,
						out: output.join("\n").slice(-5000), error: "隔离预检失败，当前安装保持原版本"
					});
				}
				if (config.restart) {
					const web = await checkPreflightWeb(attempt.targetContext, { ...attempt.verifyOptions, onSpawn: trackPid });
					writersStopped = web.stopped;
					checks.push(updateCheck("preflight-web", web, env));
					if (writersStopped) onStage({ installerPid: null });
					if (!web.ok) {
						return complete({
							ok: false, installedVersion: context.currentVersion, timedOut: web.timedOut,
							out: (web.reason + "\n" + web.out).slice(-5000), error: "隔离 Web 预检失败，当前安装保持原版本"
						});
					}
				}
		if (config.dshHome) {
			try {
				// 预检提前对照**目标版本**（隔离安装树里的 package.json；官方插件栏
				// 对照当前运行期版本），且只扫当前活动 profile 的已安装插件。
				preflightWarnings = await pluginCompatibilityWarningsFor(config.dshHome, attempt.targetContext.installRoot, {
					profileDir: config.profileDir ?? null
				});
			}
			catch { preflightWarnings = [{ error: "无法扫描已安装插件的兼容性" }]; }
		}
		} finally {
				if (writersStopped) {
					for (const directory of directories) {
						// Windows 上刚退出的 npm/原生模块进程可能短暂占用文件；带重试再判定失败。
						try { fs.rmSync(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }); }
						catch (error) { output.push("无法清理隔离目录：" + error.message); }
					}
				}
			}
			output.length = 0;
		}
		failureStage = "snapshotting";
		onStage({ stage: "snapshotting", preflightWarnings, diagnostic: diagnostic() });
		saved = snapshotInstall(context, backupDir);
		onStage({ stage: "installing", backup: saved.snapshot });
		const live = await installAndVerify({ isolated: false, targetContext: context, installOptions: options, verifyOptions: options });
		if (live.ok) return complete({ ok: true, selfHealed: live.selfHealed, installedVersion: target, backup: saved.snapshot, failureStage: undefined });
	} catch (error) {
		output.push(error.message);
		checks.push(updateCheck(failureStage, { ok: false, reason: error.message }, env));
	}
	if (!saved) return complete({
		ok: false, installedVersion: context.currentVersion, out: output.join("\n"),
		error: failureStage === "preflight" ? "隔离预检失败，当前安装保持原版本" : "创建回滚快照失败，未执行安装"
	});
	if (!writersStopped) return complete({
		ok: false, needsRecovery: true, backup: saved.snapshot, out: output.join("\n"),
		error: "无法确认安装进程树已停止，已保留快照并禁止并发回滚"
	});
	try { onStage({ stage: "rolling-back", installerPid: null, diagnostic: diagnostic() }); } catch { /* Recovery must continue if status storage fails. */ }
	const rollback = await restoreSnapshot(context, saved, { ...options, onSpawn: trackPid });
	return complete({
		ok: false, rolledBack: rollback.ok, needsRecovery: !rollback.ok,
		installedVersion: rollback.ok ? saved.version : null, backup: rollback.ok ? null : saved.snapshot,
		out: [...output, rollback.ok ? "已自动回滚到 " + saved.version : "自动回滚失败：" + rollback.error + "；快照保留于 " + saved.snapshot].join("\n").slice(-5000),
		error: rollback.ok ? "安装未通过健康校验，已恢复旧版" : "安装失败且自动回滚未完成"
	});
}
