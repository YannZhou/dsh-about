#!/usr/bin/env node
// dsh-watchdog — DeepSeek Harness web 后台服务「一次性」看护（跨平台 Node 版）。
//
// 作用（与 bin/dsh-watchdog 的 once 子命令等价，但纯 Node 实现）：
//   node 是 dsh 运行时必有依赖，故本脚本在 Linux / macOS / Windows 三平台
//   零新增依赖即可运行，供 dsh-about「一键更新 → 自动重启」链路的宿主侧调度：
//   「当检测到 dsh web 后台服务关闭时，计时 3 秒，然后重新拉起后台服务
//    （--no-open，不自动打开浏览器）；用户只需刷新当前页面即可恢复使用。」
//
// 子命令：
//   once    — 一次性看护：等宿主(旧 dsh)退出 → 数秒 → 拉起 → 端口就绪即自动退出
//   check   — 只检查一次当前状态并退出（诊断用）
//   无参数  — 打印用法（本文件不做常驻；常驻请用 bin/dsh-watchdog bash 版）
//
// 与 bash 版的分工：
//   bin/dsh-watchdog（bash）保留「常驻主循环 + systemd 用户服务 + 崩溃退避」的
//   高级 Linux 场景；本文件只实现「一次性重启」最小核心，三平台通用。
//   决策日志与 bash 版共用 $DSH_HOME/dsh-watchdog.log，互不冲突。
//
// 移植自 bash once_main / start_service（语义对齐），阶段：
//   阶段0   等宿主 PID 退出（HOST_WAIT 上限；Linux 用 /proc/<pid>/stat 的
//           starttime 做 PID 复用防护，非 Linux 退回 ps 启动时刻指纹，尽力而为）
//   阶段0.5 等端口“掉下来”（≤15s，避开 TIME_WAIT / 关闭竞态误判）
//   阶段1   数 COUNTDOWN 秒 → 复查 → 拉起（优先 systemd；本进程在 transient
//           单元内则用独立 transient 单元裸拉起，避免 cgroup 清理连带；否则
//           detached 裸 spawn——macOS/Windows 兜底）→ 等端口就绪 → 自动退出
// 任一阶段到上限都记日志退出，绝不静默长驻。
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { get as httpGet } from "node:http";
import os from "node:os";
import path from "node:path";

const env = process.env;
const isWin = process.platform === "win32";
const isLinux = process.platform === "linux";
const isElectronHost = typeof process.versions.electron === "string" && process.versions.electron !== "";
const runtimeEnv = (source = process.env) => isElectronHost ? { ...source, ELECTRON_RUN_AS_NODE: "1" } : source;

// ----------------------------- 可变运行参数 ----------------------------------
// （非 const：允许命令行 --port/--unit/--pid 覆盖，诊断/手工使用）
let homeDir = env.DSH_HOME || path.join(os.homedir(), ".dsh");
let PORT = Number(env.DSH_WATCH_PORT || 3080);
// 空字符串表示尚未确定；main() 会按「命令行 > 环境变量 > 宿主 cgroup 推导 >
// 默认 dsh-web」的顺序补全。环境变量同时兼容 DSH_ABOUT_WATCH_UNIT。
let UNIT = env.DSH_WATCH_UNIT || env.DSH_ABOUT_WATCH_UNIT || "";
let pid = Number(env.DSH_WATCH_PID || 0);
// 宿主实际监听地址与 cwd：更新后裸拉起必须继续用原工作目录，
// 探测也必须打到实际绑定地址（::1 / 127.0.0.2 等）。
const normalizeHost = (value) => value === "0.0.0.0" || value === "" || value === undefined ? "127.0.0.1"
	: value === "::" || value === "[::]" ? "::1"
		: String(value).replace(/^\[|\]$/g, "");
let WATCH_HOST = normalizeHost(env.DSH_WATCH_HOST);
const WATCH_CWD = env.DSH_WATCH_CWD || homeDir;

const COUNTDOWN = Number(env.DSH_WATCH_COUNTDOWN || 3);
const POLL = Number(env.DSH_WATCH_POLL || 2);
const POLL_MS = Math.max(200, (Number.isFinite(POLL) && POLL > 0 ? POLL : 2) * 1000);
const START_TIMEOUT = Number(env.DSH_WATCH_START_TIMEOUT || 45);
const HOST_WAIT = Number(env.DSH_WATCH_HOST_WAIT || 180);
const MAX_RUNTIME = Number(env.DSH_WATCH_MAX_RUNTIME || 600);
const NO_SYSTEMD = env.DSH_WATCH_NO_SYSTEMD === "1";
const LOG = env.DSH_WATCH_LOG || path.join(homeDir, "dsh-watchdog.log");
const LOCKFILE = env.DSH_WATCH_LOCK || path.join(homeDir, ".dsh-watchdog-once.lock");
// 与 bash 常驻/once 看护共用的互斥锁文件。Node 版拿到它时，bash 版不会同时
// 拉起；bash 版已经持有时，Node once 会把重启工作交给它并明确记录日志。
const COMMON_LOCKFILE = env.DSH_WATCH_COMMON_LOCK || path.join(homeDir, ".dsh-watchdog.lock");

// 裸拉起命令：优先 JSON argv 数组（宿主侧传入，无 shell 注入面）；兼容旧 shell 串。
let RAW_ARGV = null;
try {
	const parsed = JSON.parse(env.DSH_WATCH_ARGV || "null");
	if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === "string") RAW_ARGV = parsed;
} catch { /* 非法 JSON → 退回 shell 串 */ }
let RAW_CMD_STR = env.DSH_WATCH_RAW_CMD || env.DSH_WATCH_START_CMD || "";

