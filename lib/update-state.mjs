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
export function readUpdateStatus(directory) {
	const state = readJson(path.join(directory, "update-state.json"));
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
	if (lockIsActive(file)) throw new Error("已有安装任务正在进行，请稍候重试");
	const reclaim = `${file}.reclaim`;
	acquireFileLock(reclaim, lock);
	try {
		if (lockIsActive(file)) throw new Error("已有安装任务正在进行，请稍候重试");
		fs.rmSync(file, { force: true });
		fs.writeFileSync(file, JSON.stringify(lock), { mode: 0o600, flag: "wx" });
	} finally { releaseFileLock(reclaim, lock); }
}

export function acquireUpdateLock(directory, kind, target, { recovery = false } = {}) {
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const file = path.join(directory, "update.lock");
	const state = readUpdateStatus(directory);
	if (state.needsRecovery && !recovery) throw new Error(`上次更新需要恢复；快照：${state.backup || "请检查 update-state.json"}`);
	const lock = { id: randomBytes(12).toString("hex"), kind, target, owner: processIdentity(), startedAt: Date.now() };
	acquireFileLock(file, lock);
	// The previous owner may have died while this contender was acquiring a
	// stale lock. Recheck durable recovery requirements before authorizing writes.
	if (!recovery && readUpdateStatus(directory).needsRecovery) {
		releaseFileLock(file, lock);
		throw new Error("上次更新需要恢复，请运行 node scripts/recover-update.mjs");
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

/** 清理 `jobs/` 下过期任务目录，避免每次更新留下一个 runtime 副本。
 *  只删「最近 keep 个之外」或超过 maxAge 的目录；调用方用 exclude 保护当前任务。 */
export function pruneJobDirectories(directory, { keep = 10, maxAgeMs = 7 * 24 * 60 * 60 * 1000, now = Date.now(), exclude = [] } = {}) {
	const jobs = path.join(directory, "jobs");
	let names;
	try {
		names = fs.readdirSync(jobs, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	} catch {
		return 0;
	}
	const skip = new Set(exclude);
	const dated = [];
	for (const name of names) {
		if (skip.has(name)) continue;
		// Failure diagnostics live inside the job directory; never prune them even
		// when the runtime copy itself is old.
		try { if (fs.existsSync(path.join(jobs, name, "failure.json"))) continue; } catch { continue; }
		try { dated.push({ name, mtime: fs.statSync(path.join(jobs, name)).mtimeMs }); } catch {}
	}
	dated.sort((a, b) => b.mtime - a.mtime);
	let removed = 0;
	for (const [index, entry] of dated.entries()) {
		if (index < keep && now - entry.mtime < maxAgeMs) continue;
		try { fs.rmSync(path.join(jobs, entry.name), { recursive: true, force: true }); removed += 1; } catch {}
	}
	return removed;
}
