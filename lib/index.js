// dsh-about — 设置中心「关于」分区的宿主半体。
//
// 职责（同源 HTTP 路由，前缀 /dsh-about，仅回环地址可访问；浏览器跨站请求被拒）：
//   GET  /dsh-about/source   — 当前选中源 + 三源列表（含 host）；POST 切换并落盘 source.json
//   GET  /dsh-about/auth     — GitHub 认证状态（是否已配置 + 掩码，绝不明文回显）；POST 保存或清除 token
//   POST /dsh-about/auth-test — 用本次传入（或已生效）的 token 试打一次 GitHub，回报配额余量
//   POST /dsh-about/ping     — 延迟检测：body.source 测单个 / body.sources="all" 并发测全部
//   GET  /dsh-about/describe — 当前版本、平台、运行环境详情
//   GET  /dsh-about/releases — 官方 GitHub Releases（最多 10 个版本，落盘每日缓存；?force=1 手动强刷）
//   POST /dsh-about/check    — 查询 npm dist-tags，取 latest/next 中较新者对比；
//                              并附带 GitHub 最新 Release 同步检测（npm 尚未发布该版本时明确提示）
//   GET  /dsh-about/versions — npm 完整版本列表（仅比当前新的，最多 10 个，供弹窗选择）
//   POST /dsh-about/update   — npm install -g 安装所选版本；成功后自动重启 dsh
//   GET  /dsh-about/cleanup  — 自动清理设置 + 旧版完整快照列表（版本/创建时间）+ 诊断历史
//   POST /dsh-about/cleanup  — 保存诊断历史保留时长 / 快照保留份数并立即清理
//
// 本插件自身（「关于」面板的插件版本行 + 「关于」导航红点 + 点击版本自更新）：
//   GET  /dsh-about/plugin        — 本插件当前版本、安装形态（npm / 本地 link:）、
//                                   npm 最新版本与是否有更新（?force=1 绕过 5 分钟缓存；走当前选中源）
//   POST /dsh-about/plugin-update — 用 `dsh plugin add` 把本插件更新到指定版本（与插件市场
//                                   同一条命令），成功后自动重启 dsh
//
// 浏览器半体在 ./client.js；本文件是宿主侧插件（随 cordis 组合启动，
// 与其余客户端插件同一机制，重启后依然生效）。
import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
// 内嵌迷你 semver（严格解析 + 优先级比较，语义对齐 node-semver，见 ./semver.js）：
// 本包以 link: 方式被 dsh plugin 安装时不会携带外部依赖，内嵌后零运行时依赖。
import * as semver from "./semver.js";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { packageRootFromEntry, cliEntry, resolveNpmCommand, resolveInstallContext, pluginCompatibilityWarningsFor } from "./install-context.mjs";
import { runCommand } from "./process-runner.mjs";
import { verifyInstall } from "./update-transaction.mjs";
import { startUpdateJob, waitForUpdateJob } from "./update-jobs.mjs";
import { readUpdateStatus, acquireUpdateLock, releaseUpdateLock, writeJsonAtomic, processIdentity as updateOwner, readRestartLedger, finalizeRestartLedger, readJson } from "./update-state.mjs";
import { lastUpdateFailure, recordUpdateFailure, redactUpdateOutput, updateCheck, updateFailureHistory, BUSY_FILE_RE } from "./update-diagnostics.mjs";
import { systemdRunForHost } from "./background-launch.mjs";
import { armWatchdog } from "./restart.mjs";
import { secureBackup, writeSecretFile } from "./secure-file.mjs";
import { isPackageStillDeclared, cleanUninstalled } from "./uninstall-cleanup.mjs";
import { applyCleanUpPolicies, readCleanUpSettings, writeCleanUpSettings, listBackupSnapshots } from "./cleanup.mjs";
import { CLEANUP_RETENTIONS, CLEANUP_BACKUP_KEEP_OPTIONS } from "./cleanup-policy.mjs";

export const name = "dsh-about";
export const inject = ["webServer"];
/** 旧 scoped 发布名：仅用于识别历史安装，不能用于新发布。 */
const LEGACY_PACKAGE_NAMES = ["@yannzhou/dsh-about"];

/** 本进程的运行期身份 —— 修复「旧进程冒充新进程」（Windows 侧验证发现）。
 *
 *  背景：`currentVersion()` 读的是**磁盘** package.json。npm 安装一落盘，仍在运行的
 *  旧进程就会把 `describe.version` 报成新版本；而客户端原先只比对「版本号相等」，
 *  于是「已装好新版、但还没退出的旧进程」能满足「重启完成」判定，客户端随即
 *  `location.reload()` —— 重载落在进程交接窗口里，表现为白屏或仍是旧界面。
 *
 *  修法：每个进程启动时生成一个随机 nonce，随 describe / plugin / update 响应下发；
 *  客户端改为「版本匹配 **且** nonce 变过」才认定重启完成。旧进程与新进程的 nonce
 *  必然不同，且与版本号完全解耦，因此不再依赖「宿主是否已退出」这种时序假设。 */
// 进程级身份必须放在 globalThis：DSH 的 HMR 可能在**同一进程**内重新求值本模块，
// 模块级变量会换 nonce、重置启动时间，从而把旧进程误判成「新宿主」。
const PROCESS_IDENTITY_KEY = Symbol.for("dsh-about.process-identity");
let sharedProcessIdentity = globalThis[PROCESS_IDENTITY_KEY];
if (sharedProcessIdentity === undefined
	|| typeof sharedProcessIdentity.nonce !== "string"
	|| typeof sharedProcessIdentity.startedAt !== "number") {
	sharedProcessIdentity = {
		nonce: randomBytes(8).toString("hex"),
		startedAt: Date.now()
	};
	globalThis[PROCESS_IDENTITY_KEY] = sharedProcessIdentity;
}
const PROCESS_NONCE = sharedProcessIdentity.nonce;
const PROCESS_STARTED_AT = sharedProcessIdentity.startedAt;

/** 进程身份字段：附在响应里，供客户端判定「应答的是不是新起来的那个进程」。 */
function processIdentity() {
	// uptimeMs 是「本进程已运行多久」的纯时长：客户端用它和「本页已打开多久」比较，
	// 判断页面是不是新进程发出来的 bundle —— 只比时长，不受两端时钟漂移影响。
	// uptimeMs 使用进程单调运行时长，页面侧对应使用 performance.now()，
	// 两端都不依赖会跳变的墙钟。
	return {
		nonce: PROCESS_NONCE,
		pid: process.pid,
		startedAt: PROCESS_STARTED_AT,
		uptimeMs: Math.max(0, Math.round((typeof process.uptime === "function" ? process.uptime() : 0) * 1000))
	};
}

const require = createRequire(import.meta.url);

/** DSH 数据主目录的跨平台默认值：$DSH_HOME 优先，否则 os.homedir()/.dsh。
 *  注意不可用 process.env.HOME 兜底——Windows 默认不设置 HOME（只有
 *  USERPROFILE），用它会把路径落成相对 CWD 的 ".dsh/..."，导致持久化
 *  文件（source.json / releases-cache.json）写到意外位置。os.homedir()
 *  在 Windows 返回 USERPROFILE、macOS/Linux 返回真实家目录，三平台一致。 */
function dshHomeDir() {
	return process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

/** 当前进程实际使用的 profile：宿主通过 profileContext 下发目录/名称，
 *  环境变量/命令行兜底；仍无法判断时按官方默认的 web profile（不跨 profile 扫描）。 */
export function currentProfileInfo(ctx) {
	let profile = null;
	try { profile = ctx?.get?.("profileContext") ?? null; } catch {}
	const dir = typeof profile?.dir === "string" && profile.dir !== "" ? profile.dir : null;
	const name = typeof profile?.name === "string" && profile.name !== "" ? profile.name : null;
	if (dir !== null || name !== null) {
		const info = { name: name ?? path.basename(dir), dir: dir ?? path.join(dshHomeDir(), "profiles", name) };
		// 官方 profileContext 还提供运行中 dsh 包的 package.json 锚点与启动器版本；
		// 兜底判定应优先复用，而不是重新猜安装树。仅在字段有效时附加，保持返回值精简。
		if (typeof profile?.installAnchor === "string" && profile.installAnchor !== "") info.installAnchor = profile.installAnchor;
		if (typeof profile?.runtimeVersion === "string" && semver.valid(profile.runtimeVersion) !== null) info.runtimeVersion = profile.runtimeVersion;
		return info;
	}
	const envDir = process.env.DSH_PROFILE_DIR;
	if (typeof envDir === "string" && envDir !== "") return { name: path.basename(envDir), dir: envDir };
	const envName = process.env.DSH_PROFILE;
	if (typeof envName === "string" && envName !== "") return { name: envName, dir: path.join(dshHomeDir(), "profiles", envName) };
	// 老宿主可能既没有 profileContext 也没有环境变量：按官方语法
	// `dsh [--profile] <name> [options] [app-args...]` 推断——第一个位置参数就是
	// profile 名（包括 tui/coding/rescue 等自定义 profile），不是白名单里的 web/desktop。
	const argv = process.argv.slice(2);
	let argumentProfile = null;
	for (let index = 0; index < argv.length; index += 1) {
		if (argv[index] === "--profile" && typeof argv[index + 1] === "string" && !argv[index + 1].startsWith("-")) {
			argumentProfile = argv[index + 1];
			break;
		}
		if (argv[index].startsWith("--profile=")) {
			argumentProfile = argv[index].slice("--profile=".length);
			break;
		}
	}
	if (argumentProfile !== null && argumentProfile !== "") {
		return { name: argumentProfile, dir: path.join(dshHomeDir(), "profiles", argumentProfile) };
	}
	// 这些选项带值；跳过值避免把 `dsh --from-default-profile web rescue` 的
	// `web` 或 `dsh --port 3080 web` 的 `3080` 误当成 profile。
	const VALUE_OPTIONS = new Set([
		"--from-default-profile", "--patch", "--port", "--host", "--public-url",
		"--trusted-host", "--tls-cert", "--tls-key"
	]);
	let command = null;
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument === "--") break;
		if (VALUE_OPTIONS.has(argument)) { index += 1; continue; }
		if (argument.startsWith("-")) continue;
		command = argument;
		break;
	}
	// `dsh plugin ...` 是插件管理子命令，不是 profile；没有 --profile 时回退默认 web。
	const defaultProfile = command !== null && command !== "plugin" ? command : "web";
	return { name: defaultProfile, dir: path.join(dshHomeDir(), "profiles", defaultProfile) };
}

/** 当前宿主是不是「官方桌面端托管」的 DSH 运行时。
 *
 *  官方 Windows/macOS 桌面端把 dsh 打包在只读 app.asar 内，版本随桌面应用整体
 *  更新；对它做 npm 一键更新必然失败（预检校验、写入只读 asar、回滚都会碰壁），
 *  因此「关于」只展示版本/更新详情，并引导用户走官方更新入口。
 *
 *  判定要同时有 Electron 宿主（process.versions.electron）与下列任一决定性信号：
 *    - profileContext.packageManager 存在：打包应用注入自带运行时（Desktop 的
 *      包管理器由 Electron 主进程下发，本版本 profileContext 就以此表达）；
 *    - profileContext.name === "desktop"：部分版本会直接暴露 profile 身份；
 *    - 运行中的 dsh 包根位于 *.asar 内：打包桌面端的决定性证据。
 *  普通 npm/Node 宿主这些信号都不成立 → managed=false，行为与修复前完全一致
 *  （因此 Linux 端逻辑不受影响）。runtime 参数仅为测试注入 Electron 版本。
 */
export function desktopRuntimeInfo(ctx, runtime = { electron: process.versions.electron }) {
	let profile = null;
	try { profile = ctx?.get?.("profileContext") ?? null; } catch {}
	let installRoot = null;
	try { installRoot = resolvePackageRoot("@deepseek-ai/dsh"); } catch {}
	let realRoot = installRoot;
	if (typeof installRoot === "string") {
		try { realRoot = realpathSync(installRoot); } catch { realRoot = installRoot; }
	}
	const insideAsar = typeof realRoot === "string" && /(?:^|[\\/])[^\\/]+\.asar(?:\.unpacked)?(?:[\\/]|$)/i.test(realRoot);
	const packagedRuntime = Boolean(profile && typeof profile === "object" && profile.packageManager !== undefined && profile.packageManager !== null);
	const electron = typeof runtime.electron === "string" && runtime.electron !== "" ? runtime.electron : null;
	return {
		managed: Boolean(electron && (profile?.name === "desktop" || packagedRuntime || insideAsar)),
		profile: typeof profile?.name === "string" ? profile.name : null,
		installRoot: realRoot,
		electron,
		// 官方桌面端 carrier 提供的 pnpm 运行时：用于绕过 CLI 对 desktop profile
		// 的专属保护（`dsh plugin --profile desktop` 会被普通 CLI 拒绝）。
		packageManager: profile && typeof profile === "object" && profile.packageManager != null ? profile.packageManager : null
	};
}

/** 桌面端 DSH 更新的统一引导文案（宿主 409 与客户端提示共用同一口径）。 */
const DESKTOP_MANAGED_UPDATE_HINT =
	"当前 DSH 由 DeepSeek Harness 桌面应用管理，版本随桌面应用更新。请使用主界面左侧栏右下角的更新提示升级，或下载官方安装包覆盖安装。";

/** 读取指定包目录下 package.json 的 version；失败返回占位符（纯磁盘读取，
 *  不受 require 解析缓存 / 挂载差异影响）。 */
function versionFromDir(dir, fallback) {
	if (!dir) return fallback;
	try {
		const parsed = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
		return typeof parsed.version === "string" && parsed.version !== "" ? parsed.version : fallback;
	} catch {
		return fallback;
	}
}

/** 定位已安装 npm 包的根目录（多锚点，修复“vunknown”）：
 *  1) require 解析（profile 树内可用时优先）；
 *  2) 磁盘探测常见安装位置（当前/全部 profile 树、npm 全局 root）；
 *  3) 从正在运行的 CLI 入口（process.argv[1] realpath）向上爬，按 name 匹配包根。 */
function resolvePackageRoot(spec) {
	// The running CLI is authoritative; a profile can contain a different dsh.
	const running = packageRootFromEntry(process.argv[1], spec);
	if (running) return running;
	for (const candidate of [`${spec}/package.json`, spec]) {
		try { const root = packageRootFromEntry(require.resolve(candidate), spec); if (root) return root; } catch {}
	}
	const home = dshHomeDir();
	const modules = [path.join(home, "profiles", "web", "node_modules"), path.join(home, "profiles", "node_modules"), path.join(home, "node_modules")];
	try { for (const profile of fs.readdirSync(path.join(home, "profiles"))) modules.push(path.join(home, "profiles", profile, "node_modules")); } catch {}
	modules.push(path.resolve(path.dirname(process.execPath), "../lib/node_modules"), path.join(path.dirname(process.execPath), "node_modules"), path.join(os.homedir(), ".npm-global", "lib", "node_modules"));
	for (const dir of modules) {
		try {
			const root = fs.realpathSync(path.join(dir, spec));
			if (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).name === spec) return root;
		} catch {}
	}
	return null;
}

/** 宿主应用（apps/cli，即 @deepseek-ai/dsh）版本。 */
function currentVersion() {
	const dir = resolvePackageRoot("@deepseek-ai/dsh");
	return dir ? versionFromDir(dir, "unknown") : "unknown";
}

/** `/dsh-about/ready` 专用：`currentVersion()` 会走 `resolvePackageRoot()` 的多锚点
 *  磁盘探测，而客户端看门狗是 1s 级轮询，不能每次都全盘扫一遍，故加 500ms 记忆。
 *  只影响这个轻量端点；`/describe` 仍用实时值。 */
let readyVersionMemo = null;
function cachedCurrentVersion() {
	const now = Date.now();
	if (readyVersionMemo !== null && now - readyVersionMemo.at < 500) return readyVersionMemo.value;
	const value = currentVersion();
	readyVersionMemo = { at: now, value };
	return value;
}

/** Web 前端（@deepseek-ai/dsh-web-frontend）版本。 */
function webVersion() {
	const dir = resolvePackageRoot("@deepseek-ai/dsh-web-frontend");
	return dir ? versionFromDir(dir, "unknown") : "unknown";
}

/* ───────────── 本插件自身（版本 / 安装形态 / 自更新） ───────────── */

/** 本插件自身的包根与版本：宿主半体文件所在目录的上一级即包根，因此
 *  link:（本地开发）与 npm 安装都读到「正在运行的这份代码」的自述清单——
 *  不能走 resolvePackageRoot（link 安装下 profile 里的键名可能是临时别名）。 */
export function pluginSelfManifest() {
	const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
	try {
		const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
		return {
			root,
			name: typeof pkg.name === "string" && pkg.name !== "" ? pkg.name : name,
			version: typeof pkg.version === "string" && pkg.version !== "" ? pkg.version : "unknown"
		};
	} catch {
		return { root, name, version: "unknown" };
	}
}

/** 反查「安装并引用本插件的那个 profile」：自更新要走
 *  `dsh plugin --profile <name> add`，而该子命令的 --profile 必填，插件运行期
 *  没有环境变量能直接读到 profile 名，只能按各 profile 的依赖清单反查。
 *  优先选「依赖实体的真实路径就是本插件当前这份代码」的那个 profile
 *  （多 profile 并存时最准），否则退回第一个声明了本插件的 profile。
 *  返回 { profile, key, spec, local }；local=true 表示 link:/file: 本地开发态。 */