try { mkdirSync(path.dirname(LOG), { recursive: true }); } catch { /* 忽略 */ }
try { mkdirSync(homeDir, { recursive: true }); } catch { /* 忽略 */ }
try { chmodSync(LOG, 0o600); } catch { /* 文件尚未创建或平台不支持 */ }

// ----------------------------- 基础工具 --------------------------------------
function ts() {
	const d = new Date();
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function log(kind, msg) {
	const safe = String(msg)
		.replace(/((?:token|secret|password|passwd|api[-_]?key)\s*[=:]\s*)[^\s&;,]+/gi, "$1[已隐藏]")
		.slice(0, 4000);
	try { appendFileSync(LOG, `${ts()} [${kind}] ${safe}\n`, { mode: 0o600 }); } catch { /* 写不进就静默 */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hasBin(cmd) {
	if (isWin) {
		const r = spawnSync("where", [cmd], { stdio: "ignore", shell: true, windowsHide: true, timeout: 5000 });
		return !r.error && r.status === 0;
	}
	// 用 `command -v` 而非 `which`：极简 Linux 容器/系统可能未装 which（debianutils
	// 成员），而 command -v 是 POSIX 内建、恒可用。
	const r = spawnSync("sh", ["-c", `command -v ${cmd} >/dev/null 2>&1`], { timeout: 5000 });
	return !r.error && r.status === 0;
}
const HAS_SYSTEMCTL = !NO_SYSTEMD && !isWin && hasBin("systemctl");
const HAS_SYSTEMD_RUN = !NO_SYSTEMD && !isWin && hasBin("systemd-run");

// ----------------------------- 健康检查 --------------------------------------
// DSH 首页在未认证/已认证时可能是 200/303/401/403；代理错误页常见 404/5xx，
// 不能把 5xx 或任意 HTML 错误页当成「服务已就绪」。404 也可能来自错误端口上的
// 其他 HTTP 服务，同样不算 DSH 就绪。
export function isDshHttpStatus(status) {
	return (status >= 200 && status < 400) || status === 401 || status === 403;
}

/** 探测一次 DSH HTTP 根路径。
 *  - socket timeout 之外还有整体 deadline：响应持续分块、永不应答结束时也必须失败；
 *  - 只有完整收到合法状态码的响应才算 UP；5xx / 404 等错误页不算。
 *  `httpGetImpl` 仅用于单元测试注入。 */
export function probeDshHttp({
	host = WATCH_HOST, port = PORT, timeoutMs = 2000, totalTimeoutMs = 3500, httpGetImpl = httpGet
} = {}) {
	return new Promise((resolve) => {
		let done = false;
		let req = null;
		let timer = null;
		const finish = (ok) => {
			if (done) return;
			done = true;
			if (timer !== null) clearTimeout(timer);
			try { req?.destroy(); } catch { /* 已关闭 */ }
			resolve(ok);
		};
		timer = setTimeout(() => finish(false), totalTimeoutMs);
		try {
			req = httpGetImpl({ hostname: host, port: port || PORT, path: "/", timeout: timeoutMs }, (res) => {
				let bytes = 0;
				res.on("data", (chunk) => {
					bytes += chunk.length;
					// DSH 首页不可能无限大；避免代理把流式响应不断喂进来。
					if (bytes > 1024 * 1024) res.destroy();
				});
				res.once("end", () => finish(isDshHttpStatus(res.statusCode)));
				res.once("error", () => finish(false));
				res.once("aborted", () => finish(false));
			});
			req.once("timeout", () => finish(false));
			req.once("error", () => finish(false));
		} catch {
			finish(false);
		}
	});
}
function portUp(port) {
	return probeDshHttp({ port });
}

// ----------------------------- 进程存活 / PID 复用防护 -----------------------
function readLinuxProcStat(pidNum) {
	try {
		const stat = readFileSync(`/proc/${pidNum}/stat`, "utf8");
		// comm 可能含空格/括号：用最后一个 ")" 作为 (comm) 的边界（内核会把 comm
		// 括进一对括号，含 ")" 的命令名不会转义，故只能取 lastIndexOf）。
		const rest = stat.slice(stat.lastIndexOf(")") + 2).trim();
		const fields = rest.split(/\s+/);
		// rest 从 field 3（state）开始，字段22 = starttime → 0 基索引 19。
		return { state: fields[0], ppid: Number(fields[1]), pgrp: Number(fields[2]), starttime: fields[19] ?? null };
	} catch {
		return null;
	}
}

// Linux：/proc/<pid>/stat 的 starttime（field 22，comm 可能含空格/括号，先掐掉）。
// 非 Linux：ps -o lstart= 取启动时刻字符串作指纹（尽力而为）。
function procFingerprint(pidNum) {
	if (isLinux) {
		return readLinuxProcStat(pidNum)?.starttime ?? null;
	}
	try {
		const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pidNum)], { encoding: "utf8", timeout: 2000, windowsHide: true });
		if (r.error) return null;
		const s = String(r.stdout || "").trim();
		return s === "" ? null : s;
	} catch {
		return null;
	}
}

/** 僵尸进程不再写盘，但其 PID 仍让 kill(pid,0) 成功；必须识别为已退出。
 * Linux 读 /proc state；其他 POSIX 用 ps 的 stat 列尽力判断；Windows 无此形态。 */
function procIsZombie(pidNum) {
	if (isLinux) {
		const stat = readLinuxProcStat(pidNum);
		if (stat === null) return null;
		return stat.state === "Z" || stat.state === "X";
	}
	if (isWin) return false;
	try {
		const r = spawnSync("ps", ["-o", "stat=", "-p", String(pidNum)], { encoding: "utf8", timeout: 2000, windowsHide: true });
		if (r.error || r.status !== 0) return null;
		const st = String(r.stdout || "").trim();
		return st !== "" && /^[ZX]/.test(st);
	} catch {
		return null;
	}
}

