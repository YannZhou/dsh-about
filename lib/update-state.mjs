import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export function readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
export function writeJsonAtomic(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const temp = `${file}.${process.pid}.${randomBytes(5).toString("hex")}.tmp`;
	try {
		const fd = fs.openSync(temp, "wx", 0o600);
		try {
			fs.writeFileSync(fd, JSON.stringify(value) + "\n", "utf8");
			// State files are the recovery source of truth. Flush the file before the
			// rename so a power loss cannot leave a complete directory entry pointing
			// at an empty/partial state file.
			try { fs.fsyncSync(fd); } catch { /* Some filesystems do not support fsync. */ }
		} finally { fs.closeSync(fd); }
		fs.renameSync(temp, file);
		try {
			const dirFd = fs.openSync(path.dirname(file), "r");
			try { fs.fsyncSync(dirFd); } catch { /* Best-effort directory durability. */ }
			finally { fs.closeSync(dirFd); }
		} catch { /* Windows/remote filesystems may not allow opening a directory. */ }
	}
	finally { fs.rmSync(temp, { force: true }); }
}
function linuxProcessStat(pid) {
	try {
		const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/);
		return { state: fields[0], starttime: fields[19] ?? null };
	} catch { return null; }
}

/** Cross-platform process start-time fingerprint. Linux keeps the original
 * `/proc` implementation; macOS/BSD use `ps -o lstart=`; Windows uses the
 * process creation time from PowerShell. A null fingerprint means the identity
 * could not be established and callers must stay conservative.
 */
export function processFingerprint(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	if (process.platform === "linux") return linuxProcessStat(pid)?.starttime ?? null;
	if (process.platform === "win32") {
		const systemRoot = process.env.SystemRoot || process.env.WINDIR;
		const powershell = systemRoot
			? path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
			: "powershell.exe";
		const command = `try { [Console]::Out.Write((Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')) } catch { exit 1 }`;
		const result = spawnSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
			encoding: "utf8", timeout: 5000, windowsHide: true
		});
		const value = String(result.stdout ?? "").trim();
		return result.status === 0 && value !== "" ? value : null;
	}
	try {
		const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
			encoding: "utf8", timeout: 3000, windowsHide: true
		});
		const value = String(result.stdout ?? "").trim();
		return result.status === 0 && value !== "" ? value : null;
	} catch { return null; }
}

let ownFingerprint;
export function processIdentity(pid = process.pid) {
	let fingerprint;
	if (pid === process.pid) {
		if (ownFingerprint === undefined) ownFingerprint = processFingerprint(pid);
		fingerprint = ownFingerprint;
	} else {
		fingerprint = processFingerprint(pid);
	}
	return { pid, fingerprint };
}
export function ownerAlive(owner) {
	if (!Number.isInteger(owner?.pid) || owner.pid <= 0) return false;
	// Linux 优先用 /proc 的 starttime 指纹判定：PID 被复用绝不能把陈旧锁/状态
	// 判成仍存活。macOS/Windows 的 processIdentity 现在也会写入启动时间指纹。
	if (process.platform === "linux") {
		const info = linuxProcessStat(owner.pid);
		if (info !== null) {
			if (info.state === "Z" || info.state === "X") return false;
			if (owner.fingerprint && info.starttime !== owner.fingerprint) return false;
			return true;
		}
	}
	try { process.kill(owner.pid, 0); } catch (error) { return error.code === "EPERM"; }
	if (owner.fingerprint) {
		const current = processFingerprint(owner.pid);
		if (current !== null) return current === owner.fingerprint;
	}
	return true;
}
export function readUpdateStatus(directory, { requireReadable = false } = {}) {
	const file = path.join(directory, "update-state.json");
	const state = readJson(file);
	if (requireReadable && (!state || typeof state !== "object" || Array.isArray(state)) && fs.lstatSync(file, { throwIfNoEntry: false })) {
		throw new Error("无法读取更新状态，暂不清理");
	}
	if (!state) return { inProgress: false, stage: "idle" };
	const lock = readJson(path.join(directory, "update.lock"));
	const lockOwnerAlive = Boolean(lock?.id && state.id && lock.id === state.id && ownerAlive(lock.owner));
	if (state.inProgress && !ownerAlive(state.owner || { pid: state.pid }) && !lockOwnerAlive) {
		if (state.kind === "dsh" && state.stage === "preflight" && !state.backup) {
			return { ...state, inProgress: false, stage: "interrupted", needsRecovery: false, result: { ok: false, failureStage: "preflight", error: "隔离预检已中断，当前安装保持原版本", out: "" } };
		}
		const failureStage = state.stage === "rolling-back" ? state.diagnostic?.failureStage || state.stage : state.stage;
		return { ...state, inProgress: false, stage: "interrupted", needsRecovery: Boolean(state.kind === "plugin" || state.backup || state.installer || state.pid), result: { ok: false, failureStage, error: state.kind === "plugin" ? "插件更新已中断，请停止原宿主和安装进程后运行 node scripts/recover-update.mjs 检查插件并解除阻塞" : "更新任务已意外退出，请检查保留的快照后恢复安装", out: state.backup ? "回滚快照：" + state.backup : "" } };
	}
	return state;
}