export function detectPluginInstall() {
	const manifest = pluginSelfManifest();
	const profilesDir = path.join(dshHomeDir(), "profiles");
	let entries;
	try {
		entries = fs.readdirSync(profilesDir, { withFileTypes: true });
	} catch {
		return null;
	}
	let ownRoot = null;
	try {
		ownRoot = realpathSync(manifest.root);
	} catch {
		/* 源码目录不可解析时退化为字符串比较 */
	}
	let fallback = null;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const dir = path.join(profilesDir, entry.name);
		let parsed;
		try {
			parsed = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
		} catch {
			continue;
		}
		const deps = parsed && typeof parsed.dependencies === "object" && parsed.dependencies !== null ? parsed.dependencies : {};
		for (const [key, value] of Object.entries(deps)) {
			// 依赖键名两种形态都认：当前裸名 dsh-about 与旧 scoped 名 @yannzhou/dsh-about
			if (key !== manifest.name && key !== name && !LEGACY_PACKAGE_NAMES.includes(key)) continue;
			const spec = String(value);
			const found = { profile: entry.name, key, spec, local: spec.startsWith("link:") || spec.startsWith("file:") };
			if (fallback === null) fallback = found;
			try {
				const installed = realpathSync(path.join(dir, "node_modules", key));
				if (ownRoot !== null ? installed === ownRoot : installed === manifest.root) return found;
			} catch {
				/* 该 profile 里没有实体（正常：另一个 profile 装的） */
			}
		}
	}
	return fallback;
}

/** 本插件自身在 npm 上的 dist-tags（走当前选中源；5 分钟进程内缓存，
 *  失败不缓存以便快速重试；?force=1 与切源都会绕过/清空缓存）。 */
const PLUGIN_TAGS_TTL_MS = 5 * 60 * 1000;
let pluginTagsCache = { key: null, at: 0, promise: null };
function invalidatePluginTagsCache() {
	pluginTagsCache = { key: null, at: 0, promise: null };
}
async function fetchPluginDistTags(force, host) {
	const manifest = pluginSelfManifest();
	const key = `${host}|${manifest.name}`;
	if (!force && pluginTagsCache.promise !== null && pluginTagsCache.key === key && Date.now() - pluginTagsCache.at < PLUGIN_TAGS_TTL_MS) {
		return pluginTagsCache.promise;
	}
	const promise = (async () => {
		const url = `${host.replace(/\/+$/, "")}/-/package/${manifest.name}/dist-tags`;
		const res = await fetch(url, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS)
		});
		if (!res.ok) throw new Error(`npm registry responded ${res.status}`);
		const tags = await res.json();
		return tags && typeof tags === "object" ? tags : {};
	})();
	const tracked = promise.catch((error) => {
		if (pluginTagsCache.promise === tracked) invalidatePluginTagsCache();
		throw error;
	});
	pluginTagsCache = { key, at: Date.now(), promise: tracked };
	return tracked;
}

/** Every published version of this plugin on the active registry. Used to
 * validate a requested self-update target; unlike dist-tags, this also accepts
 * a version that exists but is not currently tagged. */
async function fetchPluginVersions() {
	await ensureLocalRegistryHostReady();
	const host = activeRegistryHost().replace(/\/+$/, "");
	const manifest = pluginSelfManifest();
	const res = await fetch(`${host}/${manifest.name}`, {
		headers: { Accept: "application/vnd.npm.install-v1+json" },
		signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS)
	});
	if (!res.ok) throw new Error(`npm registry responded ${res.status}`);
	const packument = await res.json();
	if (Array.isArray(packument?.versions)) return packument.versions.filter((version) => typeof version === "string");
	if (packument?.versions !== null && typeof packument?.versions === "object") return Object.keys(packument.versions);
	return [];
}

/** 插件自身版本状态：当前版本 / 安装形态 / npm 上的目标版本 / 是否有更新。
 *  npm 不可达时仍返回当前版本信息（ok=false + error），红点不出现，面板照常可用。
 *  目标版本取 latest；仅当「当前跑的是预发布版」且 next 比 latest 更新时才用 next——
 *  稳定版用户不会被预发布通道推着走。 */
export async function getPluginInfo(force = false) {
	const sourceId = activeSourceId;
	await ensureLocalRegistryHostReady(sourceId);
	const manifest = pluginSelfManifest();
	const install = detectPluginInstall();
	const info = {
		ok: true,
		name: manifest.name,
		version: manifest.version,
		installMode: install === null ? "unknown" : install.local ? "local" : "npm",
		profile: install === null ? null : install.profile,
		depKey: install === null ? null : install.key,
		depSpec: install === null ? null : install.spec,
		latest: null,
		next: null,
		newest: null,
		updateAvailable: false,
		source: registryHostFor(sourceId),
		error: null
	};
	try {
		const tags = await fetchPluginDistTags(force, info.source);
		const latest = typeof tags.latest === "string" ? semver.valid(tags.latest) : null;
		const next = typeof tags.next === "string" ? semver.valid(tags.next) : null;
		info.latest = latest;
		info.next = next;
		const currentIsPrerelease = semver.valid(info.version) !== null && info.version.includes("-");
		info.newest = currentIsPrerelease && next !== null && (latest === null || semver.gt(next, latest)) ? next : latest;
		info.updateAvailable = semver.valid(info.version) !== null && info.newest !== null && semver.gt(info.newest, info.version);
	} catch (error) {
		info.ok = false;
		info.error = String(error instanceof Error ? error.message : error);
		// 与 checkUpdate 同款：查不到时给出可执行的换源建议，而不是只留一句 fetch failed
		info.sourceHint = await unreachableSourceHint(sourceId);
	}
	return info;
}

/** 回环主机名判定：localhost / [::1] / 127.x。 */
function isLoopbackHostname(hostname) {
	if (hostname === "localhost" || hostname === "[::1]") return true;
	const parts = hostname.split(".");
	return (
		parts.length === 4 &&
		parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) &&
		parts[0] === "127"
	);
}

/** Socket-level loopback check. The Host header alone can be forged by any
 * client that reaches a non-loopback listener; use it only as an additional DNS
 * rebinding guard, never as proof of the request source. */
function isLoopbackAddress(address) {
	if (typeof address !== "string" || address === "") return false;
	const value = address.toLowerCase().startsWith("::ffff:") ? address.slice(7) : address;
	if (value === "::1" || value === "localhost") return true;
	const parts = value.split(".");
	return (
		parts.length === 4 &&
		parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) &&
		parts[0] === "127"
	);
}

/** 回环地址判定（防 DNS 重绑定）：仅允许 localhost / [::1] / 127.x 访问本插件的路由。 */
function isLoopbackRequest(req) {
	if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
	const host = req.headers.host;
	if (typeof host !== "string" || host === "") return false;
	try {
		return isLoopbackHostname(new URL(`http://${host}`).hostname);
	} catch {
		return false;
	}
}

/** 跨站请求防护：浏览器跨站 POST 若带 Origin 头，必须来自回环来源才放行。 */
function isSafeOrigin(req) {
	const origin = req.headers.origin;
	if (typeof origin !== "string" || origin === "") return true;
	try {
		return isLoopbackHostname(new URL(origin).hostname);
	} catch {
		return false;
	}
}

/** 浏览器跨站特征：Sec-Fetch-Site: cross-site 表明请求来自其他站点的页面。
 * GET 端点用它兜底（img/表单等标签可无预检触发），POST 端点走 Origin 校验。 */
function isCrossSiteRequest(req) {
	const site = req.headers["sec-fetch-site"];
	return typeof site === "string" && site.toLowerCase() === "cross-site";
}

/** 写一个 JSON 响应（extraHeaders 可选，用于 no-store 等缓存指令）。 */
function sendJson(res, status, body, extraHeaders = {}) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(payload),
		...extraHeaders
	});
	res.end(payload);
}

/** 读取并解析请求体 JSON（限流：64 KiB 足够承载一个版本号字符串；
 * 空闲超时兜底：body 迟迟未完成时主动拒绝，避免 updateInFlight 互斥被
 * 慢速客户端拖到连接超时（默认 300s）才释放）。 */
function readBody(req, timeoutMs = 30_000) {
	return new Promise((resolve, reject) => {
		let settled = false;
		let overflow = false;
		let size = 0;
		const chunks = [];
		const settle = (fn, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn(value);
		};
		// 空闲超时：30s 内未收完 body 即拒绝（尽快释放互斥），
		// 继续排空数据，400 响应照常送达
		const timer = setTimeout(() => {
			overflow = true;
			req.resume();
			settle(reject, new Error("请求体读取超时"));
		}, timeoutMs);
		const declared = Number.parseInt(String(req.headers["content-length"] ?? ""), 10);
		if (Number.isFinite(declared) && declared > 64 * 1024) {
			// 按 content-length 预检拒绝：不 destroy 连接，400 响应才能正常送达；
			// resume 把剩余请求体排空，避免连接挂起
			settle(reject, new Error("body too large"));
			req.on("error", () => { /* 排空期间的连接错误静默忽略 */ });
			req.resume();
			return;
		}
		req.on("data", (chunk) => {
			if (overflow) return;
			size += chunk.length;
			if (size > 64 * 1024) {
				// 超限时只拒绝、不断开：继续把剩余数据排空，让 400 响应送达
				overflow = true;
				settle(reject, new Error("body too large"));
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (overflow) return;
			try {
				settle(resolve, JSON.parse(Buffer.concat(chunks).toString("utf8")));
			} catch (error) {
				settle(reject, new Error(`invalid json body: ${String(error)}`));
			}
		});
		req.on("error", (error) => settle(reject, error));
	});
}

const REGISTRY_FETCH_TIMEOUT_MS = 15_000;

/* ───────────── 更新源（registry 选择） ─────────────
 * 插件可选的 npm registry 来源。activeSourceId 为模块级可变状态，
 * 由 /dsh-about/source 读写并落盘 source.json（$DSH_HOME/dsh-about/，
 * 随版本记录缓存同目录，卸载钩子一并清理）。所有 npm registry 请求
 * （dist-tags / packument / npm install）统一走当前选中源，保证
 * 「查到哪个源就在哪个源安装」的一致性。 */
const REGISTRY_SOURCES = Object.freeze({
	official: Object.freeze({
		id: "official",
		label: "国外官方 (registry.npmjs.org)",
		host: "https://registry.npmjs.org/"
	}),
	npmmirror: Object.freeze({
		id: "npmmirror",
		label: "国内镜像 (registry.npmmirror.com)",
		host: "https://registry.npmmirror.com/"
	}),
	local: Object.freeze({
		id: "local",
		label: "本地配置 (跟随 npm config)",
		host: null // 运行时解析
	})
});

function isRegistrySourceId(value) {
	return typeof value === "string" && Object.hasOwn(REGISTRY_SOURCES, value);
}

/** 当前选中的源 id；默认国外官方（向后兼容 v1.2.0 及更早的写死行为）。 */
let activeSourceId = "official";

const SOURCE_FILE = path.join(dshHomeDir(), "dsh-about", "source.json");

/** 解析「本地配置」源的 registry host：读 npm config get registry。
 *  结果进程内缓存——npm config 变更需重启 dsh 才生效，可接受；避免每次
 *  GET /source / 延迟检测都 spawn 一次 npm（此前选非 local 源也白 spawn）。 */
let localRegistryHostCache = null;
/** registry host 入口校验：必须是合法 http(s) URL 且不含 shell/空白元字符。
 *  该值历史上曾直接拼进 shell:true 的命令行（含 & 即被 cmd 解释为命令连接
 *  符），现已改走 npm_config_registry 环境变量不经 shell；但值仍会进入
 *  fetch URL 模板，故入口继续把严。 */
function isSafeRegistryHost(host) {
	if (typeof host !== "string" || host === "" || /[\s&()^<>|"%`$]/.test(host)) return false;
	try {
		const u = new URL(host);
		return u.protocol === "http:" || u.protocol === "https:";
	} catch {
		return false;
	}
}

function resolveLocalRegistryHost() {
	if (localRegistryHostCache !== null) return localRegistryHostCache;
	try {
		const { spawnSync } = require("node:child_process");
		const npm = resolveNpmCommand();
		const r = spawnSync(npm.command, [...npm.argsPrefix, "config", "get", "registry"], {
			encoding: "utf8",
			timeout: 10_000,
			// 与当前 Node 配套的 npm JS 入口，不经 shell 拼接。
			shell: npm.shell,
			// 所有平台保持无额外控制台窗口。
			windowsHide: true,
			env: { ...process.env, NO_COLOR: "1" }
		});
		if (r.status === 0 && typeof r.stdout === "string") {
			const host = r.stdout.trim();
			if (isSafeRegistryHost(host)) {
				localRegistryHostCache = host;
				return host;
			}
		}
	} catch { /* 回退默认 */ }
	localRegistryHostCache = "https://registry.npmjs.org/";
	return localRegistryHostCache;
}

/** 异步预热「本地配置」源的 registry host（O3）。
 *  同步版 `resolveLocalRegistryHost()` 走 `spawnSync`，首次调用最多阻塞主线程
 *  10s；这里在插件启动时先异步跑一次同样的 `npm config get registry` 把结果写进
 *  缓存，请求路径就不会撞上这个同步阻塞。缓存未就绪时同步版照旧兜底，行为不变。 */
let localRegistryHostPrewarm = null;

function resolveLocalRegistryHostAsync() {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (host) => {
			if (settled) return;
			settled = true;
			resolve(host);
		};
		let child;
		try {
			const npm = resolveNpmCommand();
			child = spawn(npm.command, [...npm.argsPrefix, "config", "get", "registry"], {
				stdio: ["ignore", "pipe", "ignore"],
				shell: npm.shell,
				windowsHide: true,
				env: { ...process.env, NO_COLOR: "1" }
			});
		} catch {
			finish("https://registry.npmjs.org/");
			return;
		}
		let out = "";
		child.stdout?.on("data", (chunk) => {
			out = (out + String(chunk)).slice(-4096);
		});
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {
				/* 已退出 */
			}
			finish("https://registry.npmjs.org/");
		}, 10_000);
		timer.unref?.();
		child.on("error", () => {
			clearTimeout(timer);
			finish("https://registry.npmjs.org/");
		});
		child.on("close", () => {
			clearTimeout(timer);
			const host = out.trim();
			finish(isSafeRegistryHost(host) ? host : "https://registry.npmjs.org/");
		});
	});
}

/** 启动时（或首次需要时）异步预热；同一时刻只跑一次。 */
function prewarmLocalRegistryHost() {
	if (localRegistryHostCache !== null) return Promise.resolve(localRegistryHostCache);
	if (localRegistryHostPrewarm !== null) return localRegistryHostPrewarm;
	localRegistryHostPrewarm = resolveLocalRegistryHostAsync()
		.then((host) => {
			// 同步路径可能已抢先写入（用户在预热完成前就触发了同步兜底）：保留先到者
			if (localRegistryHostCache === null) localRegistryHostCache = host;
			return localRegistryHostCache;
		})
		.finally(() => {
			localRegistryHostPrewarm = null;
		});
	return localRegistryHostPrewarm;
}

/** 当前选中源是「本地配置」时，等一次异步预热（其它源不触及，立即返回）。
 *  纯优化：预热完成即命中缓存，不会触发同步 spawnSync。 */
async function ensureLocalRegistryHostReady(sourceId = activeSourceId) {
	if (REGISTRY_SOURCES[sourceId]?.host === null) await prewarmLocalRegistryHost();
}

/** 取某源的实际 registry host（含本地配置的运行时解析）。 */
function registryHostFor(sourceId) {
	const source = isRegistrySourceId(sourceId) ? REGISTRY_SOURCES[sourceId] : null;
	if (!source) return REGISTRY_SOURCES.official.host;
	if (source.host !== null) return source.host;
	return resolveLocalRegistryHost();
}

/** 当前选中源的实际 registry host。 */
function activeRegistryHost() {
	return registryHostFor(activeSourceId);
}

/** 从磁盘读选中源（文件缺失/损坏回退默认）。 */
function readSourceState() {
	try {
		const parsed = JSON.parse(readFileSync(SOURCE_FILE, "utf8"));
		if (parsed !== null && typeof parsed === "object" && isRegistrySourceId(parsed.source)) {
			return parsed.source;
		}
	} catch { /* 首次运行 / 缺失 / 损坏 */ }
	return "official";
}

/** 先原子写入再切换内存状态，确保立即重启也能读回选择。 */
function writeSourceState(sourceId) {
	try {
		writeJsonAtomic(SOURCE_FILE, { source: sourceId });
	} catch (error) {
		throw new Error(`保存更新源失败：${error instanceof Error ? error.message : String(error)}`);
	}
}

/** 探测某 registry 源到 dist-tags 端点的延迟与连通性。
 *  返回 { ok, ms, status, error }；ok=false 表示连不上/超时（失败标红）。 */
async function pingRegistry(sourceId) {
	// 本地配置源需要先异步预热（O3），避免在请求路径里同步 spawn 最长 10s
	await ensureLocalRegistryHostReady(sourceId);
	const host = registryHostFor(sourceId).replace(/\/+$/, "");
	const url = `${host}/-/package/@deepseek-ai/dsh/dist-tags`;
	const start = Date.now();
	try {
		const res = await fetch(url, {
			signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS),
			headers: { Accept: "application/json" }
		});
		const ms = Date.now() - start;
		if (!res.ok) return { ok: false, ms, status: res.status, error: `HTTP ${res.status}` };
		// 消耗响应体（极小，67B）确保拿到完整响应而非仅首包
		await res.arrayBuffer();
		return { ok: true, ms, status: res.status, error: null };
	} catch (error) {
		return {
			ok: false,
			ms: Date.now() - start,
			status: null,
			error: String(error instanceof Error ? error.message : error)
		};
	}
}

// 启动时载入持久化的源选择
activeSourceId = readSourceState();

/** 「当前源不可达」时的可操作提示（Windows 侧验证发现：原先只报 `fetch failed`）。
 *
 *  现实场景：某些网络下 registry.npmjs.org 对 Node 的 fetch（undici）完全不可达
 *  （实测 ETIMEDOUT），而 registry.npmmirror.com 正常。此时用户看到的只有
 *  「检查更新失败：fetch failed」，既不知道原因，也不知道服务器已经能测出哪个源可用。
 *
 *  本函数只在**失败路径**被调用：探测另一个内置源，若可用就返回一句可执行建议。
 *  结果做进程内短缓存，避免每次失败都重复探测；探测本身失败则返回 null（不给误导性提示）。 */
