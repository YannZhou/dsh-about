import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import * as semver from "./semver.js";

export const DSH_PACKAGE = "@deepseek-ai/dsh";

/** 运行中的 dsh 是否被打包在应用自身的 app.asar 里（官方桌面端形态）。
 *  这种安装只读、且版本随宿主应用更新，不能当 npm 全局安装来就地升级。 */
function isAsarRuntimePath(value) {
	return typeof value === "string" && /(?:^|[\\/])[^\\/]+\.asar(?:\.unpacked)?(?:[\\/]|$)/i.test(value);
}

export function packageRootFromEntry(entry, spec) {
	try {
		let dir = path.dirname(fs.realpathSync(entry));
		for (;;) {
			try { if (JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name === spec) return dir; } catch {}
			const parent = path.dirname(dir);
			if (parent === dir) return null;
			dir = parent;
		}
	} catch { return null; }
}

export function cliEntry(root) {
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
		const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.dsh;
		if (typeof rel !== "string") return null;
		const entry = path.resolve(root, rel);
		if (!entry.startsWith(path.resolve(root) + path.sep)) return null;
		return entry;
	} catch { return null; }
}

/** Prefer npm belonging to the active Node, including nvm installations. Running
 * npm's JS entry with this Node also avoids Windows cmd quoting altogether. */