/* ───────────── 重启账本（restart ledger） ─────────────
 *
 * 解决的问题：一次「更新 → 自动重启」跨了两个进程，而「重启有没有完成」这件事
 * 原先只存在于**浏览器**的 sessionStorage 里：
 *   · 旧宿主把 `result.restarting = true` + `result.hostNonce = 旧nonce` 写进
 *     update-state.json 后就再没人清理它；
 *   · 新宿主启动后 /update-status 照样把这段历史返回给任何新页面；
 *   · 于是用户手动刷新页面、再打开「关于」时，客户端会把「重启」重新 replay 一遍
 *     （又显示“正在重启”，等一会儿又刷新一次）——这就是“重复”的来源。
 *
 * 修法：把「这次重启」本身落成一份服务端账本，由新宿主在启动时**结账**：
 *   armed（旧宿主已布防，等待新进程）→ done（新进程已起来并结账）。
 * 结账后 result.restarting 归一为 false，任何页面都不会再看到“正在重启”。
 *
 * 写入者只有两方，且不会并发（布防方写完就退出；结账方是启动后的新进程），
 * 因此这里的读改写不需要额外加锁。
 */

/** 读取重启账本；字段不合法时返回 null（旧版本状态文件没有这个字段）。 */
export function readRestartLedger(directory) {
	const ledger = readJson(path.join(directory, "update-state.json"))?.restart;
	if (!ledger || typeof ledger !== "object") return null;
	if (typeof ledger.phase !== "string") return null;
	return ledger;
}

/** 把 patch 合并进账本（保留其余字段）。状态文件不存在时不创建，返回 null。 */
export function patchRestartLedger(directory, patch) {
	const file = path.join(directory, "update-state.json");
	const state = readJson(file);
	if (!state || typeof state !== "object") return null;
	const ledger = { ...(state.restart && typeof state.restart === "object" ? state.restart : {}), ...patch };
	writeJsonAtomic(file, { ...state, restart: ledger });
	return ledger;
}

/** 新宿主启动时结账：armed → done。
 *
 *  幂等且保守：
 *   · 只处理 phase === "armed" 的账本（旧账/已完成账一律不动）；
 *   · 只处理 fromNonce !== 本进程 nonce 的账本（旧宿主自己调用时什么也不做，
 *     因此不会影响旧宿主基于 restartPending() 的兜底退出逻辑）；
 *   · 顺带把 result.restarting 归一为 false 并记下 restartCompletedNonce，
 *     让任何后续页面（新标签页、手动刷新后的页面）都不再 replay“正在重启”。
 *
 *  返回结账后的账本；无需结账时返回 null。 */
export function finalizeRestartLedger(directory, { nonce, version, now = Date.now() } = {}) {
	const file = path.join(directory, "update-state.json");
	const state = readJson(file);
	const ledger = state?.restart;
	if (!state || !ledger || typeof ledger !== "object" || ledger.phase !== "armed") return null;
	if (typeof ledger.fromNonce === "string" && ledger.fromNonce !== "" && ledger.fromNonce === nonce) return null;
	const nextLedger = {
		...ledger,
		phase: "done",
		bootNonce: nonce,
		bootedAt: now,
		// 新宿主启动时看到的**磁盘版本**才是这次重启真正生效的版本。
		// 用户手动启动一个“没更新成功”的 dsh 时，这里会记录旧版本号，
		// 客户端据此判定版本不匹配 → 不刷新，只提示，绝不误刷。
		version: typeof version === "string" && version !== "" ? version : ledger.target ?? null
	};
	const nextState = {
		...state,
		restart: nextLedger,
		...(state.result && typeof state.result === "object"
			? { result: { ...state.result, restarting: false, restartCompletedNonce: nonce ?? null } }
			: {})
	};
	writeJsonAtomic(file, nextState);
	return nextLedger;
}