// 进程是否存活：kill(pid,0) 抛 ESRCH = 已退出。expectedFp 传入时，
// 指纹读得到且与期望不符 → PID 已被复用，视为“原进程已退出”。
function pidAlive(pidNum, expectedFp) {
	if (!pidNum || pidNum <= 0) return false;
	if (isLinux) {
		const stat = readLinuxProcStat(pidNum);
		if (stat !== null) {
			if (stat.state === "Z" || stat.state === "X") return false;
			if (expectedFp !== undefined && expectedFp !== null && stat.starttime !== null && stat.starttime !== expectedFp) return false;
			return true;
		}
	}
	try {
		process.kill(pidNum, 0);
	} catch (error) {
		// 只有 ESRCH 才说明进程确实不存在。Windows 上 libuv 的 uv_kill 走
		// OpenProcess，权限不足（受保护进程、以更高权限运行的进程）返回 EPERM
		// 而非 ESRCH——把这种「探测不到但活着」判成已退出，会让看护提前进入
		// 拉起流程，与仍在运行的旧实例抢端口，日志也会误报宿主已死。
		// 故除 ESRCH 外一律保守判存活。
		if (error && error.code === "ESRCH") return false;
		return true;
	}
	if (procIsZombie(pidNum) === true) return false;
	if (expectedFp === undefined || expectedFp === null) return true; // 无指纹可用
	const fp = procFingerprint(pidNum);
	if (fp === null) return true; // 读不到指纹（权限等）→ 保守判定存活
	return fp === expectedFp;
}

// ----------------------------- systemd 识别 ----------------------------------
// 宿主作为 systemd 服务运行时，从宿主 cgroup 的最内层 .service 推导 unit 名。
// 手工在终端/scope 中启动时最内层通常是 .scope，返回 null（继续用默认 dsh-web）。
export function deriveSystemdUnitFromCgroup(cgroupText) {
	if (typeof cgroupText !== "string") return null;
	let found = null;
	for (const line of cgroupText.split(/\r?\n/)) {
		const separator = line.lastIndexOf(":");
		if (separator < 0) continue;
		const cgroupPath = line.slice(separator + 1).trim();
		const last = cgroupPath.split("/").filter(Boolean).at(-1);
		if (!last || !last.endsWith(".service")) continue;
		if (/^user@[^/]*\.service$/.test(last)) continue;
		const name = last.slice(0, -".service".length);
		if (/^[A-Za-z0-9_.@:\\-]+$/.test(name)) found = name; // 多个层级时取最内层
	}
	return found;
}

function deriveUnitForHostPid(hostPid) {
	if (!isLinux || !Number.isInteger(hostPid) || hostPid <= 0) return null;
	try {
		return deriveSystemdUnitFromCgroup(readFileSync(`/proc/${hostPid}/cgroup`, "utf8"));
	} catch {
		return null;
	}
}

// DSH_WATCH_IN_TRANSIENT 只能作为非 Linux 的提示；Linux 上必须确认自身 cgroup
// 真的位于 dsh-about-* 的 transient 单元中。否则 systemd 派发回退到 detached 后，
// 旧环境变量会让看护误以为仍在独立单元里，拒绝本可用的 detached 裸拉起。
export function detectInTransientUnit({ platform = process.platform, envValue = env.DSH_WATCH_IN_TRANSIENT, cgroupText = null } = {}) {
	if (platform !== "linux") return envValue === "1";
	let text = cgroupText;
	if (text === null) {
		try { text = readFileSync("/proc/self/cgroup", "utf8"); }
		catch { return envValue === "1"; }
	}
	return /(?:^|\/)dsh-about-[A-Za-z0-9_.-]+\.service(?:\/|$)/m.test(String(text));
}

function runSystemctl(args, { timeoutMs = 5000, encoding = "utf8", stdio = ["ignore", "pipe", "ignore"] } = {}) {
	const r = spawnSync("systemctl", ["--user", ...args], { encoding, stdio, timeout: timeoutMs, windowsHide: true });
	return r;
}

// systemd 单元状态：active / activating / inactive / failed / unknown / nosystemd
function unitState(unit) {
	if (!HAS_SYSTEMCTL) return "nosystemd";
	try {
		const r = runSystemctl(["is-active", unit || UNIT]);
		if (r.error) return "unknown";
		const st = String(r.stdout || "").trim();
		return st === "" ? "unknown" : st;
	} catch {
		return "unknown";
	}
}

// ----------------------------- 拉起服务 --------------------------------------
function describeRaw() {
	if (RAW_ARGV) return RAW_ARGV.join(" ");
	if (RAW_CMD_STR) return RAW_CMD_STR;
	return "(no start command provided)";
}

export function rawCommandArgv(rawArgv, rawCommand, platform = process.platform, comspec = process.env.ComSpec || "cmd.exe") {
	if (Array.isArray(rawArgv) && rawArgv.length > 0 && typeof rawArgv[0] === "string") return rawArgv;
	if (!rawCommand) return null;
	// Keep the historical POSIX shell semantics. Windows has no /bin/sh; use its
	// command processor only for the legacy string form. New callers should pass argv.
	return platform === "win32" ? [comspec, "/d", "/s", "/c", rawCommand] : ["/bin/sh", "-c", rawCommand];
}