const sourceHintCache = new Map();
const SOURCE_HINT_TTL_MS = 30_000;
async function unreachableSourceHint(sourceId) {
	const cached = sourceHintCache.get(sourceId);
	if (cached && Date.now() - cached.at < SOURCE_HINT_TTL_MS) return cached.text;
	let text = null;
	// 依次尝试「不是当前源」的两个内置源，取第一个可达的给出建议
	for (const id of Object.keys(REGISTRY_SOURCES)) {
		if (id === sourceId) continue;
		try {
			const probe = await pingRegistry(id);
			if (probe.ok) {
				text = `当前更新源（${REGISTRY_SOURCES[sourceId]?.label ?? sourceId}）不可达，`
					+ `但已检测到「${REGISTRY_SOURCES[id].label}」可用（${probe.ms}ms）；`
					+ "可在上方「更新源」处切换后重试。";
				break;
			}
		} catch {
			/* 探测失败就试下一个；全不通则不给提示 */
		}
	}
	sourceHintCache.set(sourceId, { at: Date.now(), text });
	return text;
}

const GITHUB_RELEASES_URL = "https://api.github.com/repos/deepseek-ai/deepseek-harness/releases?per_page=10";
/** 进程内并发合并：同一时刻的 GitHub 请求合并为一次；是否实际访问 GitHub 由 /releases 路由按磁盘缓存状态决定。 */
let releasesInflight = null;

/** 拉取官方 GitHub Releases（最多 10 个），规整为最小展示字段。 */
async function fetchReleases() {
	const token = effectiveGithubToken();
	const res = await fetch(GITHUB_RELEASES_URL, {
		headers: {
			"User-Agent": "dsh-about",
			Accept: "application/vnd.github+json",
			...(token === "" ? {} : { Authorization: `Bearer ${token}` })
		},
		signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS)
	});
	if (!res.ok) throw new Error(`GitHub 接口返回 ${res.status}`);
	const arr = await res.json();
	if (!Array.isArray(arr)) throw new Error("GitHub 返回格式异常");
	return arr
		.filter((release) => typeof release.tag_name === "string" && release.draft !== true)
		.slice(0, 10)
		.map((release) => ({
			version: release.tag_name.replace(/^dsh-v/i, ""),
			name: typeof release.name === "string" && release.name !== "" ? release.name : release.tag_name,
			prerelease: release.prerelease === true,
			publishedAt: typeof release.published_at === "string" ? release.published_at.slice(0, 10) : "",
			body: typeof release.body === "string" ? release.body : ""
		}));
}

/** 版本记录读取：不缓存，并发请求合并（组件重挂载时不会重复打 GitHub）。 */
async function getReleases() {
	if (releasesInflight === null) {
		releasesInflight = fetchReleases().finally(() => {
			releasesInflight = null;
		});
	}
	return releasesInflight;
}

/* ───────────── 本地磁盘持久化（替代浏览器 localStorage） ───────────── */
/** 版本记录内容缓存与「当日已尝试」标记统一落盘到这一文件。 */
const DATA_DIR = path.join(dshHomeDir(), "dsh-about");
const RELEASES_CACHE_FILE = path.join(DATA_DIR, "releases-cache.json");

/* ───────────── GitHub 认证（可选 PAT） ─────────────
 * 未认证的 REST 请求按出口 IP 计 60 次/小时，共享代理/机房节点常被打满并返回 403
 * （界面显示「获取版本更新失败：GitHub 接口返回 403」）。配置 token 后按账号计
 * 5000 次/小时。token 只存本机 auth.json，接口只回掩码，不写日志。 */
const AUTH_FILE = path.join(DATA_DIR, "auth.json");

/** 进程内生效的 token：启动时载入，保存后立即更新（无需重启 dsh）。 */
let githubToken = readGithubToken();

/** 从磁盘读 token（文件缺失/损坏/空值一律视为未配置）。 */
function readGithubToken() {
	try {
		const parsed = JSON.parse(readFileSync(AUTH_FILE, "utf8"));
		if (parsed !== null && typeof parsed === "object" && typeof parsed.token === "string") return parsed.token.trim();
	} catch { /* 未配置 / 文件缺失 / 损坏 */ }
	return "";
}

/** 把 token 同步落盘（空串 = 清除）。同步写：保存后紧接着的重新拉取必须看到新值。 */
function writeGithubToken(token) {
	try {
		fs.mkdirSync(DATA_DIR, { recursive: true });
		if (token === "") {
			fs.rmSync(AUTH_FILE, { force: true });
			return;
		}
		writeSecretFile(AUTH_FILE, JSON.stringify({ token }, null, 2));
	} catch { /* 写失败仅本次不持久化，不影响已生效的内存值 */ }
}

/** 插件内配置优先，环境变量兜底（无界面/CI 场景仍可用 GITHUB_TOKEN）。 */
function effectiveGithubToken() {
	return githubToken !== "" ? githubToken : (process.env.GITHUB_TOKEN || "");
}

/** 掩码展示：只露前 4 位与后 4 位，短值只露前 2 位。 */
function maskToken(token) {
	return token.length <= 10 ? `${token.slice(0, 2)}…` : `${token.slice(0, 4)}…${token.slice(-4)}`;
}

/** 认证状态（GET /auth 与保存后的回执共用）。 */
function authStatus() {
	const configured = githubToken !== "";
	const effective = effectiveGithubToken();
	return {
		configured,
		fromEnv: !configured && effective !== "",
		masked: effective === "" ? "" : maskToken(effective),
		// 「在线认证」是否可用：只有配置了 OAuth App 的 client_id 才能发起设备码授权。
		// 前端据此决定那个按钮是可用还是给注册指引，而不是点了才发现不行。
		deviceAvailable: deviceClientId() !== ""
	};
}

/** 试打一次 GitHub Releases：验证凭据有效性并读回配额余量（失败也返回余量，便于判断是否被限流）。 */
async function testGithubAuth(token) {
	const headers = { "User-Agent": "dsh-about", Accept: "application/vnd.github+json" };
	if (token !== "") headers.Authorization = `Bearer ${token}`;
	try {
		const res = await fetch(GITHUB_RELEASES_URL, {
			headers,
			signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS)
		});
		const num = (name) => {
			const value = Number.parseInt(String(res.headers.get(name) ?? ""), 10);
			return Number.isFinite(value) ? value : null;
		};
		const remaining = num("x-ratelimit-remaining");
		const limit = num("x-ratelimit-limit");
		const reset = num("x-ratelimit-reset");
		return {
			authenticated: token !== "",
			status: res.status,
			success: res.ok,
			limit,
			remaining,
			resetAt: reset === null ? null : new Date(reset * 1000).toISOString(),
			error: res.ok
				? null
				: res.status === 401
					? "token 无效或已过期"
					: res.status === 403
						? (token === ""
							? (remaining === 0 ? "该来源 IP 的未认证配额已用完（60 次/小时）" : "被 GitHub 拒绝（未认证或触发次级限流）")
							: (remaining === 0 ? "该 token 的配额已用完" : "被 GitHub 拒绝（token 权限不足或触发次级限流）"))
						: `GitHub 接口返回 ${res.status}`
		};
	} catch (error) {
		return {
			authenticated: token !== "",
			status: null,
			success: false,
			limit: null,
			remaining: null,
			resetAt: null,
			error: String(error instanceof Error ? error.message : error)
		};
	}
}

/* ───────────── GitHub 设备码授权（「在线认证」，RFC 8628） ─────────────
 * 设备码流程**不需要 client_secret**——这正是它能在插件里用的唯一原因：
 * 网页授权流程必须携带 client_secret，而本插件是公开分发的，等于泄露。
 * client_id 反过来是公开信息（不是密钥），注册一次即可长期分发使用。
 *
 * 维护者注册（一次性）：GitHub → Settings → Developer settings → OAuth Apps →
 * New OAuth App。Homepage URL / Callback URL 填任意合法地址即可（设备码流程
 * 不使用回调），唯一关键是勾上 “Enable Device Flow”。把 client_id 填在下面。
 *
 * 未配置时「在线认证」会给出这段指引；「自定义」粘贴 token 的路径始终可用。
 * 凭据落地与「自定义」完全一致（同一个 auth.json、同一套掩码回显），
 * 区别只在获取方式：一个由人在浏览器里点授权，一个由人粘贴。 */
const GITHUB_DEVICE_CLIENT_ID = "Ov23li8wTMvdXYqlwS7Z";
const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_DEVICE_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** GitHub 规定的最短轮询间隔是 5s；slow_down 时官方要求 +5s，这里各留一点余量。 */
const DEVICE_MIN_INTERVAL_MS = 5_000;
const DEVICE_SLOWDOWN_STEP_MS = 5_000;

/** 发起设备码授权所需的 client_id；env 可覆盖（自测 / 自托管）。 */
function deviceClientId() {
	// 用 `in process.env` 而非 `||`：显式置空（VAR=""）表示「本次强制视为未配置」。
	// 这样自测可以压掉发布包里烧入的默认值，用例也不必依赖该常量的具体取值。
	const raw = "DSH_ABOUT_GITHUB_CLIENT_ID" in process.env
		? process.env.DSH_ABOUT_GITHUB_CLIENT_ID
		: GITHUB_DEVICE_CLIENT_ID;
	return String(raw || "").trim();
}

/** 进程内的一次授权尝试（同时只允许一个，与平台 authorization 接缝「每键一次尝试」语义一致）。
 *  状态放宿主侧而非浏览器：轮询由宿主发起，device_code 永不下发到前端。 */
let deviceFlow = null;
// 同一宿主可能同时收到多个标签页的 start；共享启动 Promise，避免各自向 GitHub
// 申请不同验证码。generation 用于让取消前发出的慢响应失效。
let deviceFlowGeneration = 0;
let deviceFlowStart = null;

function deviceFlowInfo(flow) {
	return {
		userCode: flow.userCode,
		verificationUri: flow.verificationUri,
		intervalMs: flow.intervalMs,
		expiresIn: Math.max(0, Math.round((flow.expiresAt - Date.now()) / 1000))
	};
}

/** 发起一次设备码授权：向 GitHub 索取 user_code 与 device_code。 */
async function startDeviceFlow() {
	if (deviceFlow !== null && Date.now() < deviceFlow.expiresAt) return deviceFlowInfo(deviceFlow);
	const generation = deviceFlowGeneration;
	if (deviceFlowStart?.generation === generation) return deviceFlowStart.promise;
	const clientId = deviceClientId();
	if (clientId === "") {
		throw Object.assign(new Error("尚未配置 GitHub OAuth App 的 client_id"), { code: "NO_CLIENT_ID" });
	}
	// 公开仓库只读不需要任何 scope：不传 scope 即无权限 token，与「自定义」粘贴同口径。
	const operation = (async () => {
		try {
			const res = await fetch(GITHUB_DEVICE_CODE_URL, {
				method: "POST",
				headers: {
					Accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
					"User-Agent": "dsh-about"
				},
				body: new URLSearchParams({ client_id: clientId }).toString(),
				signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS)
			});
			const data = await res.json().catch(() => null);
			if (generation !== deviceFlowGeneration) return { canceled: true };
			if (!res.ok || data === null || typeof data.user_code !== "string" || typeof data.device_code !== "string") {
				// GitHub 对「不存在」与「没开通 Device Flow」的 client_id 一律回 404 {"error":"Not Found"}，
				// 刻意不区分二者；这里翻译成人能看懂的话。
				const detail = data !== null && typeof data.error === "string" ? data.error : `HTTP ${res.status}`;
				const code = res.status === 404 || /not found/i.test(detail) ? "BAD_CLIENT_ID" : "DEVICE_START_FAILED";
				throw Object.assign(new Error(`GitHub 拒绝设备码请求：${detail}`), { code, status: res.status });
			}
			const interval = Number.parseInt(String(data.interval ?? ""), 10);
			const expiresIn = Number.parseInt(String(data.expires_in ?? ""), 10);
			deviceFlow = {
				deviceCode: data.device_code,
				userCode: String(data.user_code),
				verificationUri: typeof data.verification_uri === "string" ? data.verification_uri : "https://github.com/login/device",
				intervalMs: Math.max(Number.isFinite(interval) ? interval * 1000 : DEVICE_MIN_INTERVAL_MS, DEVICE_MIN_INTERVAL_MS) + 500,
				expiresAt: Date.now() + (Number.isFinite(expiresIn) ? expiresIn * 1000 : 900_000),
				lastPolledAt: 0
			};
			return deviceFlowInfo(deviceFlow);
		} catch (error) {
			if (generation !== deviceFlowGeneration) return { canceled: true };
			throw error;
		}
	})();
	const pending = { generation, promise: operation };
	deviceFlowStart = pending;
	try {
		return await operation;
	} finally {
		if (deviceFlowStart === pending) deviceFlowStart = null;
	}
}

/** 轮询一次授权结果；宿主自行节流，前端可以放心高频轮询。 */
async function pollDeviceFlow() {
	const flow = deviceFlow;
	if (flow === null) return { state: "idle" };
	if (Date.now() >= flow.expiresAt) {
		deviceFlow = null;
		return { state: "expired" };
	}
	const now = Date.now();
	if (now - flow.lastPolledAt < flow.intervalMs) {
		// 未到下一次该问的时刻：直接回等待，不打扰 GitHub（否则会触发 slow_down）
		return { state: "pending", userCode: flow.userCode, verificationUri: flow.verificationUri };
	}
	flow.lastPolledAt = now;
	let res;
	try {
		res = await fetch(GITHUB_DEVICE_TOKEN_URL, {
			method: "POST",
			headers: {
				Accept: "application/json",
				"content-type": "application/x-www-form-urlencoded",
				"User-Agent": "dsh-about"
			},
			body: new URLSearchParams({
				client_id: deviceClientId(),
				device_code: flow.deviceCode,
				grant_type: GITHUB_DEVICE_GRANT
			}).toString(),
			signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS)
		});
	} catch (error) {
		if (deviceFlow !== flow) return { state: "idle", canceled: true };
		// 单次网络抖动不该中断授权：保持等待，下一轮继续
		return { state: "pending", userCode: flow.userCode, verificationUri: flow.verificationUri, error: String(error instanceof Error ? error.message : error) };
	}
	const data = await res.json().catch(() => null);
	if (deviceFlow !== flow) return { state: "idle", canceled: true };
	if (data === null) {
		return { state: "pending", userCode: flow.userCode, verificationUri: flow.verificationUri, error: `GitHub 返回了非 JSON 响应（HTTP ${res.status}）` };
	}
	if (typeof data.access_token === "string" && data.access_token !== "") {
		// 拿到凭据：与「自定义」走同一条落地路径（内存即时生效 + auth.json 0600）
		githubToken = data.access_token;
		writeGithubToken(data.access_token);
		deviceFlow = null;
		return { state: "authorized", ...authStatus() };
	}
	switch (data.error) {
		case "authorization_pending":
			return { state: "pending", userCode: flow.userCode, verificationUri: flow.verificationUri };
		case "slow_down":
			flow.intervalMs += DEVICE_SLOWDOWN_STEP_MS;
			return { state: "pending", userCode: flow.userCode, verificationUri: flow.verificationUri };
		case "expired_token":
			deviceFlow = null;
			return { state: "expired" };
		case "access_denied":
			deviceFlow = null;
			return { state: "denied" };
		default:
			return { state: "error", error: typeof data.error === "string" ? data.error : "未知的授权错误" };
	}
}