function lockIsActive(file) {
	const existing = readJson(file);
	if (ownerAlive(existing?.owner)) return true;
	try { return Date.now() - fs.statSync(file).mtimeMs < 20000; }
	catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

function releaseFileLock(file, lock) {
	if (readJson(file)?.id === lock.id) fs.rmSync(file, { force: true });
}

// Reclamation uses the same owner-aware protocol as the installation lock.
// A crashed reclaimer is recovered under its own guard; never unlink a stale
// guard without serialization, since another contender may have replaced it.
function acquireFileLock(file, lock) {
	try { fs.writeFileSync(file, JSON.stringify(lock), { mode: 0o600, flag: "wx" }); return; }
	catch (error) { if (error.code !== "EEXIST") throw error; }
	if (lockIsActive(file)) throw Object.assign(new Error("已有安装任务正在进行，请稍候重试"), { code: "UPDATE_BUSY" });
	const reclaim = `${file}.reclaim`;
	acquireFileLock(reclaim, lock);
	try {
		if (lockIsActive(file)) throw Object.assign(new Error("已有安装任务正在进行，请稍候重试"), { code: "UPDATE_BUSY" });
		fs.rmSync(file, { force: true });
		fs.writeFileSync(file, JSON.stringify(lock), { mode: 0o600, flag: "wx" });
	} finally { releaseFileLock(reclaim, lock); }
}

export function acquireUpdateLock(directory, kind, target, { recovery = false } = {}) {
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const file = path.join(directory, "update.lock");
	const state = readUpdateStatus(directory);
	if (state.needsRecovery && !recovery) throw Object.assign(new Error(`上次更新需要恢复；快照：${state.backup || "请检查 update-state.json"}`), { code: "UPDATE_BUSY" });
	const lock = { id: randomBytes(12).toString("hex"), kind, target, owner: processIdentity(), startedAt: Date.now() };
	acquireFileLock(file, lock);
	// The previous owner may have died while this contender was acquiring a
	// stale lock. Recheck durable recovery requirements before authorizing writes.
	if (!recovery && readUpdateStatus(directory).needsRecovery) {
		releaseFileLock(file, lock);
		throw Object.assign(new Error("上次更新需要恢复，请运行 node scripts/recover-update.mjs"), { code: "UPDATE_BUSY" });
	}
	return lock;
}
export function claimUpdateLock(directory, lock) {
	const file = path.join(directory, "update.lock");
	if (readJson(file)?.id !== lock.id) throw new Error("更新锁已失效，任务已中止");
	// Ready-file confirmation and the update lock alone do not stop two workers
	// launched for the same job: both know the same lock id. Claim the job
	// exactly once with an exclusive marker so a duplicate/stale launch cannot
	// start a second npm transaction against the same installation.
	const claimFile = path.join(directory, "jobs", lock.id, "claim.json");
	fs.mkdirSync(path.dirname(claimFile), { recursive: true, mode: 0o700 });
	try {
		fs.writeFileSync(claimFile, JSON.stringify({ id: lock.id, owner: processIdentity(), claimedAt: Date.now() }), { mode: 0o600, flag: "wx" });
	} catch (error) {
		if (error.code === "EEXIST") {
			const already = Object.assign(new Error("更新任务已被另一个 worker 领取"), { code: "ALREADY_CLAIMED" });
			throw already;
		}
		throw error;
	}
	lock.owner = processIdentity();
	writeJsonAtomic(file, lock);
}
export function releaseUpdateLock(directory, lock) {
	releaseFileLock(path.join(directory, "update.lock"), lock);
}

export function appendUpdateLog(directory, message) {
	try {
		const file = path.join(directory, "update.log");
		if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, `${file}.1`);
		fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
		fs.chmodSync(file, 0o600);
	} catch { /* Durable state and snapshots remain the recovery source of truth. */ }
}

/** 只枚举真实子目录。清理和展示都不能通过目录链接进入其它位置。 */
export function subdirectories(root) {
	if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
	return fs.readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name);
}

/** 清理 `jobs/` 下过期任务目录，避免每次更新留下一个 runtime 副本。
 *  只删「最近 keep 个之外」或超过 maxAge 的目录；调用方用 exclude 保护当前任务。 */
export function pruneJobDirectories(directory, { keep = 10, maxAgeMs = 7 * 24 * 60 * 60 * 1000, now = Date.now(), exclude = [] } = {}) {
	const jobs = path.join(directory, "jobs");
	const names = subdirectories(jobs);
	const skip = new Set(exclude);
	const dated = [];
	for (const name of names) {
		if (skip.has(name)) continue;
		// Failure diagnostics live inside the job directory; never prune them even
		// when the runtime copy itself is old.
		try { if (fs.lstatSync(path.join(jobs, name, "failure.json"), { throwIfNoEntry: false })) continue; } catch { continue; }
		try { dated.push({ name, mtime: fs.lstatSync(path.join(jobs, name)).mtimeMs }); } catch {}
	}
	dated.sort((a, b) => b.mtime - a.mtime);
	let removed = 0;
	for (const [index, entry] of dated.entries()) {
		if (index < keep && now - entry.mtime < maxAgeMs) continue;
		try { fs.rmSync(path.join(jobs, entry.name), { recursive: true, force: true }); removed += 1; } catch {}
	}
	return removed;
}