// detached raw spawn. Resolve only after Node confirms the child was actually
// created; `spawn()` itself can return a ChildProcess and emit ENOENT later.
export async function spawnRawDetached({
	rawArgv = RAW_ARGV, rawCommand = RAW_CMD_STR, cwd = WATCH_CWD, env: childEnv = runtimeEnv(),
	platform = process.platform, spawnImpl = spawn, logFn = log
} = {}) {
	const argv = rawCommandArgv(rawArgv, rawCommand, platform, childEnv.ComSpec || childEnv.COMSPEC || "cmd.exe");
	if (!argv) {
		logFn("warn", "no raw launch command (DSH_WATCH_ARGV/DSH_WATCH_RAW_CMD missing)");
		return false;
	}
	const [cmd, ...rest] = argv;
	return new Promise((resolve) => {
		let child;
		let settled = false;
		const finish = (ok, error) => {
			if (settled) return;
			settled = true;
			if (error) logFn("warn", `raw launch spawn failed: ${cmd}: ${error.message || error}`);
			resolve(ok);
		};
		try {
			child = spawnImpl(cmd, rest, {
				cwd,
				// detached 必须保留：被拉起的 dsh 要能在本 once 看护退出后（乃至宿主
				// 所在 cgroup/job 清理时）继续活着。
				detached: true, windowsHide: true, stdio: "ignore", env: childEnv
			});
		} catch (error) { finish(false, error); return; }
		child.once("error", (error) => finish(false, error));
		child.once("spawn", () => {
			child.unref();
			finish(true);
		});
	});
}

// 分层拉起（返回是否已发出启动请求）：
//   1) systemd 可用且单元已知：restart / reset-failed+start；
//   2) 本进程在 transient 单元内（更新场景由 systemd-run 派发）→ 裸拉起必须再
//      包一层独立 transient 单元，否则 once 退出时 cgroup 清理会连带杀掉新 dsh；
//   3) 否则 detached 裸 spawn。
async function startService(port, unit) {
	const st = unitState(unit);
	if (HAS_SYSTEMCTL) {
		if (st === "active") {
			log("warn", `unit=${st} but port ${port} down (process likely hung); systemctl restart ${unit}`);
			const r = runSystemctl(["restart", unit], { stdio: "ignore" });
			if (r.error) log("warn", `systemctl restart ${unit} failed: ${r.error.message || r.error.code}`);
			return !r.error && r.status === 0;
		}
		if (st === "activating") {
			log("info", `unit=${st}, systemd is auto-restarting; stand by`);
			return false;
		}
		if (st === "inactive" || st === "failed") {
			log("info", `start via systemd: reset-failed + start ${unit}`);
			runSystemctl(["reset-failed", unit], { stdio: "ignore" });
			const r = runSystemctl(["start", unit], { stdio: "ignore" });
			if (!r.error && r.status === 0) {
				log("info", `systemd start issued: ${unit}`);
				return true;
			}
			log("warn", `systemd start ${unit} failed -> raw launch fallback`);
			// 落入下方裸拉起
		} else if (st !== "nosystemd" && st !== "unknown") {
			log("warn", `unhandled unit state: ${st}`);
		}
	}
	if (detectInTransientUnit()) {
		if (!HAS_SYSTEMD_RUN) {
			log("warn", "independent raw launch unavailable; refusing a child that would die with this unit");
			return false;
		}
		// 用独立 transient 单元启动裸命令（避免 once 退出时被 cgroup 清理连带）
		const rawUnit = `dsh-web-raw-${process.pid}-${Date.now()}`;
		const args = ["--user", "--collect", "--property=Type=exec", `--unit=${rawUnit}`];
		const payload = path.join(homeDir, `.dsh-watchdog-launch-${process.pid}-${Date.now()}.json`);
		let r;
		try {
			const argv = RAW_ARGV || (RAW_CMD_STR ? ["/bin/sh", "-c", RAW_CMD_STR] : null);
			if (!argv) return false;
			writeFileSync(payload, JSON.stringify({ argv, env: runtimeEnv(), cwd: WATCH_CWD }), { mode: 0o600, flag: "wx" });
			// Preserve the complete environment without credentials in process args.
			// The supervisor stays alive with dsh, keeping its transient unit alive.
			const bootstrap = `const fs=require('node:fs');const{spawn}=require('node:child_process');const file=process.argv[1];const c=JSON.parse(fs.readFileSync(file,'utf8'));fs.rmSync(file);const child=spawn(c.argv[0],c.argv.slice(1),{env:c.env,cwd:c.cwd,stdio:'inherit',windowsHide:true});child.once('error',()=>{process.exitCode=1;});child.once('close',code=>{process.exitCode=code??1;});`;
			r = spawnSync("systemd-run", [...args, process.execPath, "-e", bootstrap, payload], { stdio: "ignore", timeout: 15000, windowsHide: true });
		} catch { r = { status: 1 }; }
		if (r.status !== 0) {
			try { rmSync(payload, { force: true }); } catch {}
		}
		if (r.status === 0) {
			log("info", `raw launch via systemd-run (unit=${rawUnit})`);
			return true;
		}
		log("warn", "independent systemd raw launch failed; will retry");
		return false;
	}
	log("info", `raw launch: ${describeRaw()}`);
	const ok = await spawnRawDetached();
	if (ok) log("info", "raw launch issued (detached process)");
	return ok;
}