/** 本地时区的今天，形如 2026-08-21。 */
function todayStr() {
	const d = new Date();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${d.getFullYear()}-${m}-${day}`;
}

/** 从磁盘读取缓存状态；文件缺失或损坏时返回空状态。 */
async function readReleasesState() {
	try {
		const raw = await fsp.readFile(RELEASES_CACHE_FILE, "utf8");
		const parsed = JSON.parse(raw);
		if (parsed !== null && typeof parsed === "object") {
			return {
				fetchedOn: typeof parsed.fetchedOn === "string" ? parsed.fetchedOn : "",
				attemptedOn: typeof parsed.attemptedOn === "string" ? parsed.attemptedOn : "",
				releases: Array.isArray(parsed.releases) ? parsed.releases : []
			};
		}
	} catch {
		/* 首次运行 / 文件缺失 / 解析失败：视为无缓存 */
	}
	return { fetchedOn: "", attemptedOn: "", releases: [] };
}

/** 把缓存状态写入磁盘（目录不存在时自动创建）。 */
async function writeReleasesState(state) {
	try {
		await fsp.mkdir(DATA_DIR, { recursive: true });
		await fsp.writeFile(RELEASES_CACHE_FILE, JSON.stringify(state, null, 2), "utf8");
	} catch {
		/* 写失败不影响本次响应，仅退化为无缓存 */
	}
}

/** 按「当日门控 + 磁盘缓存」取版本记录（与 /releases 路由同一策略，供检查更新复用）：
 *  当天已成功缓存 → 直接返回（不再访问网络）；当天已尝试失败 → 返回旧内容；
 *  否则实时拉取并写缓存。结果带 fresh 标记表示本次是否实时拉取，error 为失败原因。 */
async function getReleasesCached() {
	const today = todayStr();
	const state = await readReleasesState();
	if (state.fetchedOn === today) {
		return { ok: true, releases: state.releases, fresh: false, error: null };
	}
	if (state.attemptedOn === today) {
		return { ok: false, releases: state.releases, fresh: false, error: "当日自动拉取已失败" };
	}
	try {
		const releases = await getReleases();
		if (releases.length === 0) {
			// 空列表视为「无有效数据」：不写成功缓存，只记当日已尝试，
			// 避免当天被空缓存卡死（否则 /releases 与 /check 的 GitHub 检测当天内不再恢复）
			await writeReleasesState({ fetchedOn: state.fetchedOn, attemptedOn: today, releases: state.releases });
			return { ok: false, releases: state.releases, fresh: false, error: "GitHub 未返回有效版本记录" };
		}
		await writeReleasesState({ fetchedOn: today, attemptedOn: today, releases });
		return { ok: true, releases, fresh: true, error: null };
	} catch (error) {
		await writeReleasesState({ fetchedOn: state.fetchedOn, attemptedOn: today, releases: state.releases });
		return { ok: false, releases: state.releases, fresh: false, error: String(error instanceof Error ? error.message : error) };
	}
}

/** 当前选中源对应的 dist-tags 端点 URL（随源切换动态变化）。 */
function registryTagsUrl(sourceId = activeSourceId) {
	return `${registryHostFor(sourceId).replace(/\/+$/, "")}/-/package/@deepseek-ai/dsh/dist-tags`;
}

/** 当前选中源对应的缩写 packument URL。 */
function packumentUrl(sourceId = activeSourceId) {
	return `${registryHostFor(sourceId).replace(/\/+$/, "")}/@deepseek-ai/dsh`;
}

/* npm registry 数据 60s 进程内缓存（版本数据时效性足够；带 TTL + 并发合并，
 * 避免设置页每次打开/每次检查更新都直连 registry——国内直连慢时体验差异明显）。
 * 源切换时由 invalidateRegistryCaches() 清空；fetch 失败自动失效，允许快速重试。 */
const REGISTRY_DATA_TTL_MS = 60_000;
const registryCaches = { packument: null, distTags: null }; // { key, at, promise }
function invalidateRegistryCaches() {
	registryCaches.packument = null;
	registryCaches.distTags = null;
}
/** 把一次拉取做成「TTL + 并发合并」缓存（promise 级：并发请求共享同一次网络往返）。
 *  bucketName ∈ registryCaches 的键（"packument" | "distTags"）。 */
export function cachedRegistryFetch(bucketName, key, fetcher) {
	const hit = registryCaches[bucketName];
	if (hit !== null && hit.key === key && Date.now() - hit.at < REGISTRY_DATA_TTL_MS) return hit.promise;
	const promise = Promise.resolve().then(fetcher);
	const tracked = promise.catch((error) => {
		// 失败不缓存：若仍是最新条目则清除，让后续请求能立即重试
		if (registryCaches[bucketName] !== null && registryCaches[bucketName].promise === tracked) registryCaches[bucketName] = null;
		throw error;
	});
	registryCaches[bucketName] = { key, at: Date.now(), promise: tracked };
	return tracked;
}

/** 拉取 npm 缩写 packument（一次请求同时拿到 dist-tags 与全部版本号）。
 *  走当前选中源；sourceId 可显式指定其它源（用于版本校验时与安装源一致）。
 *  60s TTL 缓存（按源分键）。 */
async function fetchPackument(sourceId = activeSourceId) {
	await ensureLocalRegistryHostReady(sourceId);
	return cachedRegistryFetch("packument", registryHostFor(sourceId), () => fetchPackumentRaw(sourceId));
}

/** 实际网络请求（缓存壳的底层实现）。 */
async function fetchPackumentRaw(targetSourceId) {
	const url = packumentUrl(targetSourceId);
	const res = await fetch(url, {
		headers: { Accept: "application/vnd.npm.install-v1+json" },
		signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS)
	});
	if (!res.ok) throw new Error(`npm registry responded ${res.status}`);
	const packument = await res.json();
	const tags = typeof packument["dist-tags"] === "object" && packument["dist-tags"] !== null ? packument["dist-tags"] : {};
	const all = Array.isArray(packument.versions)
		? packument.versions
		: typeof packument.versions === "object" && packument.versions !== null
			? Object.keys(packument.versions)
			: [];
	const rest = {};
	for (const [tag, value] of Object.entries(tags)) {
		if (tag === "latest" || tag === "next") continue;
		if (typeof value === "string" && semver.valid(value) !== null) rest[tag] = value;
	}
	return {
		latest: typeof tags.latest === "string" ? tags.latest : null,
		next: typeof tags.next === "string" ? tags.next : null,
		rest,
		versions: all,
		nodeRanges: Object.fromEntries(all.flatMap((version) => {
			const range = packument.versions[version]?.engines?.node;
			return typeof range === "string" ? [[version, range]] : [];
		}))
	};
}

/** 可安装版本列表：npm 上比当前新的合法版本 + GitHub 已发布但 npm 未同步的版本，
 *  降序取前 10，供弹窗选择。每条带 onNpm（是否已存在于 npm）与 kind（分级）。
 *  标签取全部 dist-tags（含 alpha 等开发者预览版），便于弹窗区分与标注。 */
async function getInstallableVersions(desktop = null) {
	const managed = desktop?.managed === true;
	if (managed) {
		// 桌面端：当前 DSH 只读且随桌面应用更新，不提供任何可安装版本，也不需要访问 registry。
		return { current: currentVersion(), desktopManaged: true, latest: null, next: null, rest: {}, versions: [], newest: null };
	}
	const { latest, next, rest, versions: all, nodeRanges } = await fetchPackument();
	const current = currentVersion();
	const currentValid = semver.valid(current) !== null;
	const tagOf = {};
	if (typeof latest === "string") tagOf[latest] = "latest";
	if (typeof next === "string") tagOf[next] = "next";
	if (rest !== null && typeof rest === "object") {
		for (const [tag, value] of Object.entries(rest)) {
			if (typeof value === "string" && semver.valid(value) !== null && !(value in tagOf)) tagOf[value] = tag;
		}
	}
	const onNpmSet = new Set(all.filter((v) => typeof v === "string" && semver.valid(v) !== null));
	const npmNewer = all
		.filter((v) => typeof v === "string" && semver.valid(v) !== null && (!currentValid || semver.gt(v, current)))
		.sort((a, b) => semver.rcompare(a, b))
		.map((v) => ({ version: v, onNpm: true }));
	// GitHub 上已发布、npm 未同步的版本（如 0.1.2-alpha.1）：也列入弹窗，
	// 标记 onNpm:false，便于看到完整的开发者版本线。仅纳入合法的、且比当前新的
	// 语义版本（GitHub 无 npm 版本号时按 semver 与当前比较）。
	// 尽力实时拉取，失败时回退磁盘缓存（readReleasesState 不看当日门控，缓存
	// 里即使 releases:[] 也只会得到空数组——不影响 npm 主列表）。
	const ghOnly = [];
	try {
		let releases;
		try {
			releases = await getReleases();
		} catch {
			const state = await readReleasesState();
			releases = state.releases;
		}
		for (const release of Array.isArray(releases) ? releases : []) {
			const v = release !== null && typeof release === "object" ? release.version : null;
			if (typeof v !== "string" || semver.valid(v) === null) continue;
			if (onNpmSet.has(v)) continue;
			if (currentValid && !semver.gt(v, current)) continue;
			ghOnly.push({ version: v, onNpm: false, publishedAt: typeof release.publishedAt === "string" ? release.publishedAt : "" });
		}
	} catch {
		/* GitHub 不可达时仅返回 npm 列表，不阻断 */
	}
	const merged = [...npmNewer, ...ghOnly]
		.sort((a, b) => semver.rcompare(a.version, b.version))
		.slice(0, 10)
		.map((v) => {
			const entry = { version: v.version, kind: prereleaseKind(v.version), onNpm: v.onNpm, tags: [] };
			const nodeRange = v.onNpm && typeof nodeRanges === "object" && nodeRanges !== null ? nodeRanges[v.version] ?? null : null;
			entry.nodeRange = typeof nodeRange === "string" ? nodeRange : null;
			entry.nodeCompatible = nodeRuleSatisfied(entry.nodeRange);
			if (v.onNpm) {
				if (v.version === latest) entry.tags.push("latest");
				if (v.version === next) entry.tags.push("next");
				const other = tagOf[v.version];
				if (other !== undefined && !entry.tags.includes(other)) entry.tags.push(other);
			}
			if (typeof v.publishedAt === "string" && v.publishedAt !== "") entry.publishedAt = v.publishedAt;
			return entry;
		});
	return {
		current,
		desktopManaged: false,
		latest,
		next,
		rest,
		versions: merged,
		newest: merged.length > 0 ? merged[0].version : null
	};
}

/** 查询 npm dist-tags；latest 与 next 任一失败都不阻断整个检查。
 *  同时返回其余标签（alpha/beta 等），供「开发者预览版 / Beta 测试版」纳入检查。
 *  60s TTL 缓存（按源分键），与 packument 同层。 */
async function fetchDistTags(sourceId = activeSourceId) {
	await ensureLocalRegistryHostReady(sourceId);
	return cachedRegistryFetch("distTags", registryHostFor(sourceId), () => fetchDistTagsRaw(sourceId));
}

async function fetchDistTagsRaw(sourceId) {
	const res = await fetch(registryTagsUrl(sourceId), { signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS) });
	if (!res.ok) throw new Error(`npm registry responded ${res.status}`);
	const tags = await res.json();
	const rest = {};
	if (tags !== null && typeof tags === "object") {
		for (const [tag, value] of Object.entries(tags)) {
			if (tag === "latest" || tag === "next") continue;
			if (typeof value === "string" && semver.valid(value) !== null) rest[tag] = value;
		}
	}
	return {
		latest: typeof tags.latest === "string" ? tags.latest : null,
		next: typeof tags.next === "string" ? tags.next : null,
		rest
	};
}

/** 在一组候选版本里取语义版本最大的一个；全部非法时返回 null。 */
function newestOf(candidates) {
	let best = null;
	for (const candidate of candidates) {
		if (typeof candidate !== "string" || !semver.valid(candidate)) continue;
		if (best === null || semver.gt(candidate, best)) best = candidate;
	}
	return best;
}

/** 预发布分级：把版本号归类为 stable / rc / beta / alpha（开发者预览版）。
 *  依据 semver 预发布标识符（首个连字符后的第一个点分段）：
 *    alpha  → 开发者预览版（最不稳定）
 *    beta   → Beta 测试版
 *    rc     → 发布候选（预览版）
 *  无预发布段 → stable。其余预发布标识符（如 dev/next）归入 rc 同类（预览）。
 *  非法版本号返回 null。 */
function prereleaseKind(version) {
	if (typeof version !== "string" || semver.valid(version) === null) return null;
	const dash = version.indexOf("-");
	if (dash === -1) return "stable";
	const first = version.slice(dash + 1).split(".")[0].toLowerCase();
	if (first === "alpha" || first.startsWith("alpha")) return "alpha";
	if (first === "beta" || first.startsWith("beta")) return "beta";
	if (first === "rc" || first.startsWith("rc")) return "rc";
	return "rc";
}

/** 目标版本的 engines.node 是否被当前 Node 满足（null = 未声明 / 无法评估）。
 *  与预检的 nodeCompatibility 同一口径；用于在「检查更新/版本列表」阶段就
 *  标注「当前 Node 装不了」，避免用户点到最后一步才被预检拦下。 */
function nodeRuleSatisfied(range) {
	if (typeof range !== "string" || range.trim() === "") return null;
	const result = semver.satisfies(process.versions.node, range, { includePrerelease: true });
	return result === true;
}

/** 在一组 GitHub Release 记录里取语义版本最大的一个（保留发布元数据）；全部非法时返回 null。
 *  版本统一经 semver.valid() 归一化（剥离 v 前缀），保证与 npm 版本号同口径比对。 */
function newestRelease(releases) {
	let best = null;
	for (const release of releases) {
		if (release === null || typeof release !== "object") continue;
		if (typeof release.version !== "string") continue;
		const normalized = semver.valid(release.version);
		if (normalized === null) continue;
		if (best === null || semver.gt(normalized, best.version)) best = { ...release, version: normalized };
	}
	return best;
}

/** 为版本记录列表附加 npm 同步状态（每次返回列表前对比一次 npm 注册表）：
 *  每条记录获得 onNpm（该版本是否已存在于 npm）与 aheadOfNpm（是否领先 npm 提供的版本——
 *  比当前新、且 npm latest/next 都还没有给出不低于它的版本），供客户端列表直接渲染
 *  「npm 未发布 / 未标记」角标。角标随列表下发，不依赖「检查更新」的临时快照，
 *  刷新或重开页面后依然存在。npm 暂时不可达时标记未知（onNpm=null）并正常返回列表。 */
async function npmSyncFor(current, releases) {
	const list = Array.isArray(releases) ? releases : [];
	// 统一归一化版本号（剥离 v 前缀，与 newestRelease / semver.valid 同口径），
	// 让两种「不可达」分支也输出一致的版本号，避免 onNpm 比对失配与客户端「v vX」重复前缀
	const withVersions = list.map((release) => {
		if (release === null || typeof release !== "object" || typeof release.version !== "string") return release;
		const normalized = semver.valid(release.version);
		return normalized !== null ? { ...release, version: normalized } : release;
	});
	let pack;
	try {
		pack = await fetchPackument();
	} catch (error) {
		return {
			npmReachable: false,
			npmLatest: null,
			npmNext: null,
			npmNewest: null,
			releases: withVersions.map((release) => ({ ...release, onNpm: null, aheadOfNpm: false }))
		};
	}
	const versions = Array.isArray(pack.versions) ? pack.versions : [];
	const npmNewest = newestOf([pack.latest, pack.next]);
	const currentValid = semver.valid(current) !== null;
	return {
		npmReachable: true,
		npmLatest: pack.latest,
		npmNext: pack.next,
		npmNewest,
		releases: withVersions.map((release) => {
			if (release === null || typeof release !== "object" || typeof release.version !== "string" || !semver.valid(release.version)) {
				return { ...release, kind: null, onNpm: null, aheadOfNpm: false };
			}
			const onNpm = versions.includes(release.version);
			const aheadOfNpm =
				(!currentValid || semver.gt(release.version, current)) &&
				(npmNewest === null || semver.gt(release.version, npmNewest));
			return { ...release, kind: prereleaseKind(release.version), onNpm, aheadOfNpm };
		})
	};
}

/** GitHub 同步检测（尽力而为，绝不抛出，供 /check 附带返回）：
 *  - github：GitHub 最新合法 Release 的快照 { newest, prerelease, publishedAt, updateAvailable, onNpm }；
 *    GitHub 不可达 / 无合法版本时为 null。
 *  - githubError：GitHub 侧失败原因；成功时为 null。
 *  - onNpm：该版本是否已存在于 npm 注册表（存在即可，与 dist-tag 无关）；查询失败时为 null（未知）。
 * 语义是「此刻的状态」：每次检查都实时拉取 GitHub（进程内并发合并），成功后回写当日磁盘缓存
 * （「版本更新记录」随之同步）；实时失败时退化为当日缓存，避免一次网络抖动丢掉全部信息。 */
async function githubCheckSafe(current, sourceId) {
	let releases = [];
	let liveError = null;
	try {
		const fresh = await getReleases();
		if (fresh.length === 0) throw new Error("GitHub 未返回有效版本记录");
		releases = fresh;
		await writeReleasesState({ fetchedOn: todayStr(), attemptedOn: todayStr(), releases });
	} catch (error) {
		liveError = String(error instanceof Error ? error.message : error);
		const state = await readReleasesState();
		releases = state.releases;
	}
	const newest = newestRelease(releases);
	if (newest === null) {
		return { github: null, githubError: liveError ?? null };
	}
	const github = {
		newest: newest.version,
		kind: prereleaseKind(newest.version),
		prerelease: newest.prerelease === true,
		publishedAt: typeof newest.publishedAt === "string" ? newest.publishedAt : "",
		updateAvailable: semver.valid(current) !== null ? semver.gt(newest.version, current) : true
	};
	let onNpm = null;
	try {
		const pack = await fetchPackument(sourceId);
		onNpm = Array.isArray(pack.versions) && pack.versions.includes(newest.version);
	} catch {
		/* packument 拉取失败：onNpm 保持 null（未知），不阻断主检查 */
	}
	github.onNpm = onNpm;
	return { github, githubError: liveError === null ? null : `GitHub 实时拉取失败（${liveError}），已使用本地缓存` };
}

/** 检查更新：对比当前版本与 npm latest/next 中较新者，并附带 GitHub 同步检测
 * （npm 与 GitHub 两路并发，总耗时取决于较慢的一路）。
 *  桌面端（desktop.managed）只按官方 RC 通道 latest/next 判断是否有更新，alpha
 *  等开发者预览版仅作为 preview 详情返回——官方桌面端跟随 RC 版本，不安装预览版。 */
async function checkUpdate(desktop = null) {
	const sourceId = activeSourceId;
	const managed = desktop?.managed === true;
	const current = currentVersion();
	const [tagsResult, githubResult] = await Promise.allSettled([fetchDistTags(sourceId), githubCheckSafe(current, sourceId)]);
	// GitHub 检测失败不应阻断 npm 主检查；单独的错误原因随响应返回
	const github = githubResult.status === "fulfilled" ? githubResult.value : { github: null, githubError: "GitHub 检测失败" };
	if (tagsResult.status === "rejected") {
		return {
			ok: false,
			error: `检查更新失败：${tagsResult.reason instanceof Error ? tagsResult.reason.message : tagsResult.reason}`,
			current,
			desktopManaged: managed,
			// 失败时顺带探测备选源，把「fetch failed」变成可执行的下一步
			sourceHint: await unreachableSourceHint(sourceId),
			...github
		};
	}
	const tags = tagsResult.value;
	// 候选 = latest/next + 其余标签（alpha 等开发者预览版）。rest 取语义最新即可，
	// 版本号本身带预发布标识符，与 latest/next 的版本号同口径 semver 比对。
	const restValues = tags.rest !== null && typeof tags.rest === "object" ? Object.values(tags.rest) : [];
	const officialNewest = newestOf([tags.latest, tags.next].filter((v) => v !== null && typeof v === "string"));
	const previewNewest = managed ? newestOf(restValues.filter((v) => prereleaseKind(v) === "alpha")) : null;
	const preview = managed && previewNewest !== null ? { newest: previewNewest, kind: "alpha" } : null;
	const candidates = managed ? [tags.latest, tags.next] : [tags.latest, tags.next, ...restValues];
	const newest = newestOf(candidates.filter((v) => v !== null && typeof v === "string"));
	if (newest === null) {
		return {
			ok: false,
			error: managed ? "官方 RC 通道暂无可用版本信息" : "未能从 npm 获取有效的版本信息",
			current,
			desktopManaged: managed,
			latest: tags.latest,
			next: tags.next,
			rest: tags.rest,
			preview,
			...github
		};
	}
	const updateAvailable = semver.valid(current) !== null ? semver.lt(current, newest) : true;
	// 当前 Node 是否满足目标版本（仅标注，不改变是否推荐的判断）。
	let newestNodeRange = null;
	try {
		const pack = await fetchPackument(sourceId);
		newestNodeRange = typeof pack.nodeRanges?.[newest] === "string" ? pack.nodeRanges[newest] : null;
	} catch {
		/* registry 不可达时保持未知，不阻断检查结果 */
	}
	const newestNodeCompatible = nodeRuleSatisfied(newestNodeRange);
	// 新版本来源分级：alpha（开发者预览版）/ beta（Beta 测试版）/ rc（预览版）/ stable。
	// 便于 UI 区分「普通 beta 版」与「开发者预览版」，并给出对应的警告提示。
	const newestKind = prereleaseKind(newest);
	// aheadOfNpm：GitHub 最新版本是否「领先」npm 已提供的版本（latest/next 中较新者）。
	// 为真时 UI 显示「npm 未发布 / 未标记」提示与角标；npm 发布并打标签追上后自动消失。
	const gh = github.github !== null
		? {
			...github.github,
			aheadOfNpm:
				github.github.updateAvailable === true &&
				newest !== null && semver.valid(newest) !== null &&
				semver.gt(github.github.newest, newest)
		}
		: null;
	return {
		ok: true,
		current,
		desktopManaged: managed,
		officialOnly: managed,
		latest: tags.latest,
		next: tags.next,
		rest: tags.rest,
		newest,
		newestKind,
		updateAvailable,
		newestNodeRange,
		newestNodeCompatible,
		preview,
		source: newest === tags.latest ? "latest" : newest === tags.next ? "next" : "other",
		github: gh,
		githubError: github.githubError ?? null
	};
}

/** 扫描 dsh 实际依赖树中所有「带 install 相关脚本」的包（判据与 npm 12 的
 *  collectUnreviewedScripts / getInstallScripts 对齐：显式 preinstall / install /
 *  postinstall 任一存在；或 binding.gyp 存在、未以 gypfile:false 退出、且无自定义
 *  install/preinstall —— npm 会为这类包合成 node-gyp rebuild）。返回去重包名数组。
 *
 *  这是白名单「动态学习」的来源：registry 的 packument API 只暴露 dsh 的*直接*
 *  依赖声明（fs-ext / koffi 等是三层深的传递依赖、被 hoist 进 dsh 的 node_modules，
 *  注册表接口够不到），而实际安装树包含一切。每次启动扫一次（读盘几十 ms），
 *  与 .npmrc 现网白名单求差集，为空即零写盘。 */
export function scanDshNativeDeps() {
	const root = resolvePackageRoot("@deepseek-ai/dsh");
	if (root === null) return [];
	const nm = path.join(root, "node_modules");
	const found = [];
	const seen = new Set();
	const walk = (dir) => {
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
			const p = path.join(dir, entry.name);
			const pkgJson = path.join(p, "package.json");
			if (existsSync(pkgJson)) {
				try {
					const pkg = JSON.parse(readFileSync(pkgJson, "utf8"));
					const scripts = pkg.scripts ?? {};
					const hasExplicit =
						typeof scripts.preinstall === "string" ||
						typeof scripts.install === "string" ||
						typeof scripts.postinstall === "string";
					const hasGyp =
						existsSync(path.join(p, "binding.gyp")) &&
						pkg.gypfile !== false &&
						typeof scripts.install !== "string" &&
						typeof scripts.preinstall !== "string";
					if ((hasExplicit || hasGyp) && typeof pkg.name === "string" && !seen.has(pkg.name)) {
						seen.add(pkg.name);
						found.push(pkg.name);
					}
				} catch {
					/* 破损 manifest 跳过 */
				}
				walk(p); // npm 会为版本冲突嵌套安装，递归进子 node_modules
			} else {
				walk(p); // 纯容器目录（如 @scope）继续下钻
			}
		}
	};
	walk(nm);
	return found.sort();
}

/** dsh 历来依赖过的「带 install 脚本」的原生包（name-only 静态兜底表）。
 *
 *  npm ≥ 12 的 allow-scripts 白名单必须在**安装前**就确定，而安装前只有「当前
 *  已装的 dsh 树」可扫（scanDshNativeDeps）。目标版本若新增/换用了原生依赖，静态表
 *  负责兜住已知的那些（fs-ext 是 dsh 0.1.3 才引入的，当前树里可能根本没有）。
 *  仍漏网的场景由 runUpdate 的自愈重试（逃生开关）与 npm 自身打印的
 *  install-scripts 警告文案兜底。
 *  维护口径：只增不删，name-only（不带版本），跨 dsh 版本有效。 */
const DSHA_KNOWN_NATIVE_DEPS = [
	"fs-ext",
	"koffi",
	"node-pty",
	"protobufjs",
	"@google/genai",
	"@deepseek-ai/dsh-subprocess-local"
];

/** 白名单仅接受合法 npm 包名，包含 scoped 形式 `@scope/name`。 */
const NPM_NAME_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** 读取用户 .npmrc（及 npm_config_allow_scripts 环境变量）里已声明的 allow-scripts 包名。
 *  兼容标量 `allow-scripts=a,b` 与数组行 `allow-scripts[]=a` 两种写法（npm 两种都认）。 */
function readNpmrcAllowScripts() {
	const names = [];
	try {
		const rcPath = process.env.NPM_CONFIG_USERCONFIG || process.env.npm_config_userconfig || path.join(os.homedir(), ".npmrc");
		for (const line of readFileSync(rcPath, "utf8").split(/\r?\n/)) {
			const m = /^\s*allow-scripts(?:\s*\[\s*\])?\s*=\s*(.*?)\s*$/.exec(line);
			if (m === null) continue;
			for (const part of m[1].split(",")) {
				const name = part.trim().replace(/^["']|["']$/g, "");
				if (name !== "") names.push(name);
			}
		}
	} catch {
		/* 读不到就不贡献条目 */
	}
	const envRaw = process.env.npm_config_allow_scripts;
	if (typeof envRaw === "string") names.push(...envRaw.split(/[,\s]+/).filter(Boolean));
	return names;
}

/** npm ≥ 12 放行依赖 install 脚本时提交给官方 `allow-scripts` 的包名清单。
 *
 *  三个来源求并集，只保留合法包名：
 *    1) 实际安装树扫描（scanDshNativeDeps，判据与 npm 内部 getInstallScripts 一致）；
 *    2) 历史原生依赖静态表（DSHA_KNOWN_NATIVE_DEPS，兜住目标版本新增的依赖）；
 *    3) 用户 .npmrc 里已有的 allow-scripts 条目——**必须并进来**：npm 的层优先级是
 *       「第一个有配置的层独占」，一旦命令行传了 --allow-scripts，.npmrc 那一层就
 *       整个被忽略，不并入就会把用户此前批准过的条目丢掉。
 *  排序去重保证命令行稳定可复现（同样的输入永远产出同样的参数字符串）。 */
export function allowScriptsNames() {
	const names = new Set();
	for (const name of [...scanDshNativeDeps(), ...DSHA_KNOWN_NATIVE_DEPS, ...readNpmrcAllowScripts()]) {
		if (typeof name === "string" && NPM_NAME_RE.test(name)) names.add(name);
	}
	return [...names].sort();
}

/** npm ≥ 12 的安装参数：把白名单以官方 `--allow-scripts=<逗号名单>` 形式传入。
 *  名单为空（树不可达且静态表为空）时返回空数组，由 npm 的拦截警告 + runUpdate
 *  的自愈重试接管。npm < 12 不需要该参数（那时依赖脚本默认就跑）。 */
export function allowScriptsArgsFor(version) {
	const supported = version !== null && typeof version === "object"
		? npmSupportsAllowScripts(version)
		: Number.isInteger(version) && version >= 12;
	if (!supported) return [];
	const names = allowScriptsNames();
	return names.length > 0 ? [`--allow-scripts=${names.join(",")}`] : [];
}

/** npm 是否仍支持 `--dangerously-allow-all-scripts`（一次性放行全部依赖脚本的逃生开关）。
 *
 *  为什么必须探测而不能直接用：npm 已宣布移除该开关，而**传入未知 CLI 旗标会让 npm
 *  直接以 EUNKNOWNCONFIG 硬失败**（不是「警告后忽略」）——照旧无条件传，npm 13 上
 *  「一键更新」会整体失败。探测用 `npm config get <key>`：开关被移除后输出 `undefined`。
 *  结果进程内缓存一次。 */
let dangerousAllScriptsSupported;
export function supportsDangerousAllScripts(command, shell, argsPrefix = []) {
	if (dangerousAllScriptsSupported !== undefined) return dangerousAllScriptsSupported;
	let supported = false;
	try {
		const r = spawnSync(command, [...argsPrefix, "config", "get", "dangerously-allow-all-scripts"], {
			encoding: "utf8",
			timeout: 15000,
			shell,
			windowsHide: true
		});
		const out = String(r.stdout ?? "").trim().toLowerCase();
		supported = r.status === 0 && out !== "" && out !== "undefined" && out !== "null";
	} catch {
		supported = false;
	}
	dangerousAllScriptsSupported = supported;
	return supported;
}

/** dsh 依赖树中的原生模块（npm ≥ 12 默认拦截依赖的 install 脚本，被拦会缺编译
 *  产物导致更新后 dsh 崩溃）。把包名以 name-only 形式维护进用户 ~/.npmrc 的
 *  allow-scripts 白名单，作为「用户手动 npm install -g 升级 dsh」场景的兜底层：
 *   - npm 的 allow-scripts 支持 name-only（不带版本），跨 dsh 版本有效，不存在
 *     版本 pin 失配问题（approve-scripts 交互默认 pin 版本是另一回事）；
 *   - 包名取自 allowScriptsNames()（实际依赖树扫描 scanDshNativeDeps ∪ 历史原生
 *     依赖静态表 ∪ 用户 .npmrc 已有条目），dsh 未来新增任何原生依赖都会自动纳入，
 *     无需随插件发版追更；树不可达时静态表仍能兜住已知项，并集为空才不写
 *     （无害降级——那种场景下插件本身也无法更新 dsh）；
 *   - 实测 .npmrc 中 `allow-scripts=a,b` 标量与 `allow-scripts[]=x` 数组行会
 *     累积合并，故本函数只「追加」缺失的数组行，绝不改动用户已有配置行
 *     （registry 凭据、其它工具的白名单都原样保留）；
 *   - 幂等：先读现网包名并集，差集为空就不写；写前做当日一次性备份；
 *   - 插件「一键更新」本身已带官方 `--allow-scripts=<同一份名单>`（白名单漏项时
 *     还有一次性放行全部脚本的自愈重试兜底），本函数只是「用户手动升级」场景的
 *     补充层，任何失败都静默、不打扰用户。
 * npm < 12 无 allow-scripts 概念：实测写入后 npm 会报
 * `Unknown user config "allow-scripts". This will stop working in the next major version`，
 * 并非「被忽略、无害」，故现在只在 npm 主版本 ≥ 12 时才维护（见函数内守卫）。
 * 另提供 DSH_ABOUT_NPMRC=off 完全禁用写入。 */
const DSHA_ALLOW_MARK = "# dsh-about: npm>=12 allow-scripts for @deepseek-ai/dsh native deps (auto)";
/** 把 dsh 原生依赖的 name-only allow-scripts 白名单追加进用户 .npmrc（幂等）。 */
export function ensureNpmrcAllowlist(options = {}) {
	try {
		// 只在确认 npm 支持 allow-scripts 时才维护白名单：
		//  - npm 12 引入该机制，npm 11.19 起也回移到 11.x（实测 11.19.1 会打印
		//    install-scripts 拦截警告）；更早版本写进去换来的只是
		//    `Unknown user config "allow-scripts"` 警告 + 对用户全局配置的无谓改动；
		//  - 版本探测失败按旧版处理（宁可不写，也不动用户的配置文件）。
		// 逃生开关：DSH_ABOUT_NPMRC=off 可完全禁用本插件对 ~/.npmrc 的任何写入。
		if (String(process.env.DSH_ABOUT_NPMRC ?? "").toLowerCase() === "off") return;
		const { command, shell, argsPrefix } = options.npm || resolveNpmBin();
		const version = npmVersionTuple(command, shell, argsPrefix);
		if (!npmSupportsAllowScripts(version)) return;
		// 包名动态取自实际依赖树扫描；为空（树不可达）则无事可做
		const targets = options.targets || allowScriptsNames();
		if (targets.length === 0) return;
		const rcPath = options.rcPath || process.env.NPM_CONFIG_USERCONFIG || process.env.npm_config_userconfig || path.join(os.homedir(), ".npmrc");
		let raw = null;
		try {
			raw = readFileSync(rcPath, "utf8");
		} catch {
			/* 文件不存在 → 视为空，可创建 */
		}
		// 收集已覆盖的包名（标量逗号串与 [] 数组行都认）
		const known = new Set();
		const lines = raw === null ? [] : raw.split(/\r?\n/);
		for (const line of lines) {
			const m = /^\s*allow-scripts(?:\s*\[\s*\])?\s*=\s*(.*?)\s*$/.exec(line);
			if (m === null) continue;
			for (const part of m[1].split(",")) {
				const name = part.trim();
				if (name !== "") known.add(name);
			}
		}
		const missing = targets.filter((name) => !known.has(name));
		if (missing.length === 0) return;
		// 当日一次性备份（改用户配置文件前留后路；已有备份或文件原本不存在则跳过）
		const backupPath = `${rcPath}.dsh-about.bak-${todayStr()}`;
		if (raw !== null) secureBackup(backupPath, raw);
		// 只追加：注释块（首次）+ 每缺一包的 allow-scripts[] 行
		const alreadyMarked = raw !== null && raw.includes(DSHA_ALLOW_MARK);
		const head = raw === null || raw === "" ? "" : raw.endsWith("\n") ? "" : "\n";
		const sep = raw === null || raw === "" ? "" : "\n";
		const block =
			`${head}${sep}${alreadyMarked ? "" : DSHA_ALLOW_MARK + "\n"}` +
			missing.map((name) => `allow-scripts[]=${name}`).join("\n") +
			"\n";
		writeSecretFile(rcPath, raw === null ? block : raw + block);
	} catch {
		/* 白名单只是手动升级场景的优化层：任何失败都静默 */
	}
}

function resolveNpmBin() { return resolveNpmCommand(); }

/** 读取 npm 完整版本号（major/minor/patch）；失败返回 null（按旧版 npm 处理）。 */
export function npmVersionTuple(command, shell, argsPrefix = []) {
	try {
		const r = spawnSync(command, [...argsPrefix, "--version"], { encoding: "utf8", timeout: 15000, shell, windowsHide: true });
		if (r.status !== 0) return null;
		const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(r.stdout ?? "").trim());
		return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null;
	} catch {
		return null;
	}
}

/** npm 是否支持官方 allow-scripts 放行机制：npm 12+，或回移该能力的 npm 11.19+。 */
export function npmSupportsAllowScripts(version) {
	if (version === null || typeof version !== "object") return false;
	const { major, minor } = version;
	if (!Number.isInteger(major) || !Number.isInteger(minor)) return false;
	return major > 11 || (major === 11 && minor >= 19);
}

/** 读取 npm 大版本号；失败返回 null（按旧版 npm 处理，不加放行参数）。 */
export function npmMajorVersion(command, shell, argsPrefix = []) {
	const version = npmVersionTuple(command, shell, argsPrefix);
	return version === null ? null : version.major;
}

/** 定位 @deepseek-ai/dsh 的可执行入口：包根目录 + bin 字段（兼容 string / map 声明）。 */
export function dshCliEntry() {
	const root = resolvePackageRoot("@deepseek-ai/dsh");
	return root ? cliEntry(root) : null;
}

const UPDATE_DIRECTORY = path.join(dshHomeDir(), "dsh-about");

/** 客户端为一次更新生成的 opaque attempt id；只接受安全字符与有限长度。 */
function validAttempt(value) {
	return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : null;
}

/** 把官方 `pluginManager.listBundles()` 的兼容性错误转换成「关于」页的提示形状。
 *  官方插件管理器在 `error.code === "incompatible-version"` 时给出
 *  `error.incompatible`（含 name / version / runtimeVersion / requirements），
 *  与官方插件栏显示的是同一份判定结果。 */
const MANIFEST_COMPATIBILITY_ERROR = /^(?:Plugin manifest\b|Invalid dsh runtime version\b)/;

export function compatibilityWarningsFromBundles(bundles, profileName = null) {
	const warnings = [];
	if (!Array.isArray(bundles)) return warnings;
	for (const bundle of bundles) {
		if (bundle === null || typeof bundle !== "object") continue;
		// 已安装或已启用的 bundle 都与当前运行相关；catalog 里未安装也未启用的
		// 推荐项不提示。
		const active = bundle.installed === true || bundle.enabled === true
			|| (bundle.installed === undefined && bundle.availability !== "missing");
		if (!active) continue;
		const error = bundle.error;
		if (!error) continue;
		// 官方 `evaluatePluginCompatibility` 对畸形清单（engines.dsh 非字符串、
		// peer 声明非法等）会抛错，listBundles 把它包成 operation-error。若不透出，
		// 主路径会静默漏报，且与 app-boot 兜底/更新预检口径不一致。
		if (error.code === "operation-error"
			&& typeof error.diagnostic === "string"
			&& MANIFEST_COMPATIBILITY_ERROR.test(error.diagnostic)) {
			const diagnostic = error.diagnostic;
			warnings.push({
				profile: profileName,
				plugin: typeof bundle.name === "string" && bundle.name !== "" ? bundle.name : "unknown",
				version: typeof bundle.version === "string" && bundle.version !== "" ? bundle.version : null,
				mismatches: [`manifest: ${diagnostic}`]
			});
			continue;
		}
		if (error.code !== "incompatible-version") continue;
		const issues = Array.isArray(error.incompatible) ? error.incompatible : [];
		if (issues.length === 0) {
			warnings.push({
				profile: profileName,
				plugin: typeof bundle.name === "string" && bundle.name !== "" ? bundle.name : "unknown",
				version: typeof bundle.version === "string" && bundle.version !== "" ? bundle.version : null,
				mismatches: ["incompatible with the running DSH version"]
			});
			continue;
		}
		for (const issue of issues) {
			if (issue === null || typeof issue !== "object") continue;
			const requirements = issue.requirements !== null && typeof issue.requirements === "object" && !Array.isArray(issue.requirements)
				? issue.requirements
				: {};
			const runtimeVersion = typeof issue.runtimeVersion === "string" && issue.runtimeVersion !== "" ? issue.runtimeVersion : "?";
			const mismatches = Object.entries(requirements).map(([name, range]) => `${name}: needs ${range}, has ${runtimeVersion}`);
			warnings.push({
				profile: profileName,
				plugin: typeof issue.name === "string" && issue.name !== "" ? issue.name
					: (typeof bundle.name === "string" && bundle.name !== "" ? bundle.name : "unknown"),
				version: typeof issue.version === "string" && issue.version !== "" ? issue.version
					: (typeof bundle.version === "string" && bundle.version !== "" ? bundle.version : null),
				mismatches: mismatches.length > 0 ? mismatches : ["incompatible with the running DSH version"]
			});
		}
	}
	return warnings;
}

/** 读取当前已安装插件的兼容性提示：首选官方 pluginManager 服务（与官方插件栏
 *  同源），服务不可用时改用官方 app-boot 判定函数，最后才退回本地实现。 */
export async function pluginPeerWarnings(ctx, profileInfo = currentProfileInfo()) {
	let manager = null;
	try { manager = ctx?.get?.("pluginManager") ?? null; } catch {}
	if (manager && typeof manager.listBundles === "function") {
		try {
			// 与官方插件栏一样读取完整清单：判定使用官方当前 profile，不依赖
			// 我们自己解析的 profile 清单，避免两边口径再次分叉。
			const bundles = await manager.listBundles();
			if (Array.isArray(bundles)) return compatibilityWarningsFromBundles(bundles, profileInfo?.name ?? null);
		} catch { /* 服务不可用/读取失败时继续回退官方判定函数 */ }
	}
	const anchor = typeof profileInfo?.installAnchor === "string" && profileInfo.installAnchor !== ""
		? profileInfo.installAnchor
		: null;
	const hostRoot = anchor !== null && path.basename(anchor) === "package.json"
		? path.dirname(anchor)
		: resolvePackageRoot("@deepseek-ai/dsh");
	const runtimeVersion = typeof profileInfo?.runtimeVersion === "string" && semver.valid(profileInfo.runtimeVersion) !== null
		? profileInfo.runtimeVersion
		: (hostRoot ? versionFromDir(hostRoot, "unknown") : "unknown");
	return pluginCompatibilityWarningsFor(dshHomeDir(), hostRoot, {
		runtimeVersion,
		profileDir: profileInfo?.dir ?? null
	});
}
export async function verifyDshInstall(target, installOut, context) {
	return verifyInstall(context || resolveInstallContext(resolvePackageRoot("@deepseek-ai/dsh")), target, installOut);
}

/**
 * Windows 上「就地更新正在运行的自己」有一道 Linux 没有的墙：dsh 运行期已经把
 * fs-ext / koffi / node-pty 等原生模块的 .node 文件映射为进程映像，而 Windows
 * 不允许覆盖、删除或重命名正在被映射的映像文件（Linux 允许），npm / pnpm 于是
 * 抛 EBUSY / EPERM / 「资源忙」。用户看到的往往只是一句原始报错，不知道该退出
 * dsh 再更新，于是卡在「更新到一半失败」。这里识别占用类错误并追加可执行的
 * 脱困指引；非 Windows 平台原样返回（POSIX 没有这个限制）。
 */
// 占用错误判据（EPERM 必须与 unlink/rename/copyfile/.node 同现才算证据）与
// dsh 本体更新的诊断共用 update-diagnostics.mjs 的 BUSY_FILE_RE。
function withBusyFileHint(out, manualCommand) {
	if (process.platform !== "win32") return out;
	if (typeof out !== "string" || !BUSY_FILE_RE.test(out)) return out;
	return `${out}\n【Windows 提示】dsh 正在运行时，原生模块文件（*.node）正被进程占用，Windows 不允许覆盖它们，更新因此可能失败。请先关闭 dsh，再在命令行执行：\n    ${manualCommand}\n或在「插件市场」里先停用本插件再更新。`;
}

/** Submit a complete transaction to a staged, independent worker. */
export async function runUpdate(target, restart = null, registry = null, nodeRange = null, profileDir = null, attempt = null) {
	await ensureLocalRegistryHostReady();
	const context = resolveInstallContext(resolvePackageRoot("@deepseek-ai/dsh"));
	const activeProfile = currentProfileInfo();
	return startUpdateJob({
		directory: UPDATE_DIRECTORY, backupDir: path.join(UPDATE_DIRECTORY, "backups"),
		context, target, registry: registry || activeRegistryHost(), allowScriptNames: allowScriptsNames(), restart,
		preflight: true, nodeRange, dshHome: dshHomeDir(),
		profileDir: typeof profileDir === "string" && profileDir !== "" ? profileDir : activeProfile?.dir ?? null,
		attempt: typeof attempt === "string" && attempt !== "" ? attempt : null
	});
}

function spawnOnce(command, argv, onSpawn, timeoutMs = 300000, extraEnv = null) {
	return runCommand(command, argv, {
		timeoutMs,
		onSpawn,
		...(extraEnv === null ? {} : { env: { ...process.env, ...extraEnv } })
	});
}

/**
 * 更新本插件自身到 target：
 *  - 用 `dsh plugin add`（与插件市场同一条命令）而不是直接改 node_modules——
 *    它自带依赖清单维护、pnpm 兼容处理与核验，版本号显式指定还能绕开 pnpm 的
 *    「新版本 24 小时发布年龄」门禁（否则会静默回退旧版）。
 *  - 本地 link:/file: 安装（开发态）拒绝执行：那会把用户的开发目录覆盖成 npm 包。
 *  - 装完以「磁盘上的版本号」为准做校验（不比 pnpm 退出码，防假成功）。
 * 返回 { ok, code, timedOut, out, installedVersion, restarting, error }。
 */
/** 官方桌面端 carrier 自带的 pnpm 运行时。普通 CLI 对 desktop profile 有硬保护
 *  （`profile "desktop" is managed exclusively by the Electron application`），
 *  但 carrier 通过 runCli({ manageDesktopProfile:true, packageManager }) 被授权管理；
 *  这里用同一入口执行一次等价 `dsh plugin add`，避免桌面端自更新必然失败。 */
async function spawnDesktopPluginUpdate(entry, profile, spec, onSpawn, packageManager, registry) {
	const directory = fs.mkdtempSync(path.join(UPDATE_DIRECTORY, "plugin-update-"));
	const script = path.join(directory, "plugin-update.mjs");
	try {
		fs.writeFileSync(script, [
			`import { runCli } from ${JSON.stringify(pathToFileURL(entry).href)};`,
			`const packageManager = JSON.parse(process.env.DSH_ABOUT_PACKAGE_MANAGER_CONFIG || "null");`,
			`process.argv = [process.execPath, ${JSON.stringify(entry)}, "plugin", "--profile", ${JSON.stringify(profile)}, "add", ${JSON.stringify(spec)}];`,
			`await runCli({ manageDesktopProfile: true, packageManager: packageManager ?? undefined });`,
			""
		].join("\n"), { mode: 0o600 });
		const env = {
			DSH_ABOUT_PACKAGE_MANAGER_CONFIG: JSON.stringify(packageManager),
			npm_config_registry: registry,
			NPM_CONFIG_REGISTRY: registry
		};
		if (typeof process.versions.electron === "string") env.ELECTRON_RUN_AS_NODE = "1";
		return await spawnOnce(process.execPath, [script], onSpawn, 300000, env);
	} finally {
		try { fs.rmSync(directory, { recursive: true, force: true }); } catch {}
	}
}

async function runPluginUpdate(target, port, onSpawn, onPrepare, { autoRestart = true, desktop = null, listenInfo = null, registry = null } = {}) {
	await ensureLocalRegistryHostReady();
	const registryHost = registry || activeRegistryHost();
	const manifest = pluginSelfManifest();
	const install = detectPluginInstall();
	if (install === null) {
		return { ok: false, out: "", error: `无法定位安装本插件的 profile，请手动执行：dsh plugin add ${manifest.name}@${target}` };
	}
	if (install.local) {
		return {
			ok: false,
			localInstall: true,
			out: "",
			error: `本插件以本地源码方式安装（${install.spec}），自更新会把开发目录替换成 npm 包，故不执行。要跟踪 npm 版本请先改为 npm 安装：dsh plugin --profile ${install.profile} add ${manifest.name}@${target}`
		};
	}
	const entry = dshCliEntry();
	if (entry === null) {
		return { ok: false, out: "", error: `无法定位 dsh CLI 入口，请手动执行：dsh plugin --profile ${install.profile} add ${manifest.name}@${target}` };
	}
	// Persist the exact profile before starting a process that can outlive us.
	onPrepare({ profile: install.profile, key: install.key, name: manifest.name });
	// Electron-as-Node 宿主里 process.execPath 是 GUI 可执行文件，显式带上
	// ELECTRON_RUN_AS_NODE 才能让 `dsh plugin` 以 CLI 方式运行（正常继承也成立，
	// 这里只是把它钉死，避免宿主环境变化时静默变成「再开一个桌面窗口」）。
	const electronEnv = typeof process.versions.electron === "string" ? { ELECTRON_RUN_AS_NODE: "1" } : null;
	const spec = `${manifest.name}@${target}`;
	const registryEnv = { npm_config_registry: registryHost, NPM_CONFIG_REGISTRY: registryHost };
	const result = desktop?.managed === true && desktop.packageManager != null
		? await spawnDesktopPluginUpdate(entry, install.profile, spec, onSpawn, desktop.packageManager, registryHost)
		: await spawnOnce(process.execPath, [entry, "plugin", "--profile", install.profile, "add", spec], onSpawn, 300000, { ...(electronEnv ?? {}), ...registryEnv });
	const manualCommand = `dsh plugin --profile ${install.profile} add ${manifest.name}@${target}`;
	const installedDir = path.join(dshHomeDir(), "profiles", install.profile, "node_modules", install.key);
	const installedVersion = versionFromDir(installedDir, null);
	if (!result.ok) {
		const desktopGuard = desktop?.managed === true && /managed exclusively by the Electron application/i.test(result.out || "");
		return {
			ok: false,
			timedOut: result.timedOut,
			stopped: result.stopped,
			needsRecovery: result.stopped === false,
			code: result.code,
			// 与 runUpdate 同一约定：超时被杀的半截输出不追加占用提示
			out: result.timedOut ? result.out : withBusyFileHint(result.out, manualCommand),
			installedVersion,
			error: desktopGuard
				? "官方桌面端不允许通过普通 dsh CLI 修改 desktop profile；请在桌面应用内重试，或退出桌面应用后手动更新插件"
				: result.out.length > 0 ? undefined : "更新命令失败"
		};
	}
	if (installedVersion !== target) {
		return {
			ok: false,
			code: result.code,
			out: withBusyFileHint(result.out, manualCommand),
			installedVersion,
			error: `命令执行完毕但磁盘上仍是 ${installedVersion ?? "未知版本"}（pnpm 可能因新版本发布未满 24 小时回退到旧版，稍后重试或显式指定版本重装）`
		};
	}
	const restarting = autoRestart === true ? await scheduleAutoRestart(2500, port, listenInfo) : false;
	return {
		ok: true,
		code: result.code,
		out: result.out,
		installedVersion,
		restartRequired: autoRestart !== true,
		restarting,
		// 看护布防失败时把原因带回给本轮请求，供手动重启提示与账本使用。
		...(autoRestart === true && !restarting ? { lastRestartError: lastRestartError ?? null } : {})
	};
}

/* ───────────── 自动重启 ───────────── */
// 使用跨平台 Node 看护；Linux systemd 下必须独立 cgroup。
// 启动器成功且看护确认初始化后才允许退出宿主。Bash 版供手动常驻使用。
let restartArmed = false;
/** 最近一次自动重启布防失败的原因（看护脚本缺失 / restarter 派生 error）。
 *  经 /describe 与 /plugin 下发给客户端：让面板**立刻**提示手动重启，
 *  而不是让用户对着「正在自动重启…」空等 60 次轮询（约 2 分钟）——
 *  这是 A1 修复后仍然存在的那条「等不到 nonce 变化」的路径（交接文档 §4-L6）。 */
let lastRestartError = null;
/** /update 互斥：同一时刻只允许一个 npm 安装任务（多标签页防护）。 */
let updateInFlight = false;
/** /plugin-update 互斥：插件自更新与 dsh 本体更新互斥（都要动 profile/全局包树）。 */
let pluginUpdateInFlight = false;

const BUNDLED_WATCHDOG_NODE = fileURLToPath(new URL("../bin/dsh-watchdog.mjs", import.meta.url));

/** The actual bound listener, not where the browser happens to be connected
 * (reverse proxies, tunnels and `--port 0` all make window.location.port wrong). */
function serverListenInfo(webServer) {
	try {
		const port = Number(webServer?.port);
		if (Number.isInteger(port) && port > 0 && port <= 65535) {
			const host = typeof webServer?.host === "string" ? webServer.host.replace(/^\[|\]$/g, "") : null;
			return { port, host };
		}
		const origin = typeof webServer?.getOrigin === "function" ? webServer.getOrigin() : null;
		if (typeof origin === "string") {
			const url = new URL(origin);
			const parsedPort = Number(url.port);
			if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
				return { port: parsedPort, host: url.hostname.replace(/^\[|\]$/g, "") };
			}
		}
	} catch { /* Older webServer implementations may not expose listen state. */ }
	return null;
}

function restartSpec(portOverride, listenInfo = null) {
	const rawArgs = process.argv.slice(2);
	const option = (name) => {
		const index = rawArgs.indexOf(name);
		if (index >= 0) return rawArgs[index + 1];
		const inline = rawArgs.find((arg) => arg.startsWith(name + "="));
		return inline === undefined ? undefined : inline.slice(name.length + 1);
	};
	const originalPort = Number(option("--port"));
	const args = [];
	let hadPort = false;
	for (let index = 0; index < rawArgs.length; index++) {
		const arg = rawArgs[index];
		if (arg === "--open" || arg === "--no-open") continue;
		if (arg === "--port") { hadPort = true; index++; continue; }
		if (arg.startsWith("--port=")) { hadPort = true; continue; }
		args.push(arg);
	}
	const listenerPort = Number.isInteger(listenInfo?.port) && listenInfo.port > 0 && listenInfo.port <= 65535 ? listenInfo.port : null;
	const fallbackPort = Number.isInteger(originalPort) && originalPort > 0 && originalPort <= 65535 ? originalPort : null;
	const port = listenerPort ?? (Number.isInteger(portOverride) && portOverride > 0 && portOverride <= 65535 ? portOverride : fallbackPort ?? 3080);
	const host = listenInfo?.host || option("--host") || "127.0.0.1";
	if (hadPort || port !== 3080) args.push("--port", String(port));
	args.push("--no-open");
	const unit = process.env.DSH_ABOUT_WATCH_UNIT || process.env.DSH_WATCH_UNIT || undefined;
	return {
		pid: process.pid, port, host, cwd: process.cwd(),
		argv: [process.execPath, dshCliEntry() || process.argv[1], ...args], hostNonce: PROCESS_NONCE, relaunchDsh: true,
		...(unit ? { unit } : {})
	};
}

function exitAfterRestartReady(delayMs) {
	restartArmed = true;
	setTimeout(() => process.exit(0), delayMs);
}

function restartPending() {
	const state = readUpdateStatus(UPDATE_DIRECTORY);
	return restartArmed || state.result?.restarting && state.result.hostNonce === PROCESS_NONCE;
}

async function scheduleAutoRestart(delayMs = 2500, portOverride, listenInfo = null) {
	if (restartArmed) return false;
	restartArmed = true;
	lastRestartError = null;
	try {
		const directory = path.join(UPDATE_DIRECTORY, "jobs", `restart-${randomBytes(8).toString("hex")}`);
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		const watchdog = path.join(directory, "watchdog.mjs");
		fs.copyFileSync(BUNDLED_WATCHDOG_NODE, watchdog);
		await armWatchdog(restartSpec(portOverride, listenInfo), directory, watchdog, systemdRunForHost());
		exitAfterRestartReady(delayMs);
		return true;
	} catch (error) {
		restartArmed = false;
		lastRestartError = error.message;
		return false;
	}
}

function cleanupOverview(settings = readCleanUpSettings(UPDATE_DIRECTORY)) {
	const installed = { dsh: currentVersion(), plugin: pluginSelfManifest().version };
	return {
		ok: true,
		settings,
		backups: listBackupSnapshots(UPDATE_DIRECTORY, settings),
		failures: updateFailureHistory(UPDATE_DIRECTORY, { installed, limit: Infinity, summaryOnly: true, settings }),
		now: Date.now()
	};
}

export function apply(ctx) {
	// 重启账本结账：本进程若是「被看护拉起的新版本」，启动第一件事就是把上一次重启
	// 标记为完成。必须早于路由注册——否则新页面首次请求会先读到“正在重启”，
	// 于是又把「等重启 → 再刷新」replay 一遍（这正是用户反馈的“重复”）。
	try {
		const pendingLedger = readRestartLedger(UPDATE_DIRECTORY);
		// 插件自更新的账本 version 应记录启动后的**插件**版本；DSH 本体才是 dsh 版本。
		const bootedVersion = pendingLedger?.kind === "plugin" ? pluginSelfManifest().version : cachedCurrentVersion();
		finalizeRestartLedger(UPDATE_DIRECTORY, { nonce: PROCESS_NONCE, version: bootedVersion });
	} catch {
		/* 结账失败不影响启动：/ready 里还有一次懒结账兜底，且客户端不会误刷 */
	}
	// 维护 npmrc 白名单（幂等：差集为空不写盘；任何失败静默），保证
	// 「用户手动 npm install -g 升级 dsh」在 npm ≥ 12 下也安全。
	// 延后到启动路径之后执行：内部用 spawnSync 探测 npm 主版本，放在这里会拖慢 profile 引导；
	// 它只是「手动升级场景的兜底层」，晚几秒补齐没有任何影响。
	setTimeout(() => {
		try {
			ensureNpmrcAllowlist();
		} catch {
			/* 静默：白名单失败不影响插件功能 */
		}
		// 旧版本曾为每次成功更新保留完整快照（单份 1.2–1.4G）。启动时在
		// 没有进行中/待恢复任务的前提下按自动清理设置裁剪快照与诊断历史。
		try {
			applyCleanUpPolicies(UPDATE_DIRECTORY, { pruneJobs: true });
		} catch {
			/* 清理是优化，失败不影响插件 */
		}
	}, 3000).unref?.();
	// 周期自动清理：用户选择「当天 / 7 天 / 一个月」后，即使不重启也会按设置清理过期诊断历史。
	ctx.effect(() => {
		const timer = setInterval(() => {
			try { applyCleanUpPolicies(UPDATE_DIRECTORY); } catch { /* 清理失败不影响运行 */ }
		}, 6 * 60 * 60 * 1000);
		timer.unref?.();
		return () => clearInterval(timer);
	}, "dsh-about: automatic cleanup");
	// O3：启动即异步预热「本地配置」源的 registry host，让之后的首个请求直接命中
	// 缓存，不撞上 spawnSync 最长 10s 的主线程阻塞。不 await（不拖慢插件加载），
	// 失败/超时均回退官方源；同步版 resolveLocalRegistryHost() 仍是兵底。
	void prewarmLocalRegistryHost();
	const webServer = ctx.webServer;
	// 桌面端形态在插件加载时确定一次：决定 /update 硬拦截、检查结果口径与
	// 插件自更新是否自动重启。普通 npm/Node 宿主这里恒为 managed:false。
	const desktop = desktopRuntimeInfo(ctx);
	// 兼容性提示只针对当前活动 profile；在插件加载时固定，后续请求复用。
	const profileInfo = currentProfileInfo(ctx);
	ctx.effect(
		() =>
			webServer.register({
				kind: "prefix",
				path: "/dsh-about",
				handler: async (req, res) => {
					if (!isLoopbackRequest(req)) {
						res.writeHead(403);
						res.end("forbidden");
						return;
					}
					if (req.method === "GET" && isCrossSiteRequest(req)) {
						// GET 端点可被 <img>/<script> 等跨站标签触发（无预检），
						// 用 Sec-Fetch-Site 拦下跨站页面请求，避免被当作出站请求放大器
						res.writeHead(403);
						res.end("forbidden");
						return;
					}
					let url;
					try {
						url = new URL(req.url ?? "/", "http://dsh.internal");
					} catch {
						res.writeHead(400);
						res.end("bad request");
						return;
					}
					try {
						// 自动清理设置：GET 读设置+快照+诊断历史；POST 保存并立即应用清理
						if (url.pathname === "/dsh-about/cleanup") {
							if (req.method === "GET") {
								sendJson(res, 200, cleanupOverview(), { "cache-control": "no-store" });
								return;
							}
							if (req.method === "POST") {
								if (!isSafeOrigin(req)) {
									sendJson(res, 403, { ok: false, error: "跨站请求被拒绝" });
									return;
								}
								const contentType = String(req.headers["content-type"] ?? "");
								if (!contentType.toLowerCase().startsWith("application/json")) {
									sendJson(res, 415, { ok: false, error: "仅接受 application/json 请求" });
									return;
								}
								let body;
								try {
									body = await readBody(req);
								} catch (error) {
									sendJson(res, 400, { ok: false, error: error.message });
									return;
								}
								if (body === null || typeof body !== "object") {
									sendJson(res, 400, { ok: false, error: "请求内容不合法" });
									return;
								}
								let touched = false;
								if (body.diagnosticRetention !== undefined) {
									if (!CLEANUP_RETENTIONS.includes(body.diagnosticRetention)) {
										sendJson(res, 400, { ok: false, error: "未知的诊断保留时长" });
										return;
									}
									touched = true;
								}
								if (body.backupKeep !== undefined) {
									if (!CLEANUP_BACKUP_KEEP_OPTIONS.includes(body.backupKeep)) {
										sendJson(res, 400, { ok: false, error: "旧版快照保留份数只支持 1 或 2" });
										return;
									}
									touched = true;
								}
								if (!touched) {
									sendJson(res, 400, { ok: false, error: "没有可保存的清理设置" });
									return;
								}
								const settings = writeCleanUpSettings(UPDATE_DIRECTORY, body);
								let cleanup;
								try {
									const { skipped, failed } = applyCleanUpPolicies(UPDATE_DIRECTORY);
									cleanup = { skipped, failed };
								} catch {
									cleanup = { skipped: false, failed: true };
								}
								let overview;
								try { overview = cleanupOverview(settings); }
								catch { overview = { ok: true, settings, overviewFailed: true }; }
								sendJson(res, 200, { ...overview, cleanup }, { "cache-control": "no-store" });
								return;
							}
						}
						// 更新源：列出三源与当前选中（GET）；切换选中源并落盘（POST）
						if (url.pathname === "/dsh-about/source") {
							if (req.method === "GET") {
								await prewarmLocalRegistryHost(); // 返回全部源地址，始终需要本地配置
								sendJson(res, 200, {
									ok: true,
									current: activeSourceId,
									resolvedHost: activeRegistryHost(),
									sources: Object.values(REGISTRY_SOURCES).map((s) => ({
										id: s.id,
										label: s.label,
										host: s.host !== null ? s.host : resolveLocalRegistryHost()
									}))
								}, { "cache-control": "no-store" });
								return;
							}
							if (req.method === "POST") {
								if (!isSafeOrigin(req)) {
									sendJson(res, 403, { ok: false, error: "跨站请求被拒绝" });
									return;
								}
								const contentType = String(req.headers["content-type"] ?? "");
								if (!contentType.toLowerCase().startsWith("application/json")) {
									sendJson(res, 415, { ok: false, error: "仅接受 application/json 请求" });
									return;
								}
								let body;
								try {
									body = await readBody(req);
								} catch (error) {
									sendJson(res, 400, { ok: false, error: error.message });
									return;
								}
								const next = typeof body?.source === "string" ? body.source : null;
								if (!isRegistrySourceId(next)) {
									sendJson(res, 400, { ok: false, error: "未知的更新源" });
									return;
								}
								await ensureLocalRegistryHostReady(next);
								writeSourceState(next);
								activeSourceId = next;
								invalidateRegistryCaches();
								invalidatePluginTagsCache();
								sendJson(res, 200, {
									ok: true,
									current: activeSourceId,
									resolvedHost: activeRegistryHost()
								}, { "cache-control": "no-store" });
								return;
							}
						}
						// GitHub 认证：GET 读状态（只回掩码）；POST 保存或清除 token（空串 = 清除）
						if (url.pathname === "/dsh-about/auth") {
							if (req.method === "GET") {
								sendJson(res, 200, { ok: true, ...authStatus() }, { "cache-control": "no-store" });
								return;
							}
							if (req.method === "POST") {
								if (!isSafeOrigin(req)) {
									sendJson(res, 403, { ok: false, error: "跨站请求被拒绝" });
									return;
								}
								const contentType = String(req.headers["content-type"] ?? "");
								if (!contentType.toLowerCase().startsWith("application/json")) {
									sendJson(res, 415, { ok: false, error: "仅接受 application/json 请求" });
									return;
								}
								let body;
								try {
									body = await readBody(req);
								} catch (error) {
									sendJson(res, 400, { ok: false, error: error.message });
									return;
								}
								if (body === null || typeof body !== "object" || typeof body.token !== "string") {
									sendJson(res, 400, { ok: false, error: "缺少 token 字段" });
									return;
								}
								const token = body.token.trim();
								// 超过 255 字符或含换行的值一律拒绝（token 本身不会含换行，多为误粘贴整段文本）
								if (token.length > 255 || /[\r\n]/.test(token)) {
									sendJson(res, 400, { ok: false, error: "token 格式不合法" });
									return;
								}
								// 先更新内存再落盘：本次响应之后立刻生效，不必重启 dsh
								githubToken = token;
								writeGithubToken(token);
								sendJson(res, 200, { ok: true, ...authStatus() }, { "cache-control": "no-store" });
								return;
							}
						}
						// 认证自检：用本次传入的草稿（未保存也能先验）或已生效的凭据试打一次 GitHub
						if (req.method === "POST" && url.pathname === "/dsh-about/auth-test") {
							if (!isSafeOrigin(req)) {
								sendJson(res, 403, { ok: false, error: "跨站请求被拒绝" });
								return;
							}
							const contentType = String(req.headers["content-type"] ?? "");
							if (!contentType.toLowerCase().startsWith("application/json")) {
								sendJson(res, 415, { ok: false, error: "仅接受 application/json 请求" });
								return;
							}
							let body = {};
							try {
								body = await readBody(req);
							} catch (error) {
								sendJson(res, 400, { ok: false, error: error.message });
								return;
							}
							const draft = typeof body?.token === "string" ? body.token.trim() : "";
							if (draft.length > 255 || /[\r\n]/.test(draft)) {
								sendJson(res, 400, { ok: false, error: "token 格式不合法" });
								return;
							}
							const used = draft === "" ? effectiveGithubToken() : draft;
							sendJson(res, 200, { ok: true, ...(await testGithubAuth(used)) }, { "cache-control": "no-store" });
							return;
							}
							// 「在线认证」：设备码授权三段式（start / poll / cancel）。
							// 与 /auth 同级防护（仅回环 + 同源 Origin + JSON 预检）；device_code 只活在宿主内存里，
							// 前端拿到的只有给人看的 user_code 与验证页地址。凭据最终落到同一个 auth.json。
							if (req.method === "POST" && url.pathname.startsWith("/dsh-about/auth-device/")) {
							if (!isSafeOrigin(req)) {
								sendJson(res, 403, { ok: false, error: "跨站请求被拒绝" });
								return;
							}
							const contentType = String(req.headers["content-type"] ?? "");
							if (!contentType.toLowerCase().startsWith("application/json")) {
								sendJson(res, 415, { ok: false, error: "仅接受 application/json 请求" });
								return;
							}
							try {
								await readBody(req);
							} catch (error) {
								sendJson(res, 400, { ok: false, error: error.message });
								return;
							}
							const action = url.pathname.slice("/dsh-about/auth-device/".length);
							if (action === "start") {
								// 已有尝试在跑就直接复用，避免用户连点造成多个 device_code（GitHub 侧也会限流）
								if (deviceFlow !== null && Date.now() >= deviceFlow.expiresAt) deviceFlow = null;
								if (deviceFlow !== null) {
									sendJson(res, 200, {
										ok: true,
										userCode: deviceFlow.userCode,
										verificationUri: deviceFlow.verificationUri,
										intervalMs: deviceFlow.intervalMs,
										expiresIn: Math.max(0, Math.round((deviceFlow.expiresAt - Date.now()) / 1000))
									}, { "cache-control": "no-store" });
									return;
								}
								try {
									const started = await startDeviceFlow();
									if (started.canceled === true) {
										sendJson(res, 409, { ok: false, code: "DEVICE_FLOW_CANCELED", error: "在线认证已取消" }, { "cache-control": "no-store" });
										return;
									}
									sendJson(res, 200, { ok: true, ...started }, { "cache-control": "no-store" });
								} catch (error) {
									sendJson(res, 200, {
										ok: false,
										code: typeof error?.code === "string" ? error.code : "DEVICE_START_FAILED",
										error: String(error?.message ?? error),
										// 未配置 client_id 时前端要给出注册入口，这里把地址一并下发，避免前端写死
										setupUrl: "https://github.com/settings/applications/new"
									}, { "cache-control": "no-store" });
								}
								return;
							}
							if (action === "poll") {
								sendJson(res, 200, { ok: true, ...(await pollDeviceFlow()) }, { "cache-control": "no-store" });
								return;
							}
							if (action === "cancel") {
								deviceFlowGeneration += 1;
								deviceFlow = null;
								sendJson(res, 200, { ok: true, canceled: true }, { "cache-control": "no-store" });
								return;
							}
							}
						// 延迟检测：body 指定一个源 id 测单个；省略或 sources:"all" 并发测全部
						if (req.method === "POST" && url.pathname === "/dsh-about/ping") {
							if (!isSafeOrigin(req)) {
								sendJson(res, 403, { ok: false, error: "跨站请求被拒绝" });
								return;
							}
							const contentType = String(req.headers["content-type"] ?? "");
							if (!contentType.toLowerCase().startsWith("application/json")) {
								sendJson(res, 415, { ok: false, error: "仅接受 application/json 请求" });
								return;
							}
							let body = {};
							try {
								body = await readBody(req);
							} catch (error) {
								sendJson(res, 400, { ok: false, error: error.message });
								return;
							}
							const wantAll = body?.sources === "all";
							const wanted = typeof body?.source === "string" ? body.source : activeSourceId;
							if (!wantAll && !isRegistrySourceId(wanted)) {
								sendJson(res, 400, { ok: false, error: "未知的更新源" });
								return;
							}
							try {
								if (wantAll) {
									const ids = Object.keys(REGISTRY_SOURCES);
									const results = await Promise.all(ids.map(async (id) => [id, await pingRegistry(id)]));
									sendJson(res, 200, {
										ok: true,
										results: Object.fromEntries(results.map(([id, r]) => [id, { source: id, ...r }]))
									}, { "cache-control": "no-store" });
								} else {
									const r = await pingRegistry(wanted);
									sendJson(res, 200, {
										ok: true,
										source: wanted,
										...r
									}, { "cache-control": "no-store" });
								}
							} catch (error) {
								sendJson(res, 500, { ok: false, error: String(error instanceof Error ? error.message : error) });
							}
							return;
						}
						if (req.method === "GET" && url.pathname === "/dsh-about/describe") {
							sendJson(res, 200, {
								ok: true,
								product: "DeepSeek Harness",
								// 注意：这是**磁盘上**的版本，不是本进程启动时的版本。
								// 因此调用方判断「重启是否完成」不能只看 version，
								// 必须同时比对 processIdentity() 的 nonce（见其注释）。
								version: currentVersion(),
								webVersion: webVersion(),
								node: process.version,
								platform: `${process.platform} ${process.arch}`,
								repo: "https://github.com/deepseek-ai/deepseek-harness",
								// 自动重启的布防状态：客户端据此在「看护没能布防」时立刻提示手动重启，
								// 而不是空等 60 次轮询（restartArmed 仍为 true 表示宿主即将自行退出）。
								restartArmed,
								lastRestartError,
								// 官方桌面端托管时 managed:true：客户端据此把「关于」切成只读展示，
								// 隐藏一键更新并引导官方更新入口；普通 npm 安装恒为 false。
								desktop: {
									managed: desktop.managed,
									profile: desktop.profile,
									appVersion: typeof process.env.DSH_CLIENT_VERSION === "string" && process.env.DSH_CLIENT_VERSION !== "" ? process.env.DSH_CLIENT_VERSION : null,
									installRoot: desktop.installRoot
								},
								...processIdentity()
							}, { "cache-control": "no-store" });
							return;
						}
						if (req.method === "GET" && url.pathname === "/dsh-about/ready") {
							// 客户端「外部看门狗」的唯一探测点：一次同时回答两个问题 ——
							//   1) 新版本真的装好了吗（磁盘版本 / 插件版本 === target）
							//   2) 服务真的起来了吗（进程 nonce 已换 + 重启账本已结账）
							// 刻意不做任何 npm / GitHub 网络请求，也不做多锚点磁盘探测，
							// 因此可以被 1s 级轮询（/plugin 会打 registry，绝不能用于此处）。
							const kind = url.searchParams.get("kind") === "plugin" ? "plugin" : "dsh";
							const target = url.searchParams.get("target");
							const from = url.searchParams.get("from");
							const attemptRaw = url.searchParams.get("attempt");
							const attempt = typeof attemptRaw === "string" && attemptRaw !== "" ? attemptRaw : null;
							const version = cachedCurrentVersion();
							const pluginVersion = pluginSelfManifest().version;
							const observed = kind === "plugin" ? pluginVersion : version;
							const rawState = readJson(path.join(UPDATE_DIRECTORY, "update-state.json"));
							const ledger = readRestartLedger(UPDATE_DIRECTORY);
							const targetMatches = typeof target === "string" && target !== "" && observed === target;
							const fromMatches = typeof from === "string" && from !== "";
							const newProcess = fromMatches && from !== PROCESS_NONCE;
							const fromMatchesLedger = ledger !== null && fromMatches && ledger.fromNonce === from;
							// 账本必须同时匹配本次尝试（attempt，兼容旧调用时退化为 from）、kind 与 target。
							// 这样上一次失败/完成的旧账本不会污染新一次重试，陈旧 from 也无法冒充本次重启。
							let selected = ledger !== null && ledger.kind === kind && ledger.target === target
								&& (attempt !== null ? ledger.attempt === attempt : fromMatchesLedger)
								? { ...ledger }
								: null;
							// 懒结账兜底：正常情况下 apply() 启动时已结账；这里只兜「结账写盘失败」
							// 的极端情况。只有已确认属于本次尝试的 armed 账本才结账。
							if (selected !== null && selected.phase === "armed"
								&& selected.fromNonce !== PROCESS_NONCE) {
								try {
									selected = finalizeRestartLedger(UPDATE_DIRECTORY, { nonce: PROCESS_NONCE, version: observed }) ?? selected;
								} catch {
									/* 保持未结账 */
								}
							}
							const legacyResult = rawState !== null && typeof rawState === "object" && rawState.result !== null && typeof rawState.result === "object"
								? rawState.result
								: null;
							const legacyHostNonce = typeof legacyResult?.hostNonce === "string" ? legacyResult.hostNonce : null;
							const legacyMatches = legacyResult !== null && fromMatches && legacyHostNonce === from
								&& rawState.target === target;
							// 只有磁盘上完全没有账本时，才允许旧版本兼容回退；不匹配的旧账本
							// 不能被绕过成“仅凭 from+版本就绪”。
							const legacyEligible = ledger === null;
							const legacyCompleted = legacyResult !== null && legacyMatches
								&& legacyResult.restartCompletedNonce === PROCESS_NONCE;
							let ready = false;
							let reason = "ok";
							if (selected !== null) {
								if (selected.phase === "failed") {
									reason = "restart-failed";
								} else if (selected.phase === "done") {
									if (!newProcess) reason = "old-process";
									else if (!targetMatches) reason = "version-mismatch";
									else if (selected.bootNonce !== PROCESS_NONCE) reason = "not-finalized";
									else { ready = true; reason = "ok"; }
								} else {
									// armed 但没能结账：旧宿主还在答就是旧进程；新宿主已答则等结账。
									if (!newProcess || selected.fromNonce === PROCESS_NONCE) reason = "old-process";
									else if (!targetMatches) reason = "version-mismatch";
									else reason = "not-finalized";
								}
							} else {
								// 无匹配账本时只在旧版本兼容场景放行：状态文件必须明确记录同一旧宿主
								// nonce 与同一 target。不能仅凭客户端传入的任意 from + 版本匹配就绪。
								if (!newProcess) reason = "old-process";
								else if (!targetMatches) reason = "version-mismatch";
								else if (legacyEligible && legacyMatches) {
									if (legacyResult.ok === false) reason = "restart-failed";
									else if (legacyResult.restarting === true || legacyCompleted) { ready = true; reason = "ok"; }
									else reason = "not-finalized";
								} else {
									reason = "not-finalized";
								}
							}
							sendJson(res, 200, {
								ok: true, ready, reason, kind,
								target: target ?? null, from: from ?? null,
								attempt: selected?.attempt ?? rawState?.attempt ?? attempt,
								version, pluginVersion,
								restart: selected,
								restartArmed, lastRestartError,
								...processIdentity()
							}, { "cache-control": "no-store" });
							return;
						}
						if (req.method === "GET" && url.pathname === "/dsh-about/update-status") {
							const state = readUpdateStatus(UPDATE_DIRECTORY);
							// The update handler normally waits for the worker; this is a
							// safety net for a host whose wait was lost/recreated: once the
							// client observes a successfully armed restart for this process,
							// leave so the watchdog can bring the new version up.
							if (state.result?.restarting && state.result.hostNonce === PROCESS_NONCE && !restartArmed) {
								exitAfterRestartReady(2500);
							}
							if (state.result?.ok) state.result = { ...state.result, compatibilityWarnings: await pluginPeerWarnings(ctx, profileInfo) };
							const installed = { dsh: currentVersion(), plugin: pluginSelfManifest().version };
							// 附带本进程身份：客户端据此一眼看出「这条 restarting 记录是不是本进程写的」。
							// 重启完成后账本已结账（result.restarting 归一为 false），旧页面/新页面都不会 replay。
							// 先放进程身份，再放 state：state.startedAt 是**任务**开始时间，不能被
							// 进程启动时间覆盖（客户端用它匹配“请求丢失但后台已接受”的结果）。
							sendJson(res, 200, { ok: true, ...processIdentity(), ...state, lastFailure: lastUpdateFailure(UPDATE_DIRECTORY, state, installed) }, { "cache-control": "no-store" });
							return;
						}
						if (req.method === "GET" && url.pathname === "/dsh-about/failure-history") {
							const installed = { dsh: currentVersion(), plugin: pluginSelfManifest().version };
							sendJson(res, 200, { ok: true, failures: updateFailureHistory(UPDATE_DIRECTORY, { installed }) }, { "cache-control": "no-store" });
							return;
						}
						if (req.method === "GET" && url.pathname === "/dsh-about/compatibility") {
							sendJson(res, 200, { ok: true, engineVersion: currentVersion(), warnings: await pluginPeerWarnings(ctx, profileInfo) }, { "cache-control": "no-store" });
							return;
						}
						if (req.method === "POST" && url.pathname === "/dsh-about/check") {
							// 与 /update 同级的同源防护：跨站 form 的 Origin 无法伪装为回环
							if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
								sendJson(res, 415, { ok: false, error: "仅接受 application/json 请求" });
								return;
							}
							if (!isSafeOrigin(req)) {
								sendJson(res, 403, { ok: false, error: "跨站请求被拒绝" });
								return;
							}
							sendJson(res, 200, await checkUpdate(desktop));
							return;
						}
						if (req.method === "GET" && url.pathname === "/dsh-about/releases") {
							const today = todayStr();
							const force = url.searchParams.get("force") === "1";
							// 无论走哪条路径，每次返回列表都对比一次 npm 注册表，
							// 「npm 未发布 / 未标记」角标随列表下发——不依赖检查更新的快照，
							// 刷新或重开设置页后标签依然存在
							if (force) {
								// 手动刷新：无条件实时拉取，成功后覆盖本地缓存；失败则返回本地已有内容 + 失败状态
								const state = await readReleasesState();
								try {
									const releases = await getReleases();
									if (releases.length === 0) throw new Error("GitHub 未返回有效版本记录");
									await writeReleasesState({ fetchedOn: today, attemptedOn: today, releases });
									const sync = await npmSyncFor(currentVersion(), releases);
									sendJson(res, 200, {
										ok: true,
										fresh: true,
										npmReachable: sync.npmReachable,
										npmLatest: sync.npmLatest,
										npmNext: sync.npmNext,
										npmNewest: sync.npmNewest,
										releases: sync.releases
									}, { "cache-control": "no-store" });
								} catch (error) {
									const sync = await npmSyncFor(currentVersion(), state.releases);
									sendJson(res, 200, {
										ok: false,
										error: `获取版本更新失败：${error.message}`,
										npmReachable: sync.npmReachable,
										npmLatest: sync.npmLatest,
										npmNext: sync.npmNext,
										npmNewest: sync.npmNewest,
										releases: sync.releases
									}, { "cache-control": "no-store" });
								}
								return;
							}
							// 非强制：统一走「当日门控 + 磁盘缓存」策略
							const cached = await getReleasesCached();
							const sync = await npmSyncFor(currentVersion(), cached.releases);
							sendJson(res, 200, {
								ok: cached.ok,
								...(cached.ok ? {} : { error: cached.error }),
								npmReachable: sync.npmReachable,
								npmLatest: sync.npmLatest,
								npmNext: sync.npmNext,
								npmNewest: sync.npmNewest,
								releases: sync.releases,
								fresh: cached.fresh
							}, { "cache-control": "no-store" });
							return;
						}
						if (req.method === "GET" && url.pathname === "/dsh-about/plugin") {
							// 本插件自身的版本状态（面板「插件版本」行 + 「关于」导航红点共用这一份口径）。
							// 同样附进程身份：插件自更新后客户端也靠 nonce 判断「新插件是不是真的在跑」。
							sendJson(res, 200, {
								...(await getPluginInfo(url.searchParams.get("force") === "1")),
								// 同 /describe：插件自更新的轮询也靠这两个字段提前发现「看护没布防」
								restartArmed,
								lastRestartError,
								...processIdentity()
							}, { "cache-control": "no-store" });
							return;
						}
						if (req.method === "POST" && url.pathname === "/dsh-about/plugin-update") {
							// 破坏性端点：与 /update 同级的互斥与 CSRF 防护
							if (restartPending()) {
								sendJson(res, 409, { ok: false, error: "dsh 即将重启，请稍后再试" });
								return;
							}
							if (updateInFlight || pluginUpdateInFlight || readUpdateStatus(UPDATE_DIRECTORY).inProgress || readUpdateStatus(UPDATE_DIRECTORY).needsRecovery) {
								sendJson(res, 409, { ok: false, error: "已有安装任务正在进行，请稍候重试" });
								return;
							}
							const contentType = String(req.headers["content-type"] ?? "");
							if (!contentType.toLowerCase().startsWith("application/json")) {
								sendJson(res, 415, { ok: false, error: "仅接受 application/json 请求" });
								return;
							}
							if (!isSafeOrigin(req)) {
								sendJson(res, 403, { ok: false, error: "跨站请求被拒绝" });
								return;
							}
							pluginUpdateInFlight = true;
							try {
								let body;
								try {
									body = await readBody(req);
								} catch (error) {
									sendJson(res, 400, { ok: false, error: error.message });
									return;
								}
								const current = pluginSelfManifest().version;
								const target = typeof body?.version === "string" ? semver.valid(body.version) : null;
								const attempt = validAttempt(body?.attempt);
								if (target === null) {
									sendJson(res, 400, { ok: false, error: "缺少合法的目标版本号" });
									return;
								}
								if (semver.valid(current) !== null && !semver.gt(target, current)) {
									sendJson(res, 400, { ok: false, error: "仅支持更新到比当前更新的版本" });
									return;
								}
								// 目标版本必须真实存在于 npm（与 /plugin 同口径，防手改请求体触发任意安装）
								try {
									const published = await fetchPluginVersions();
									if (!published.includes(target)) {
										sendJson(res, 400, { ok: false, error: "该版本不存在于 npm 注册表" });
										return;
									}
								} catch (error) {
									sendJson(res, 502, { ok: false, error: `无法校验版本是否已发布：${error.message}` });
									return;
								}
								const lock = acquireUpdateLock(UPDATE_DIRECTORY, "plugin", target);
								let state = { id: lock.id, kind: "plugin", target, owner: lock.owner, startedAt: lock.startedAt, inProgress: true, stage: "installing", attempt };
								const persist = (change) => { state = { ...state, ...change, updatedAt: Date.now() }; writeJsonAtomic(path.join(UPDATE_DIRECTORY, "update-state.json"), state); };
								let result;
								try {
									recordUpdateFailure(UPDATE_DIRECTORY, readUpdateStatus(UPDATE_DIRECTORY));
									persist({});
									result = await runPluginUpdate(target, body?.port, (pid) => persist({ installer: updateOwner(pid) }), (plugin) => persist({ plugin }), {
										autoRestart: !desktop.managed, desktop, listenInfo: serverListenInfo(webServer), registry: activeRegistryHost()
									});
									if (!result.ok) {
										result = { ...result, failureStage: "plugin-update", checks: [updateCheck("plugin-update", result)], out: redactUpdateOutput(result.out), error: result.error && redactUpdateOutput(result.error) };
									}
									// 与 dsh 本体更新同一套重启账本：布防方写 armed，新宿主启动时结账。
									// 桌面端不自动重启（restartRequired），因此不写账本。
									persist({
										inProgress: false, stage: result.ok ? "installed" : "failed",
										needsRecovery: result.needsRecovery === true,
										installer: result.needsRecovery ? state.installer : null,
										result, finishedAt: Date.now(),
										...(result.ok && !desktop.managed
											? {
												restart: {
													kind: "plugin", target, attempt, fromNonce: PROCESS_NONCE, requestedAt: Date.now(),
													phase: result.restarting ? "armed" : "failed",
													error: result.restarting ? null : result.lastRestartError ?? null
												}
											}
											: {})
									});
									recordUpdateFailure(UPDATE_DIRECTORY, state);
								} finally {
									// result 尚未赋值（persist/onPrepare 抛异常）时同样要释放锁，
									// 否则 update.lock 会带着活 owner 永久阻塞后续更新。
									if (result?.needsRecovery !== true) releaseUpdateLock(UPDATE_DIRECTORY, lock);
								}
								sendJson(res, 200, {
									ok: result.ok,
									version: target,
									installedVersion: result.installedVersion ?? null,
									restarting: result.restarting === true,
									restartRequired: result.restartRequired === true,
									desktopManaged: desktop.managed,
									localInstall: result.localInstall === true,
									timedOut: result.timedOut === true,
									code: result.code ?? null,
									tail: result.out,
									error: result.error,
									lastRestartError: result.lastRestartError ?? null,
									attempt,
									// 应答本次请求的就是「即将退出的那个宿主」；客户端据此
									// 等待 nonce 变化，而不是只等版本号相等。
									hostNonce: PROCESS_NONCE
								});
							} finally {
								pluginUpdateInFlight = false;
							}
							return;
						}
						if (req.method === "GET" && url.pathname === "/dsh-about/versions") {
							try {
								sendJson(res, 200, { ok: true, ...(await getInstallableVersions(desktop)) }, { "cache-control": "no-store" });
							} catch (error) {
								sendJson(res, 200, { ok: false, error: `获取版本列表失败：${error.message}` }, { "cache-control": "no-store" });
							}
							return;
						}
						if (req.method === "POST" && url.pathname === "/dsh-about/update") {
							// 官方桌面端：DSH 运行时只读、版本随桌面应用更新。这里直接硬拒绝，
							// 作为旧客户端 / 手调 API 的最后防线（预检修好后也不能让它写 app.asar）。
							if (desktop.managed) {
								sendJson(res, 409, { ok: false, code: "desktop-managed", error: DESKTOP_MANAGED_UPDATE_HINT });
								return;
							}
							// 破坏性端点：先做并发互斥与 CSRF 防护，再解析与校验
							if (restartPending()) {
								// 安装已完成、进程即将退出：窗口期内的新请求一律拒绝，
								// 避免无意义重装并误报「需要手动重启」
								sendJson(res, 409, { ok: false, error: "dsh 即将重启，请稍后再试" });
								return;
							}
							if (updateInFlight || readUpdateStatus(UPDATE_DIRECTORY).inProgress || readUpdateStatus(UPDATE_DIRECTORY).needsRecovery) {
								sendJson(res, 409, { ok: false, error: "已有安装任务正在进行，请稍候重试" });
								return;
							}
							if (pluginUpdateInFlight) {
								sendJson(res, 409, { ok: false, error: "本插件正在更新，请稍候重试" });
								return;
							}
							const contentType = String(req.headers["content-type"] ?? "");
							if (!contentType.toLowerCase().startsWith("application/json")) {
								// JSON 请求会触发浏览器 CORS 预检，跨站页面无法伪造，作为第一道 CSRF 防线
								sendJson(res, 415, { ok: false, error: "仅接受 application/json 请求" });
								return;
							}
							if (!isSafeOrigin(req)) {
								sendJson(res, 403, { ok: false, error: "跨站请求被拒绝" });
								return;
							}
							updateInFlight = true;
							try {
								let body;
								try {
									body = await readBody(req);
								} catch (error) {
									sendJson(res, 400, { ok: false, error: error.message });
									return;
								}
								const target = typeof body?.version === "string" ? semver.valid(body.version) : null;
								const attempt = validAttempt(body?.attempt);
								if (target === null) {
									sendJson(res, 400, { ok: false, error: "缺少合法的目标版本号" });
									return;
								}
								// 纯本地的「同版本/非更新版本」检查先于网络校验：
								// 手调 API 传当前或更旧版本时立即 400，不必白等一次最长
								// 15s 的 registry 请求（此前顺序相反）
								const current = currentVersion();
								if (target === current) {
									sendJson(res, 400, { ok: false, error: "该版本与当前安装版本相同，无需安装" });
									return;
								}
								if (semver.valid(current) !== null && !semver.gt(target, current)) {
									sendJson(res, 400, { ok: false, error: "仅支持安装比当前更新的版本" });
									return;
								}
								// 校验目标版本确实已发布在 npm（与 /versions 口径一致，
								// 防止手改请求体安装列表外/不存在的版本；60s 缓存内通常秒回）
								const sourceId = activeSourceId;
								let registry;
								let nodeRange;
								try {
									const published = await fetchPackument(sourceId);
									registry = registryHostFor(sourceId);
									if (!published.versions.includes(target)) {
										sendJson(res, 400, { ok: false, error: "该版本不存在于 npm 注册表" });
										return;
									}
									nodeRange = published.nodeRanges[target];
								} catch (error) {
									sendJson(res, 502, { ok: false, error: `无法校验版本是否已发布：${error.message}` });
									return;
								}
								const job = await runUpdate(target, restartSpec(body?.port, serverListenInfo(webServer)), registry, nodeRange, profileInfo?.dir ?? null, attempt);
								// Worker has armed a confirmed watchdog before reporting success.
								void waitForUpdateJob(UPDATE_DIRECTORY, job.id).then((result) => {
									lastRestartError = result.lastRestartError || null;
									if (result.restarting && result.hostNonce === PROCESS_NONCE) exitAfterRestartReady(2500);
								}).catch((error) => { lastRestartError = error.message; });
								sendJson(res, 202, { ok: true, ...job, version: target, attempt, hostNonce: PROCESS_NONCE });
							} finally {
								updateInFlight = false;
							}
							return;
						}
						res.writeHead(404);
						res.end("not found");
					} catch (error) {
						const message = String(error instanceof Error ? error.message : error);
						const busy = /已有安装任务|上次更新需要恢复|已被另一个 worker 领取|更新任务已被/.test(message);
						sendJson(res, busy ? 409 : 500, { ok: false, error: message });
					}
				}
			}),
		"dsh-about: routes"
	);
	// 官方插件侧边栏卸载：Host 先取消 bundle 并触发 HMR 重载（本模块 effect 清理被调用），
	// 随后 pnpm remove 才删除 profile 依赖。这里在卸载后轮询清单，确认没有任何 profile
	// 再声明本包时才清理运行期数据；与手动卸载脚本共用同一份 cleanUninstalled 逻辑。
	ctx.effect(() => () => scheduleUninstallCleanup(), "dsh-about: uninstall cleanup");
}

let uninstallCleanupScheduled = false;

/** 卸载后延时清理：等待 Host 的 pnpm remove 真正移除 profile 依赖，再安全清理插件数据。 */
export function scheduleUninstallCleanup() {
	if (uninstallCleanupScheduled) return;
	uninstallCleanupScheduled = true;
	let attempts = 0;
	const check = () => {
		let still = true;
		try { still = isPackageStillDeclared(); } catch { still = true; }
		if (!still) {
			try { cleanUninstalled({ write: () => {} }); } catch { /* 清理失败不影响宿主 */ }
			return;
		}
		attempts += 1;
		if (attempts < 60) setTimeout(check, 500).unref?.();
	};
	setTimeout(check, 150).unref?.();
}