export function resolveNpmCommand() {
	const nodeDir = path.dirname(process.execPath);
	const candidates = [
		path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
		path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
		...((process.env.PATH || "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, process.platform === "win32" ? "npm.cmd" : "npm")))
	];
	for (const candidate of candidates) {
		try {
			const real = fs.realpathSync(candidate);
			if (real.endsWith("npm-cli.js")) return { command: process.execPath, argsPrefix: [real], shell: false };
			const sibling = path.join(path.dirname(real), "node_modules", "npm", "bin", "npm-cli.js");
			if (fs.existsSync(sibling)) return { command: process.execPath, argsPrefix: [sibling], shell: false };
			if (process.platform !== "win32") { fs.accessSync(real, fs.constants.X_OK); return { command: real, argsPrefix: [], shell: false }; }
		} catch {}
	}
	throw new Error("无法定位与当前 Node 配套的 npm CLI");
}

export function resolveInstallContext(root, npm = resolveNpmCommand()) {
	if (!root) throw new Error("无法定位正在运行的 dsh 包");
	const real = fs.realpathSync(root);
	if (isAsarRuntimePath(real)) throw new Error("运行中的 dsh 打包在应用自身（app.asar）内，不属于可更新的 npm 全局安装；请使用宿主应用自带的更新方式");
	// Ask this npm for its configured prefix, then ensure it is the same install.
	const query = spawnSync(npm.command, [...npm.argsPrefix, "prefix", "-g"], { encoding: "utf8", timeout: 15000, windowsHide: true, shell: npm.shell });
	const configured = query.status === 0 ? query.stdout.trim() : null;
	const suffix = path.join("node_modules", "@deepseek-ai", "dsh");
	const inferred = real.endsWith(path.join("lib", suffix))
		? real.slice(0, -path.join("lib", suffix).length)
		: process.platform === "win32" && real.endsWith(suffix) ? real.slice(0, -suffix.length) : null;
	for (const prefix of [configured, inferred].filter(Boolean)) {
		const installRoot = path.join(prefix, process.platform === "win32" ? "" : "lib", suffix);
		try {
			if (fs.realpathSync(installRoot) !== real) continue;
			const pkg = JSON.parse(fs.readFileSync(path.join(installRoot, "package.json"), "utf8"));
			if (!semver.valid(pkg.version)) throw new Error("当前 dsh 版本号无效");
			return { installRoot, prefix: path.resolve(prefix), binDir: process.platform === "win32" ? path.resolve(prefix) : path.join(prefix, "bin"), currentVersion: pkg.version, npm };
		} catch (error) { if (error.message === "当前 dsh 版本号无效") throw error; }
	}
	throw new Error("运行中的 dsh 不属于可确认的 npm 全局安装目录，请在原安装目录手动更新");
}

/** cmd.exe 读取 .cmd 时按 OEM 代码页解释字节。Node 自身装在非 ASCII 路径
 *  时优先转成 8.3 短路径；若短路径不可用，则让 BOM 编码的 PowerShell shim
 *  读取原始 Unicode 可执行路径，避免把 UTF-8 路径写进 .cmd 后被误解码。 */
export function windowsShortExecPath(value) {
	if (process.platform !== "win32") return value;
	if (/["&|<>^\r\n]/.test(value)) return null;
	if (!/[^\x20-\x7E]/.test(value)) return value;
	if (/%/.test(value)) return null;
	try {
		const result = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${value}") do @echo %~sI`], { encoding: "utf8", timeout: 5000, windowsHide: true });
		const lines = String(result.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
		const short = lines.length > 0 ? lines[lines.length - 1] : "";
		return /^[\x20-\x7E]+$/.test(short) && fs.existsSync(short) ? short : null;
	} catch {
		return null;
	}
}

export function ensureCliLink(context) {
	const entry = cliEntry(context.installRoot);
	if (!entry || !fs.existsSync(entry)) throw new Error("无法定位 dsh 包内的 bin.dsh 入口");
	fs.mkdirSync(context.binDir, { recursive: true });
	const link = path.join(context.binDir, "dsh");
	if (process.platform === "win32") {
		// npm normally creates these shims. Repair them for rollback and partial installs.
		const relative = path.relative(context.binDir, entry).replaceAll("/", "\\");
		if (/["%\r\n]/.test(relative)) throw new Error("dsh 入口路径无法安全写入 Windows 启动脚本");
		// Electron-as-Node 宿主（官方桌面端）里 process.execPath 是 GUI 可执行文件：
		// 不显式设置 ELECTRON_RUN_AS_NODE 时，shim 会再启动一个桌面 App 而不是 CLI。
		const electronHost = typeof process.versions.electron === "string" && process.versions.electron !== "";
		const runtimeExecPath = context.execPath ?? process.execPath;
		const shortExecPath = windowsShortExecPath(runtimeExecPath);
		const cmdLines = ["@ECHO off", "@SETLOCAL DisableDelayedExpansion"];
		if (electronHost) cmdLines.push('@SET "ELECTRON_RUN_AS_NODE=1"');
		if (shortExecPath) {
			const cmdNode = shortExecPath.replaceAll("%", "%%");
			cmdLines.push(`"${cmdNode}" "%~dp0${relative}" %*`);
		} else {
			// The UTF-8 BOM on this script preserves a Unicode Node path even when
			// 8.3 names are disabled; cmd.exe only sees the ASCII PowerShell command.
			cmdLines.push('"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -File "%~dp0dsh.ps1" %*');
		}
		cmdLines.push("@EXIT /B %ERRORLEVEL%", "");
		fs.writeFileSync(`${link}.cmd`, cmdLines.join("\r\n"));
		const psQuote = (value) => "'" + value.replaceAll("'", "''") + "'";
		// WinPS 5.1 无 BOM 时按 ANSI 代码页读取 .ps1；加 BOM 后非 ASCII 路径才正确。
		const psLines = [];
		if (electronHost) psLines.push("$env:ELECTRON_RUN_AS_NODE = '1'");
		psLines.push(`& ${psQuote(runtimeExecPath)} ${psQuote(entry)} @args`, "exit $LASTEXITCODE", "");
		fs.writeFileSync(`${link}.ps1`, "\uFEFF" + psLines.join("\r\n"));
		const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
		const execPrefix = electronHost ? "ELECTRON_RUN_AS_NODE=1 " : "";
		fs.writeFileSync(link, `#!/bin/sh\n${execPrefix}exec ${quote(runtimeExecPath.replaceAll("\\", "/"))} ${quote(entry.replaceAll("\\", "/"))} "$@"\n`);
	} else {
		fs.accessSync(entry, fs.constants.X_OK);
		try { if (fs.realpathSync(link) === fs.realpathSync(entry)) return entry; } catch {}
		const temp = path.join(context.binDir, `.dsh-link-${process.pid}-${Date.now()}`);
		try { fs.symlinkSync(path.relative(context.binDir, entry), temp); fs.renameSync(temp, link); }
		finally { fs.rmSync(temp, { force: true }); }
	}
	return entry;
}

const DSH_PEER_PREFIX = `${DSH_PACKAGE}-`;
const WORKSPACE_PEER_RANGES = new Set(["workspace:^", "workspace:~", "workspace:*"]);
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** 读取某个 DSH 安装目录的版本号；缺失或非法返回 null。 */
function runtimeVersionFromRoot(root) {
	if (typeof root !== "string" || root === "") return null;
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
		return typeof pkg.version === "string" && semver.valid(pkg.version) !== null ? pkg.version : null;
	} catch {
		return null;
	}
}

/** 按 DSH 官方策略判断一个声明范围是否接受运行期 DSH 版本。
 *  - 预发布版本参与匹配（includePrerelease）；
 *  - 仅 peer 的 workspace:^ / ~ / * 代表当前运行期版本，engines.dsh 中的
 *    workspace 别名不豁免；
 *  - 空范围、非法范围都不接受（与官方 unmetRequirements 一致）。 */
function rangeAcceptsRuntime(runtimeVersion, range, { workspacePeers = false } = {}) {
	if (typeof range !== "string") return false;
	if (workspacePeers && WORKSPACE_PEER_RANGES.has(range)) return true;
	if (range.trim() === "" || WORKSPACE_PEER_RANGES.has(range)) return false;
	return semver.satisfies(runtimeVersion, range, { includePrerelease: true }) === true;
}

/** 复刻 @deepseek-ai/dsh-app-boot 的 unmetRequirements/evaluatePluginCompatibility：
 *  插件一旦声明 engines.dsh，就只以它为准并忽略 peerDependencies；否则才逐个
 *  检查 @deepseek-ai/dsh 与 @deepseek-ai/dsh-* peer。两者对照的都是运行期
 *  DSH 版本，而不是 node_modules 里某个组件的已安装版本。 */
function unmetPluginRequirements(pkg, runtimeVersion) {
	const engines = pkg.engines;
	if (engines !== undefined && (engines === null || typeof engines !== "object" || Array.isArray(engines))) {
		return ["engines: invalid manifest field"];
	}
	if (engines !== undefined && Object.hasOwn(engines, "dsh")) {
		const range = engines.dsh;
		if (typeof range !== "string") return [`engines.dsh: invalid range ${JSON.stringify(range)}`];
		return rangeAcceptsRuntime(runtimeVersion, range)
			? []
			: [`engines.dsh: needs ${range}, has ${runtimeVersion}`];
	}
	if (!Object.hasOwn(pkg, "peerDependencies")) return [];
	const peers = pkg.peerDependencies;
	if (peers === null || typeof peers !== "object" || Array.isArray(peers)) {
		return ["peerDependencies: invalid manifest field"];
	}
	const mismatches = [];
	for (const [name, range] of Object.entries(peers)) {
		if (name !== DSH_PACKAGE && !name.startsWith(DSH_PEER_PREFIX)) continue;
		if (typeof range !== "string") {
			mismatches.push(`${name}: invalid range ${JSON.stringify(range)}`);
			continue;
		}
		if (!rangeAcceptsRuntime(runtimeVersion, range, { workspacePeers: true })) {
			mismatches.push(`${name}: needs ${range}, has ${runtimeVersion}`);
		}
	}
	return mismatches;
}

/** 读取 profile 的 compatibility.json 豁免（精确 name@version → 精确 DSH 版本列表）。
 *  文件缺失、损坏或记录非法时按「无豁免」处理，不阻断扫描。 */
function readProfileExemptions(profileDir) {
	let value;
	try { value = JSON.parse(fs.readFileSync(path.join(profileDir, "compatibility.json"), "utf8")); }
	catch { return {}; }
	if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
	const exemptions = {};
	for (const [key, versions] of Object.entries(value)) {
		const separator = key.lastIndexOf("@");
		if (separator <= 0 || separator === key.length - 1) continue;
		if (!PACKAGE_NAME.test(key.slice(0, separator))) continue;
		if (semver.valid(key.slice(separator + 1)) === null) continue;
		if (!Array.isArray(versions) || !versions.every((entry) => typeof entry === "string" && semver.valid(entry) !== null)) continue;
		exemptions[key] = versions;
	}
	return exemptions;
}

/** 待扫描的 profile 目录：明确给出活动 profile 时只扫它；否则回退遍历 profiles/。 */
function profileDirectories(dshHome, profileDir) {
	if (typeof profileDir === "string" && profileDir !== "") {
		try { return fs.statSync(profileDir).isDirectory() ? [{ name: path.basename(profileDir), dir: profileDir }] : []; }
		catch { return []; }
	}
	const profiles = path.join(dshHome, "profiles");
	let entries;
	try { entries = fs.readdirSync(profiles); } catch { return []; }
	const directories = [];
	for (const name of entries) {
		if (name === "node_modules" || name.startsWith(".")) continue;
		const dir = path.join(profiles, name);
		try { if (fs.statSync(dir).isDirectory()) directories.push({ name, dir }); } catch { /* Stale entries are not profiles. */ }
	}
	return directories;
}

/** profile/package.json 声明的已安装包名；清单不可用时返回 null（退回扫描全部插件）。 */
export function profileDeclaredPackages(profileDir) {
	let manifest;
	try { manifest = JSON.parse(fs.readFileSync(path.join(profileDir, "package.json"), "utf8")); }
	catch { return null; }
	if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) return null;
	const names = new Set();
	// 与官方插件列表一致：依赖清单 + 已选中的 bundle；仅写进 optionalDependencies
	// 且未被选中的包不算已安装插件。
	const dependencies = manifest.dependencies;
	if (dependencies !== null && typeof dependencies === "object" && !Array.isArray(dependencies)) {
		for (const name of Object.keys(dependencies)) names.add(name);
	}
	const bundles = manifest.dsh?.profile?.bundles;
	if (Array.isArray(bundles)) for (const name of bundles) if (typeof name === "string") names.add(name);
	return names;
}

/** 按 Node 的 node_modules 查找顺序（与官方 resolveBundleDir 相同）定位包目录。 */
function packageDirFromAnchor(anchor, packageName) {
	for (const searchPath of createRequire(anchor).resolve.paths(packageName) ?? []) {
		const candidate = path.join(searchPath, packageName);
		if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
	}
	return null;
}

/** 读取 bundle 插件清单；没有 dsh.bundle.patch 的包不算可管理插件。 */
function readBundleManifest(dir) {
	let pkg;
	try { pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")); }
	catch { return null; }
	if (pkg === null || typeof pkg !== "object" || Array.isArray(pkg)) return null;
	if (pkg.dsh?.bundle?.patch === undefined) return null;
	return pkg;
}

/** 按 profile 清单里的包名解析已安装 bundle（安装树优先，其次 profile 及其上层
 *  `node_modules`，覆盖共享 `profiles/node_modules` 与 link: 安装）。 */
function resolvedBundleManifests(profileDir, hostRoot, declared) {
	const found = [];
	const anchors = [
		...(typeof hostRoot === "string" && hostRoot !== "" ? [path.join(hostRoot, "package.json")] : []),
		path.join(profileDir, "package.json")
	];
	for (const name of declared) {
		let dir = null;
		for (const anchor of anchors) {
			try { dir = packageDirFromAnchor(anchor, name); } catch { dir = null; }
			if (dir !== null) break;
		}
		if (dir === null) continue;
		const pkg = readBundleManifest(dir);
		if (pkg !== null) found.push({ pkg, name });
	}
	return found;
}

/** profile 清单不可用时的兜底：扫描本 profile 的 node_modules（不跟随上层共享目录）。 */
function installedBundleManifests(modules) {
	const found = [];
	const consider = (dir, directoryName) => {
		const pkg = readBundleManifest(dir);
		if (pkg === null) return;
		const name = typeof pkg.name === "string" && pkg.name !== "" ? pkg.name : directoryName;
		found.push({ pkg, name });
	};
	let entries;
	try { entries = fs.readdirSync(modules); } catch { return found; }
	for (const entry of entries) {
		if (entry.startsWith(".")) continue;
		const dir = path.join(modules, entry);
		try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
		if (entry.startsWith("@")) {
			let children;
			try { children = fs.readdirSync(dir); } catch { continue; }
			for (const child of children) {
				if (child.startsWith(".")) continue;
				const childDir = path.join(dir, child);
				try { if (!fs.statSync(childDir).isDirectory()) continue; } catch { continue; }
				consider(childDir, `${entry}/${child}`);
			}
		} else {
			consider(dir, entry);
		}
	}
	return found;
}

/** 扫描已安装插件并与运行期 DSH 版本比对，返回与官方插件栏一致的兼容性提示。
 *  `hostRoot` 用于推导运行期版本（更新预检传入目标安装树）；`options.runtimeVersion`
 *  可显式覆盖；`options.profileDir` 限定只扫当前活动 profile。 */
export function pluginPeerWarningsFor(dshHome, hostRoot, options = {}) {
	const warnings = [];
	const runtimeVersion = typeof options.runtimeVersion === "string"
		? options.runtimeVersion
		: runtimeVersionFromRoot(hostRoot);
	if (runtimeVersion === null || semver.valid(runtimeVersion) === null) {
		return [{ error: "无法确定当前 DSH 版本，无法判断已安装插件兼容性" }];
	}
	const official = options.official ?? null;
	for (const profile of profileDirectories(dshHome, options.profileDir)) {
		const modules = path.join(profile.dir, "node_modules");
		try {
			const declared = profileDeclaredPackages(profile.dir);
			const exemptions = official?.readExemptions
				? (official.readExemptions(profile.dir) ?? readProfileExemptions(profile.dir))
				: readProfileExemptions(profile.dir);
			const bundles = declared === null
				? (fs.existsSync(modules) ? installedBundleManifests(modules) : [])
				: resolvedBundleManifests(profile.dir, hostRoot, declared);
			for (const { pkg, name } of bundles) {
				const pluginName = typeof pkg.name === "string" && pkg.name !== "" ? pkg.name : name;
				const pluginVersion = typeof pkg.version === "string" && pkg.version !== "" ? pkg.version : null;
				if (official?.evaluate) {
					let issue;
					try {
						issue = official.evaluate(pkg, exemptions, runtimeVersion);
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						warnings.push({
							profile: profile.name, plugin: pluginName, version: pluginVersion,
							mismatches: [`manifest: ${message}`]
						});
						continue;
					}
					if (issue === undefined || issue === null || issue.exempted === true) continue;
					const requirements = issue.requirements !== null && typeof issue.requirements === "object" && !Array.isArray(issue.requirements)
						? issue.requirements
						: {};
					const mismatches = Object.entries(requirements).map(([requirement, range]) =>
						`${requirement}: needs ${range}, has ${issue.runtimeVersion ?? runtimeVersion}`);
					if (mismatches.length === 0) continue;
					warnings.push({
						profile: profile.name,
						plugin: typeof issue.name === "string" && issue.name !== "" ? issue.name : pluginName,
						version: typeof issue.version === "string" && issue.version !== "" ? issue.version : pluginVersion,
						mismatches
					});
					continue;
				}
				const exempted = pluginVersion !== null
					&& Object.hasOwn(exemptions, `${pluginName}@${pluginVersion}`)
					&& exemptions[`${pluginName}@${pluginVersion}`].includes(runtimeVersion);
				if (exempted) continue;
				const mismatches = unmetPluginRequirements(pkg, runtimeVersion);
				if (mismatches.length === 0) continue;
				warnings.push({ profile: profile.name, plugin: pluginName, version: pluginVersion, mismatches });
			}
		} catch (error) {
			warnings.push({ profile: profile.name, error: `插件兼容性扫描失败：${error.message}` });
		}
	}
	return warnings;
}

const OFFICIAL_COMPATIBILITY_CACHE = new Map();
/** 每个 hostRoot 已失败的加载次数，用于让 ESM 模块缓存真正失效（重试时给入口 URL 加查询串）。 */
const OFFICIAL_COMPATIBILITY_ATTEMPTS = new Map();

/** 清空官方判定加载缓存（测试/诊断用；不传参清空全部）。 */
export function clearOfficialCompatibilityCache(hostRoot) {
	if (hostRoot === undefined || hostRoot === null) {
		OFFICIAL_COMPATIBILITY_CACHE.clear();
		OFFICIAL_COMPATIBILITY_ATTEMPTS.clear();
		return;
	}
	const key = path.resolve(hostRoot);
	OFFICIAL_COMPATIBILITY_CACHE.delete(key);
	OFFICIAL_COMPATIBILITY_ATTEMPTS.delete(key);
}

/** 从 DSH 安装树加载官方 `evaluatePluginCompatibility`（与官方插件管理器同一份
 *  实现）。返回 null 表示该安装没有可用的公开导出，调用方退回本地实现。
 *  这样官方调整 engines.dsh / peer 规则时，本插件无需同步改代码。 */
export async function loadOfficialCompatibility(hostRoot) {
	if (typeof hostRoot !== "string" || hostRoot === "") return null;
	const key = path.resolve(hostRoot);
	if (OFFICIAL_COMPATIBILITY_CACHE.has(key)) return OFFICIAL_COMPATIBILITY_CACHE.get(key);
	const attempt = OFFICIAL_COMPATIBILITY_ATTEMPTS.get(key) ?? 0;
	const loading = (async () => {
		try {
			const anchor = path.join(hostRoot, "package.json");
			const entry = createRequire(anchor).resolve("@deepseek-ai/dsh-app-boot");
			const url = pathToFileURL(entry).href;
			// 失败的加载绝不缓存。重试时还要给 ESM 入口 URL 加查询串：Node 会记住
			// “缺导出”或“顶层求值抛错”的旧模块，仅删掉本文件的 Map 无法重新读取。
			const mod = await import(attempt === 0 ? url : `${url}?dsh-about-compat=${attempt}`);
			if (typeof mod.evaluatePluginCompatibility !== "function") return null;
			return {
				evaluate(manifest, exemptions, runtimeVersion) {
					const issue = mod.evaluatePluginCompatibility(manifest, exemptions, runtimeVersion);
					if (issue === undefined || issue === null) return issue;
					if (typeof issue !== "object" || issue.requirements === null || typeof issue.requirements !== "object") {
						throw new TypeError("官方兼容性判定返回了无法识别的结果");
					}
					return issue;
				},
				readExemptions(profileDir) {
					return typeof mod.readProfileVersionExemptions === "function"
						? mod.readProfileVersionExemptions(profileDir)
						: null;
				}
			};
		} catch {
			return null;
		}
	})();
	OFFICIAL_COMPATIBILITY_CACHE.set(key, loading);
	const loaded = await loading;
	if (loaded === null) {
		if (OFFICIAL_COMPATIBILITY_CACHE.get(key) === loading) OFFICIAL_COMPATIBILITY_CACHE.delete(key);
		OFFICIAL_COMPATIBILITY_ATTEMPTS.set(key, Math.max(attempt + 1, OFFICIAL_COMPATIBILITY_ATTEMPTS.get(key) ?? 0));
	} else {
		OFFICIAL_COMPATIBILITY_ATTEMPTS.delete(key);
	}
	return loaded;
}

/** 兼容性扫描入口：优先加载安装树里的官方判定函数，失败时退回本地实现。 */
export async function pluginCompatibilityWarningsFor(dshHome, hostRoot, options = {}) {
	const official = Object.hasOwn(options, "official")
		? options.official
		: await loadOfficialCompatibility(hostRoot);
	return pluginPeerWarningsFor(dshHome, hostRoot, { ...options, official });
}