// ----------------------------- once：更新时的一次性看护 ----------------------
// 加锁：并发 only-one。锁是 wx 排他创建的文件锁，进程崩溃/被强杀时锁文件会
// 残留——若不清理，此后每次 once 都误判「已有实例」静默退出，「一键更新 →
// 自动重启」链就此永久失效（bash 常驻版用 flock，内核随进程退出释放，无此
// 问题；文件锁必须自己善后）。故获取失败时做陈旧判定，满足任一即删锁重试：
//   1) 锁内记录的持有者 pid 已不存在（pidAlive 对 EPERM 保守判活，不会误清）；
//   2) 锁文件 mtime 超过 MAX_RUNTIME + 60s（活着的 once 必在 MAX_RUNTIME 前
//      自行退出，超时必为残留；覆盖 pid 被复用导致判活失灵的场景）。
// 并发下两个进程同时判陈旧时，只有一个能 wx 重建成功，另一个拿到 null 退出，
// 行为仍正确。
export function lockGuardCommand(lockPath, platform = process.platform, { noFork = true } = {}) {
	const hold = "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); process.stdout.write('LOCKED\\n'); setInterval(() => {}, 1000);";
	if (platform === "win32") {
		const name = `Local\\dsh-watchdog-once-${createHash("sha256").update(path.resolve(lockPath).toLowerCase()).digest("hex")}`;
		const escaped = name.replaceAll("'", "''");
		const script = `$mutex = [System.Threading.Mutex]::new($false, '${escaped}'); $owned = $false; try { try { $owned = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }; if (-not $owned) { exit 73 }; [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); while ($null -ne [Console]::In.ReadLine()) {} } finally { if ($owned) { $mutex.ReleaseMutex() }; $mutex.Dispose() }`;
		const root = process.env.SystemRoot || process.env.WINDIR;
		const powershell = root
			? path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
			: "powershell.exe";
		return { command: powershell, args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script] };
	}
	if (platform === "darwin") return { command: "lockf", args: ["-t", "0", lockPath, process.execPath, "-e", hold] };
	return noFork
		? { command: "flock", args: ["-F", "-n", lockPath, process.execPath, "-e", hold] }
		: { command: "flock", args: ["-n", lockPath, process.execPath, "-e", hold] };
}

function acquireKernelLockResult(lockPath, { platform = process.platform, spawnImpl = spawn, timeoutMs = 8000, noFork = true } = {}) {
	const { command, args } = lockGuardCommand(lockPath, platform, { noFork });
	return new Promise((resolve) => {
		let child;
		let settled = false;
		let output = "";
		let stderr = "";
		const finish = (result) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (result.status !== "acquired") {
				// 旧 flock 的 fork 形态下，仅杀父进程可能留下继续持锁的 node 子进程；
				// 先关闭 stdin 让其读到 EOF 退出，再清理父进程。
				try { child?.stdin?.end(); } catch { /* 忽略 */ }
				child?.kill();
			}
			resolve(result);
		};
		let timer;
		try {
			child = spawnImpl(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: runtimeEnv() });
		} catch (error) {
			finish(error?.code === "ENOENT" ? { status: "unavailable" } : { status: "error" });
			return;
		}
		child.stdout?.on("data", (chunk) => {
			output += String(chunk);
			if (/(?:^|\r?\n)LOCKED\r?\n/.test(output)) {
				finish({ status: "acquired", release: () => { try { child.stdin?.end(); } catch {} } });
			}
		});
		// 只有「原语本身不存在」（spawn ENOENT，如精简 POSIX 系统没有 flock/lockf）
		// 才是可回退的；其余错误/超时仍按「拿不到锁」保守处理。
		child.once("error", (error) => finish(error?.code === "ENOENT" ? { status: "unavailable" } : { status: "error" }));
		child.stderr?.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-2000); });
		child.once("close", (code) => {
			if (settled) return;
			// 老 util-linux 的 flock 没有 -F（no-fork）。不能把它误判成“已被占用”，
			// 否则会静默放弃自动重启；这里自动退回兼容写法再试一次。
			if (code !== 0 && noFork && platform === "linux" && /invalid option|unrecognized option|unknown option|illegal option/i.test(stderr)) {
				settled = true;
				clearTimeout(timer);
				acquireKernelLockResult(lockPath, { platform, spawnImpl, timeoutMs, noFork: false }).then(resolve);
				return;
			}
			finish({ status: code === 0 ? "error" : "busy" });
		});
		timer = setTimeout(() => finish({ status: "timeout" }), timeoutMs);
	});
}

async function acquireKernelLock(lockPath, { platform = process.platform, spawnImpl = spawn, timeoutMs = 8000, noFork = true } = {}) {
	const result = await acquireKernelLockResult(lockPath, { platform, spawnImpl, timeoutMs, noFork });
	if (result.status === "acquired") return result.release;
	if (result.status === "unavailable") return LOCK_GUARD_UNAVAILABLE;
	return null;
}

/** 本机根本没有内核锁原语（flock/lockf 不在 PATH）时 acquireKernelLock 的返回值。
 *  与「已有实例持锁」（null）必须区分：POSIX 上要回退旧的 PID 标记逻辑，不能因为
 *  少一个系统命令就让看护直接退出、更新后无人拉起。 */
export const LOCK_GUARD_UNAVAILABLE = Symbol("dsh-watchdog-lock-guard-unavailable");

/** 解析锁内容：新格式是 JSON `{pid, fingerprint}`；旧版本写的是纯数字 PID。
 *  无法解析时返回 null（由调用方按文件时效做保守判断）。 */
export function parseLockMarker(text) {
	const trimmed = String(text ?? "").trim();
	if (trimmed === "") return null;
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed);
			const markerPid = Number(parsed?.pid);
			if (!Number.isInteger(markerPid) || markerPid <= 0) return null;
			return { pid: markerPid, fingerprint: typeof parsed?.fingerprint === "string" && parsed.fingerprint !== "" ? parsed.fingerprint : null };
		} catch {
			return null;
		}
	}
	if (/^\d+$/.test(trimmed)) {
		const markerPid = Number(trimmed);
		return markerPid > 0 ? { pid: markerPid, fingerprint: null } : null;
	}
	return null;
}

/** Acquire the kernel mutex before inspecting/reclaiming the legacy PID marker.
 * New watchdogs serialize stale cleanup; the marker remains compatible with
 * older once processes, which only check the existing LOCKFILE. */
export async function tryOnceLock({ lockFile = LOCKFILE, maxRuntime = MAX_RUNTIME, pidValue = process.pid, platform = process.platform, acquireMutex = acquireKernelLock } = {}) {
	const guard = await acquireMutex(`${lockFile}.guard`, { platform });
	let releaseMutex = null;
	if (guard === LOCK_GUARD_UNAVAILABLE) {
		// 精简 POSIX 环境（如未装 util-linux 的容器）没有 flock：回退到适配前的
		// 「仅 PID 标记文件」互斥。少一层并发保护，但不影响看护拉起服务。
		// Windows 保持严格语义——powershell 是系统自带、缺失必属异常，不猜测。
		if (platform === "win32") {
			log("warn", `[once] unable to acquire kernel lock guard: ${lockFile}.guard`);
			return null;
		}
		log("warn", `[once] kernel lock primitive absent on this host; falling back to the legacy PID marker: ${lockFile}`);
	} else if (!guard) {
		log("warn", `[once] unable to acquire kernel lock guard: ${lockFile}.guard`);
		return null;
	} else {
		releaseMutex = guard;
	}
	for (let attempt = 0; attempt < 2; attempt++) {
		let fd;
		try {
			fd = openSync(lockFile, "wx");
		} catch (error) {
			// 非 EEXIST 的打开失败（目录不可写、路径无效、磁盘满）绝不能留下
			// 任何 marker 或守卫进程。
			if (error.code !== "EEXIST") {
				log("warn", `[once] unable to create lock ${lockFile}: ${error.message || error.code}`);
				break;
			}
			try {
				const marker = parseLockMarker(readFileSync(lockFile, "utf8"));
				const ageMs = Date.now() - statSync(lockFile).mtimeMs;
				const holder = marker?.pid ?? null;
				const holderDead = holder !== null && holder !== pidValue && !pidAlive(holder, marker.fingerprint);
				const expired = ageMs > (maxRuntime + 60) * 1000;
				if (holderDead || expired) {
					log("warn", `[once] removing stale lock (holder pid=${holder || "?"}, age=${Math.round(ageMs / 1000)}s): ${lockFile}`);
					rmSync(lockFile, { force: true });
					continue;
				}
			} catch (readError) {
				if (readError.code === "ENOENT") {
					continue;
				}
				/* 读不到/判不了 → 保守按有实例处理 */
			}
			break;
		}
		const fingerprint = procFingerprint(pidValue);
		try {
			// owner 字段与卸载钩子的 ownerAlive 读取口径兼容（它从 JSON.owner 取
			// pid/fingerprint）；pid/fingerprint 顶层字段供看护自己与旧脚本读取。
			writeFileSync(fd, JSON.stringify({ pid: pidValue, fingerprint, owner: { pid: pidValue, fingerprint } }));
		} catch (writeError) {
			try { closeSync(fd); } catch { /* 忽略 */ }
			try { rmSync(lockFile, { force: true }); } catch { /* 忽略 */ }
			log("warn", `[once] unable to write lock ${lockFile}: ${writeError.message || writeError.code}`);
			break;
		}
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			try { process.off("exit", release); } catch { /* 忽略 */ }
			try { closeSync(fd); } catch { /* 忽略 */ }
			try { rmSync(lockFile, { force: true }); } catch { /* 忽略 */ }
			try { releaseMutex?.(); } catch { /* Kernel drops it when helper exits. */ }
		};
		process.once("exit", release);
		return release;
	}
	releaseMutex?.();
	return null;
}

async function sleepBounded(ms, deadline) {
	const remaining = deadline - Date.now();
	if (remaining <= 0 || ms <= 0) return;
	await sleep(Math.min(ms, remaining));
}

/** 异常中断后可能留下含完整环境（包括凭据环境变量）的 systemd 启动载荷。
 * 正常路径由 bootstrap 立即删除；这里清掉明显过期（>1h）的残留，避免长期堆积。 */
function cleanupStaleLaunchPayloads() {
	try {
		for (const name of readdirSync(homeDir)) {
			if (!/^\.dsh-watchdog-launch-\d+-\d+\.json$/.test(name)) continue;
			const file = path.join(homeDir, name);
			try {
				if (Date.now() - statSync(file).mtimeMs > 60 * 60 * 1000) rmSync(file, { force: true });
			} catch { /* 文件可能已被 bootstrap 删除 */ }
		}
	} catch { /* 清理失败不影响看护 */ }
}

function writeReadyFile() {
	if (!env.DSH_WATCH_READY) return;
	writeFileSync(env.DSH_WATCH_READY, JSON.stringify({ ready: true, pid: process.pid }), { mode: 0o600, flag: "wx" });
}

async function acquireCommonWatchdogLock() {
	if (isWin) return { status: "not-applicable", release: null };
	const result = await acquireKernelLockResult(COMMON_LOCKFILE, { platform: process.platform, timeoutMs: 5000 });
	if (result.status === "acquired") return { status: "acquired", release: result.release };
	return { status: result.status, release: null };
}

async function onceMain() {
	cleanupStaleLaunchPayloads();
	const releaseMarker = await tryOnceLock();
	if (!releaseMarker) {
		log("warn", `[once] another watchdog once already running (lock=${LOCKFILE}); exiting`);
		process.exit(1);
	}
	// 与 bash 常驻/once 看护共用同一把互斥锁：空闲时由本次 once 独占，避免两侧
	// 同时拉起；已被 bash 看护持有时，明确把重启工作交给它并退出（保留 once
	// 标记释放，同时写出 ready 让宿主可以退出）。
	const common = await acquireCommonWatchdogLock();
	let releaseCommon = common.release;
	if (common.status === "busy") {
		log("warn", `[once] another dsh-watchdog (bash daemon/once) holds ${COMMON_LOCKFILE}; leaving restart to it`);
		try { writeReadyFile(); }
		catch (error) { releaseMarker(); log("warn", `[once] unable to write ready file: ${error.message}`); throw error; }
		releaseMarker();
		process.exit(0);
	}
	if (common.status !== "acquired" && common.status !== "not-applicable") {
		log("warn", `[once] common watchdog lock not acquired (${common.status}); continuing with once-only lock`);
	}
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		try { process.off("exit", release); } catch { /* 忽略 */ }
		try { releaseMarker(); } catch { /* 忽略 */ }
		try { releaseCommon?.(); } catch { /* helper 退出后内核释放 */ }
	};
	process.once("exit", release);
	const onSignal = () => {
		release();
		process.exit(1);
	};
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, onSignal);
	// Launcher waits for this acknowledgement before allowing the host to exit.
	try { writeReadyFile(); }
	catch (error) { release(); log("warn", `[once] unable to write ready file: ${error.message}`); throw error; }
	const deadline = Date.now() + MAX_RUNTIME * 1000;
	log("info", `[once] pid=${pid} port=${PORT} unit=${UNIT} raw=${describeRaw()}`);
	log("info", "[once] will wait for host exit, relaunch, then exit automatically");

	// ── 阶段 0：等宿主退出（最多 HOST_WAIT 秒）──
	if (pid > 0) {
		const fp = procFingerprint(pid);
		const fingerprintKnown = typeof fp === "string" && fp !== "";
		const hostDeadline = Math.min(Date.now() + HOST_WAIT * 1000, deadline);
		let portDownSince = null;
		let portFallbackUsed = false;
		while (Date.now() < hostDeadline && Date.now() < deadline) {
			if (!pidAlive(pid, fp)) break; // 宿主已退出（含 PID 复用被判出）
			// 兜底只适用于无法取得宿主指纹的平台（如部分 Windows 环境）：
			// 指纹匹配时宿主还活着，绝不能因为短暂端口掉线就提前拉起/重启它。
			if (!fingerprintKnown) {
				if (!(await portUp(PORT))) {
					if (portDownSince === null) portDownSince = Date.now();
					if (Date.now() - portDownSince >= 5000) {
						portFallbackUsed = true;
						break;
					}
				} else {
					portDownSince = null;
				}
			}
			await sleepBounded(1000, hostDeadline);
		}
		if (pidAlive(pid, fp)) {
			if (!portFallbackUsed) {
				log("warn", `[once] host pid ${pid} still alive after ${HOST_WAIT}s (or max runtime reached; update cancelled?); exiting without action`);
				release();
				process.exit(0);
			}
			log("info", `[once] host pid ${pid} has no usable fingerprint; port down >=5s, proceeding`);
		} else {
			log("info", `[once] host pid ${pid} exited`);
		}
	}

	// ── 阶段 0.5：等端口“掉下来”（≤15s）──
	// 宿主刚退出时旧 socket 可能仍在收尾；若 15s 端口始终不掉，
	// 说明已有新实例/systemd 在服务 → 判定完成。
	const settleDeadline = Math.min(Date.now() + 15000, deadline);
	let sawDown = false;
	while (Date.now() < settleDeadline) {
		if (!(await portUp(PORT))) { sawDown = true; break; }
		await sleepBounded(1000, settleDeadline);
	}
	if (!sawDown) {
		log("info", `[once] port stayed up after host exit (a replacement may already be serving); exiting`);
		release();
		process.exit(0);
	}

	// ── 阶段 1：数秒 → 拉起 → 端口就绪即退出；最长跑到 deadline ──
	// 护栏：unit 为 active/activating 时 systemd 正管理该单元（可能刚被自动重启
	// 仍在绑定），此时绝不 restart——只轮询等端口；真正需要拉起仅当单元处于
	// inactive/failed/nosystemd/unknown（systemd 不归我们管或已停）。
	let countdownDone = false;
	let fails = 0;
	let activatingSince = 0;
	let activeSince = 0;
	while (Date.now() < deadline) {
		if (await portUp(PORT)) {
			log("info", `[once] service is UP on port ${PORT}; one-shot done, exiting`);
			break;
		}
		const st = unitState(UNIT);
		if (st === "active") {
			// systemd 单元活着但端口没起（可能仍在启动）。给 START_TIMEOUT 的
			// 启动窗口；超时仍无 HTTP 响应则视为挂死，走 startService 的
			// active → restart 分支，而不是一直等到 MAX_RUNTIME 放弃。
			if (activeSince === 0) activeSince = Date.now();
			if (Date.now() - activeSince > START_TIMEOUT * 1000) {
				log("warn", `[once] unit=active but port ${PORT} still down after ${START_TIMEOUT}s; restarting ${UNIT}`);
				activeSince = 0;
				await startService(PORT, UNIT);
			}
			await sleepBounded(POLL_MS, deadline);
			continue;
		}
		activeSince = 0;
		if (st === "activating") {
			if (activatingSince === 0) activatingSince = Date.now();
			if (Date.now() - activatingSince > 60 * 1000) {
				log("warn", `[once] unit stuck in auto-restart >60s; forcing reset-failed + start ${UNIT}`);
				if (HAS_SYSTEMCTL) {
					runSystemctl(["reset-failed", UNIT], { stdio: "ignore" });
					runSystemctl(["start", UNIT], { stdio: "ignore" });
				}
				activatingSince = 0;
			}
			await sleepBounded(POLL_MS, deadline);
			continue;
		}
		activatingSince = 0;
		if (!countdownDone) {
			log("warn", `[once] service down; counting ${COUNTDOWN}s before relaunch`);
			countdownDone = true;
			await sleepBounded(COUNTDOWN * 1000, deadline);
			continue;
		}
		if (fails > 0) {
			const backoff = Math.min(300, 3 * 2 ** (fails - 1));
			log("warn", `[once] backing off ${backoff}s (fails=${fails})`);
			await sleepBounded(backoff * 1000, deadline);
		}
		if (await portUp(PORT)) {
			log("info", `[once] service is UP on port ${PORT}; one-shot done, exiting`);
			break;
		}
		const t0 = Date.now();
		if (await startService(PORT, UNIT)) {
			log("info", `[once] waiting for port ${PORT} to come up...`);
			let ready = false;
			while (Date.now() - t0 < START_TIMEOUT * 1000 && Date.now() < deadline) {
				if (await portUp(PORT)) { ready = true; break; }
				await sleepBounded(1000, deadline);
			}
			if (ready) {
				log("info", `[once] service relaunched OK, port ${PORT} ready (${Math.round((Date.now() - t0) / 1000)}s); one-shot done, exiting`);
				break;
			}
			fails += 1;
			log("warn", `[once] start not ready in ${START_TIMEOUT}s (fails=${fails})`);
		} else {
			fails += 1;
			log("warn", `[once] no start issued this round (fails=${fails})`);
		}
	}
	if (Date.now() >= deadline) {
		log("warn", `[once] gave up after ${MAX_RUNTIME}s; manual restart may be needed`);
		release();
		process.exit(1);
	}
	release();
	process.exit(0);
}

// ----------------------------- 入口分发 --------------------------------------
const USAGE = "usage: dsh-watchdog.mjs [once|check] [--pid N] [--port N] [--unit NAME] [--host HOST] [--raw-cmd CMD]\n"
	+ "  once      一次性看护：等宿主退出后拉起 dsh web（供更新链路使用）\n"
	+ "  check     只检查当前端口状态并退出\n"
	+ "  常驻看护请用 bin/dsh-watchdog（bash 版）";

/** 严格解析命令行。早先的 `args.find(a => !a.startsWith("--"))` 会把
 *  `--pid 123 once` 中的 `123` 当成子命令，导致 once 根本不执行。 */
export function parseWatchdogArgs(args) {
	const result = { command: "", pid: undefined, port: undefined, unit: undefined, host: undefined, rawCommand: undefined, help: false, error: null };
	const fail = (message) => ({ ...result, error: message });
	const valueAt = (index, name, { allowOption = false } = {}) => {
		const value = args[index + 1];
		if (value === undefined || value === "" || (!allowOption && value.startsWith("--"))) {
			throw new Error(`${name} requires a value`);
		}
		return value;
	};
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "once" || a === "check") {
			if (result.command !== "") return fail(`multiple commands: ${result.command} and ${a}`);
			result.command = a;
			continue;
		}
		if (a === "-h" || a === "--help") { result.help = true; continue; }
		try {
			if (a === "--pid") {
				const raw = valueAt(i, a);
				if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(`invalid pid: ${raw}`);
				result.pid = Number(raw);
				i += 1;
			} else if (a === "--port") {
				const raw = valueAt(i, a);
				const value = Number(raw);
				if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > 65535) throw new Error(`invalid port: ${raw}`);
				result.port = value;
				i += 1;
			} else if (a === "--unit") {
				const value = valueAt(i, a);
				if (!/^[A-Za-z0-9_.@:\\-]+$/.test(value)) throw new Error(`invalid unit name: ${value}`);
				result.unit = value;
				i += 1;
			} else if (a === "--host") {
				const value = valueAt(i, a);
				if (/[\r\n]/.test(value)) throw new Error("invalid host");
				result.host = value;
				i += 1;
			} else if (a === "--raw-cmd") {
				result.rawCommand = valueAt(i, a, { allowOption: true });
				i += 1;
			} else {
				return fail(`unknown argument: ${a}`);
			}
		} catch (error) {
			return fail(error.message);
		}
	}
	return result;
}

async function main() {
	const parsed = parseWatchdogArgs(process.argv.slice(2));
	if (parsed.help) {
		console.log(USAGE);
		process.exit(0);
	}
	if (parsed.error) {
		console.error(`dsh-watchdog: ${parsed.error}\n${USAGE}`);
		process.exit(2);
	}
	if (parsed.pid !== undefined) pid = parsed.pid;
	if (parsed.port !== undefined) PORT = parsed.port;
	if (parsed.unit !== undefined) UNIT = parsed.unit;
	if (parsed.host !== undefined) WATCH_HOST = normalizeHost(parsed.host);
	if (parsed.rawCommand !== undefined) {
		RAW_CMD_STR = parsed.rawCommand;
		RAW_ARGV = null;
	}
	if (UNIT === "") UNIT = deriveUnitForHostPid(pid) || "dsh-web";
	const cmd = parsed.command;
	if (cmd === "") {
		console.error(USAGE);
		process.exit(2);
	}
	if (cmd === "check") {
		const up = await portUp(PORT);
		console.log(up ? `UP: dsh web serving on port ${PORT} (unit=${unitState(UNIT)})` : `DOWN: port ${PORT} not responding (unit=${unitState(UNIT)})`);
		process.exit(up ? 0 : 1);
	}
	if (cmd === "once") {
		await onceMain(); // onceMain 内部自行 process.exit
		return;
	}
	console.error(USAGE);
	process.exit(2);
}

/** 本文件是否作为入口被直接执行。
 *  process.argv[1] 与 import.meta.url 可能是同一文件的不同写法：macOS 的
 *  /var → /private/var（TMPDIR 默认就在 /var 下）、符号链接安装的 profile、
 *  Windows 8.3 短路径。只比字符串会漏判，看护被 import 时就会静默不执行 main
 *  （启动器等不到 ready 记录，更新后没人拉起服务）。 */
function isEntryModule() {
	if (!process.argv[1]) return false;
	const canonical = (value) => {
		try { return realpathSync(value); } catch { return path.resolve(value); }
	};
	const invoked = canonical(process.argv[1]);
	const self = canonical(fileURLToPath(import.meta.url));
	return process.platform === "win32" ? invoked.toLowerCase() === self.toLowerCase() : invoked === self;
}

if (isEntryModule()) {
	main().catch((err) => {
		log("error", `unhandled: ${err instanceof Error ? err.stack : String(err)}`);
		process.exit(1);
	});
}
