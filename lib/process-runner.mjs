import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 传递给每次 runCommand 子进程树的唯一标记：子进程、被 setsid 的后代都会继承。
// 停止时用它在 /proc（Linux）或 ps（macOS）中找回脱离进程组的写入者，避免把
// “进程组已经空了”误判为“没有进程在写”。多个嵌套 runCommand 用逗号叠加。
const TREE_TOKEN_ENV = "DSH_ABOUT_PROCESS_TREE_TOKEN";

function withTreeToken(env, token) {
	const previous = env[TREE_TOKEN_ENV];
	const value = typeof previous === "string" && previous !== "" ? `${previous},${token}` : token;
	return { ...env, [TREE_TOKEN_ENV]: value };
}

function readLinuxProc(pidNum) {
	try {
		const raw = fs.readFileSync(`/proc/${pidNum}/stat`, "utf8");
		const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/);
		return {
			pid: Number(pidNum),
			state: fields[0],
			ppid: Number(fields[1]),
			pgrp: Number(fields[2]),
			starttime: fields[19] ?? null
		};
	} catch {
		return null;
	}
}

function linuxProcessHasToken(pidNum, token) {
	try {
		const raw = fs.readFileSync(`/proc/${pidNum}/environ`, "utf8");
		for (const entry of raw.split("\0")) {
			const separator = entry.indexOf("=");
			if (separator < 0 || entry.slice(0, separator) !== TREE_TOKEN_ENV) continue;
			if (entry.slice(separator + 1).split(",").includes(token)) return true;
		}
	} catch { /* 已退出或无权读取：由进程组/父子关系兜底 */ }
	return false;
}

function linuxTrackedProcesses(token, rootPid) {
	let entries;
	try { entries = fs.readdirSync("/proc"); } catch { return { ok: false, processes: [] }; }
	const records = new Map();
	for (const entry of entries) {
		if (!/^\d+$/.test(entry)) continue;
		const info = readLinuxProc(entry);
		if (!info || info.state === "Z" || info.state === "X") continue;
		records.set(info.pid, info);
	}
	const selected = new Set();
	for (const info of records.values()) {
		if (info.pid === rootPid || linuxProcessHasToken(info.pid, token)) selected.add(info.pid);
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (const info of records.values()) {
			if (!selected.has(info.pid) && selected.has(info.ppid)) {
				selected.add(info.pid);
				changed = true;
			}
		}
	}
	selected.delete(process.pid);
	selected.delete(1);
	return {
		ok: true,
		processes: [...selected].map((pid) => ({ pid, fingerprint: records.get(pid)?.starttime ?? null }))
	};
}

function psTrackedProcesses(token, rootPid) {
	// macOS 上 `ps -E` 与 `ps eww` 在不同版本/配置下表现不同，二者都尝试并取并集；
	// -E/-ww 让 ps 在命令行后带出环境（同用户进程），用于找回脱离进程组的后代。
	const variants = process.platform === "darwin"
		? [
			["-E", "-ww", "-axo", "pid=,ppid=,stat=,pgid=,command="],
			["eww", "-axo", "pid=,ppid=,stat=,pgid=,command="]
		]
		: [["eww", "-axo", "pid=,ppid=,stat=,pgid=,command="]];
	const records = new Map();
	const selected = new Set();
	let succeeded = false;
	for (const args of variants) {
		const result = spawnSync("ps", args, { encoding: "utf8", timeout: 5000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
		if (result.error || result.status !== 0) continue;
		succeeded = true;
		for (const line of String(result.stdout || "").split(/\r?\n/)) {
			const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(line);
			if (match === null) continue;
			const pid = Number(match[1]);
			const ppid = Number(match[2]);
			const state = match[3];
			if (/^[ZX]/.test(state)) continue;
			records.set(pid, { pid, ppid });
			const envMatch = /(?:^|\s)DSH_ABOUT_PROCESS_TREE_TOKEN=([^\s]+)/.exec(match[5]);
			if (pid === rootPid || (envMatch !== null && envMatch[1].split(",").includes(token))) selected.add(pid);
		}
	}
	if (!succeeded) return { ok: false, processes: [] };
	let changed = true;
	while (changed) {
		changed = false;
		for (const record of records.values()) {
			if (!selected.has(record.pid) && selected.has(record.ppid)) {
				selected.add(record.pid);
				changed = true;
			}
		}
	}
	selected.delete(process.pid);
	selected.delete(1);
	return { ok: true, processes: [...selected].map((pid) => ({ pid, fingerprint: null })) };
}

/** 找回本次 runCommand 进程树里的存活成员。返回 ok=false 表示无法枚举，
 * 调用方必须保守地认为仍有写入者，不能继续删除快照/回滚。 */
function trackedProcesses(token, rootPid) {
	if (typeof token !== "string" || token === "") return { ok: true, processes: [] };
	if (process.platform === "linux") return linuxTrackedProcesses(token, rootPid);
	if (process.platform === "win32") return { ok: true, processes: [] };
	return psTrackedProcesses(token, rootPid);
}

function processIdentityMatches(proc) {
	if (proc.fingerprint === null || proc.fingerprint === undefined) return true;
	const info = readLinuxProc(proc.pid);
	return info !== null && info.starttime === proc.fingerprint;
}

async function treeStatus(rootPid, token) {
	const groupAlive = rootPid ? processGroupAlive(rootPid) : false;
	const tracked = trackedProcesses(token, rootPid);
	if (!tracked.ok) return { ok: false, alive: true, tracked };
	return { ok: true, alive: Boolean(groupAlive || tracked.processes.length > 0), groupAlive, tracked };
}

// Ignore zombies: they can no longer write, but kill(-pgid, 0) still finds them.
export function processGroupAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	if (process.platform === "linux") {
		try {
			for (const entry of fs.readdirSync("/proc")) {
				if (!/^\d+$/.test(entry)) continue;
				let raw;
				try { raw = fs.readFileSync(`/proc/${entry}/stat`, "utf8"); } catch { continue; }
				const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
				if (Number(fields[2]) === pid && fields[0] !== "Z" && fields[0] !== "X") return true;
			}
			return false;
		} catch { /* Other POSIX systems use the process-group probe. */ }
	}
	try { process.kill(-pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}

async function waitUntilStopped(pid, duration, token) {
	const deadline = Date.now() + duration;
	do {
		const status = await treeStatus(pid, token);
		if (!status.ok) return false;
		if (!status.alive) return true;
		await sleep(40);
	} while (Date.now() < deadline);
	const finalStatus = await treeStatus(pid, token);
	return finalStatus.ok && !finalStatus.alive;
}

export function transientUnitStopped(unit, systemctl = "systemctl", timeoutMs = 5000) {
	const result = spawnSync(systemctl, ["--user", "show", "--property=ActiveState", "--property=LoadState", `${unit}.service`], { encoding: "utf8", timeout: timeoutMs, windowsHide: true });
	if (result.error) return false;
	const output = result.stdout || "";
	return /^(?:ActiveState=(?:inactive|failed)|LoadState=not-found)$/m.test(output);
}

async function stopTransientUnit(unit, timeoutMs, systemctl) {
	const stop = spawnSync(systemctl, ["--user", "stop", `${unit}.service`], { encoding: "utf8", timeout: timeoutMs, windowsHide: true });
	// A collected unit may already be gone; a bus error never counts as stopped.
	if (stop.error) return false;
	return transientUnitStopped(unit, systemctl, timeoutMs);
}

async function terminatePosixTree(child, graceMs, killWaitMs, token) {
	if (!child.pid) return true;
	const rootPid = child.pid;
	const initial = await treeStatus(rootPid, token);
	if (initial.ok && !initial.alive) return true;
	const signalTree = (signal) => {
		let confirmed = true;
		// 先按进程组终止；脱离进程组的后代由 token 扫描逐个补杀。
		if (processGroupAlive(rootPid)) {
			try { process.kill(-rootPid, signal); }
			catch (error) { if (error.code !== "ESRCH") confirmed = false; }
		}
		const tracked = trackedProcesses(token, rootPid);
		if (!tracked.ok) confirmed = false;
		for (const proc of tracked.processes) {
			if (proc.pid === process.pid) continue;
			if (!processIdentityMatches(proc)) continue;
			try { process.kill(proc.pid, signal); }
			catch (error) { if (error.code !== "ESRCH") confirmed = false; }
		}
		return confirmed;
	};
	let confirmed = signalTree("SIGTERM");
	if (await waitUntilStopped(rootPid, graceMs, token)) return confirmed;
	confirmed = signalTree("SIGKILL");
	const stopped = await waitUntilStopped(rootPid, killWaitMs, token);
	// 只要有一次非 ESRCH 的信号失败（例如 EPERM），即使进程列表暂时看起来空了，
	// 也不能声称写入者已全部停止；保留快照并阻止回滚更安全。
	return confirmed && stopped;
}

function deferred() {
	let resolve;
	const promise = new Promise((done) => { resolve = done; });
	return { promise, resolve };
}

function withTimeout(promise, timeoutMs, value = null) {
	let timer;
	return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve(value), timeoutMs); })])
		.finally(() => clearTimeout(timer));
}

function markerFilter(prefix, emitText, onMarker) {
	let pending = "";
	return {
		push(chunk) {
			pending += chunk;
			for (;;) {
				const start = pending.indexOf(prefix);
				if (start < 0) {
					let keep = Math.min(prefix.length - 1, pending.length);
					while (keep > 0 && !pending.endsWith(prefix.slice(0, keep))) keep--;
					const count = pending.length - keep;
					if (count) emitText(pending.slice(0, count));
					pending = pending.slice(count);
					return;
				}
				if (start > 0) emitText(pending.slice(0, start));
				pending = pending.slice(start);
				const end = pending.indexOf("\x1f", prefix.length);
				if (end < 0) return;
				const payload = pending.slice(prefix.length, end);
				pending = pending.slice(end + 1);
				if (pending.startsWith("\r\n")) pending = pending.slice(2);
				else if (pending.startsWith("\n")) pending = pending.slice(1);
				onMarker(payload);
			}
		},
		flush() { if (pending) emitText(pending); pending = ""; }
	};
}

function runWindowsCommand(command, args, options) {
	const {
		env = process.env, cwd, shell = false, timeoutMs = 300000, killWaitMs = 10000,
		// 60s：CI 满载的 Windows 机上首次拉起 PowerShell Job Object helper 偶发超过 30s。
		startupTimeoutMs = 60000, onSpawn, outputLimit = 4000, waitForReady,
		unit, systemctl = "systemctl", stopUnit = stopTransientUnit
	} = options;
	if (shell) return Promise.resolve({ ok: false, code: null, timedOut: false, stopped: true, out: "runCommand shell:true is not supported on Windows; pass an executable and argv" });
	if (typeof command !== "string" || !command || command.includes("\0") || !Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
		return Promise.resolve({ ok: false, code: null, timedOut: false, stopped: true, out: "Invalid Windows command or argv" });
	}

	const token = randomBytes(16).toString("hex");
	const readyPrefix = `\x1eDSH_READY:${token}:`;
	const stoppedPrefix = `\x1eDSH_STOPPED:${token}:`;
	const helper = fileURLToPath(new URL("./windows-job-runner.ps1", import.meta.url));
	const powershellRoot = env.SystemRoot || env.WINDIR || process.env.SystemRoot || process.env.WINDIR;
	const powershell = powershellRoot
		? path.join(powershellRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
		: "powershell.exe";
	try { fs.accessSync(helper, fs.constants.R_OK); }
	catch (error) { return Promise.resolve({ ok: false, code: null, timedOut: false, stopped: true, out: `Windows process helper is unavailable: ${error.message}` }); }
	const ready = deferred();
	const stopped = deferred();
	const closed = deferred();
	let child;
	let stdout = "";
	let stderr = "";
	let out = "";
	let launchError = null;
	let readyInfo = null;
	let stopInfo = null;
	let commandTimer;
	const append = (stream, text) => {
		if (!text) return;
		if (stream === "stdout") stdout = (stdout + text).slice(-outputLimit);
		else stderr = (stderr + text).slice(-outputLimit);
		out = (out + text).slice(-outputLimit);
	};

	try {
		child = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper], {
			env, cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"]
		});
	} catch (error) {
		return Promise.resolve({ ok: false, code: null, timedOut: false, stopped: true, out: error.message });
	}
	child.stdout?.setEncoding("utf8");
	child.stderr?.setEncoding("utf8");
	child.stdin?.on("error", (error) => { launchError ||= error; });
	const stdoutFilter = markerFilter(readyPrefix, (text) => append("stdout", text), (payload) => {
		const pid = Number(payload);
		if (Number.isSafeInteger(pid) && pid > 0 && !readyInfo) {
			readyInfo = { pid };
			ready.resolve(readyInfo);
		}
	});
	const stderrFilter = markerFilter(stoppedPrefix, (text) => append("stderr", text), (payload) => {
		const match = /^(-?\d+):([01])$/.exec(payload);
		if (match && !stopInfo) {
			stopInfo = { code: Number(match[1]), cancelled: match[2] === "1" };
			stopped.resolve(stopInfo);
		}
	});
	child.stdout?.on("data", (text) => stdoutFilter.push(text));
	child.stderr?.on("data", (text) => stderrFilter.push(text));
	child.once("error", (error) => { launchError = error; ready.resolve(null); closed.resolve({ code: null }); });
	child.once("close", (code) => {
		stdoutFilter.flush(); stderrFilter.flush();
		ready.resolve(null);
		closed.resolve({ code });
	});

	const writeControl = (line) => {
		try {
			if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return false;
			child.stdin.write(`${line}\n`);
			return true;
		} catch { return false; }
	};
	const requestCancellation = () => writeControl("CANCEL");
	const closeControl = () => { try { child.stdin?.end(); } catch {} };
	const stopUnitConfirmed = async () => {
		if (!unit) return true;
		try { return await stopUnit(unit, killWaitMs, systemctl); } catch { return false; }
	};
	const finishAfterCancel = async (timedOut, failureText = "") => {
		const unitStopped = await stopUnitConfirmed();
		const cancelSent = requestCancellation();
		if (!cancelSent) {
			try { child.kill(); } catch {}
		}
		const first = await withTimeout(Promise.race([
			stopped.promise.then((value) => ({ kind: "stopped", value })),
			closed.promise.then((value) => ({ kind: "closed", value }))
		]), killWaitMs, { kind: "wait-timeout" });
		let stoppedOk = Boolean(stopInfo && unitStopped);
		if (!stoppedOk) {
			try { child.kill(); } catch {}
			await withTimeout(closed.promise, Math.min(2000, Math.max(100, killWaitMs)), null);
		}
		closeControl();
		const commandCode = stopInfo && stopInfo.code >= 0 ? stopInfo.code : null;
		const errorText = [failureText, first?.kind === "wait-timeout" ? "Windows Job Object stop confirmation timed out" : ""].filter(Boolean).join("\n");
		if (errorText) append("stderr", `${errorText}\n`);
		return {
			ok: false, code: commandCode, timedOut, stopped: stoppedOk,
			out, stdout, stderr, ...(launchError ? { error: launchError.message } : {})
		};
	};

	const request = JSON.stringify({ command, args: args.map((arg) => String(arg)), readyToken: token, stoppedToken: token });
	try { child.stdin.write(`${request}\n`); }
	catch (error) {
		try { child.kill(); } catch {}
		return closed.promise.then(() => ({ ok: false, code: null, timedOut: false, stopped: false, out: error.message, stdout, stderr }));
	}

	return (async () => {
		const startup = await withTimeout(Promise.race([
			ready.promise.then((value) => ({ kind: "ready", value })),
			closed.promise.then((value) => ({ kind: "closed", value }))
		]), startupTimeoutMs, { kind: "startup-timeout" });
		if (startup.kind !== "ready" || !startup.value) {
			closeControl();
			if (startup.kind === "startup-timeout") {
				try { child.kill(); } catch {}
				await withTimeout(closed.promise, Math.min(2000, Math.max(100, killWaitMs)), null);
				return { ok: false, code: null, timedOut: false, stopped: false, out: (out + "Windows Job Object helper startup timed out").slice(-outputLimit), stdout, stderr, ...(launchError ? { error: launchError.message } : {}) };
			}
			return {
				ok: false, code: null, timedOut: false, stopped: Boolean(launchError), out, stdout, stderr,
				...(launchError ? { error: launchError.message } : { error: "Windows Job Object helper exited before confirming command startup" })
			};
		}

		try { onSpawn?.(startup.value.pid); }
		catch (error) { return finishAfterCancel(false, error.message); }
		if (!writeControl("START")) return finishAfterCancel(false, "Unable to start Windows command helper");

		const controller = waitForReady ? new AbortController() : null;
		const commandReady = waitForReady
			? Promise.resolve().then(() => waitForReady(() => stdout, controller.signal))
				.then(() => ({ kind: "ready" }), (error) => {
					if (!controller.signal.aborted) append("stderr", `${error?.message || error}\n`);
					return { kind: "ready-failed", error };
				})
			: null;
		const commandTimeout = new Promise((resolve) => {
			commandTimer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
		});
		const outcome = await Promise.race([
			closed.promise.then((value) => ({ kind: "closed", value })),
			commandTimeout,
			...(commandReady ? [commandReady] : [])
		]);
		clearTimeout(commandTimer);
		controller?.abort();

		if (outcome.kind === "timeout") return finishAfterCancel(true);
		if (outcome.kind === "ready" || outcome.kind === "ready-failed") {
			const unitStopped = await stopUnitConfirmed();
			const cancelSent = requestCancellation();
			if (!cancelSent) { try { child.kill(); } catch {} }
			const cleanup = await withTimeout(Promise.race([
				stopped.promise.then((value) => ({ kind: "stopped", value })),
				closed.promise.then((value) => ({ kind: "closed", value }))
			]), killWaitMs, { kind: "wait-timeout" });
			const stoppedOk = Boolean(stopInfo && unitStopped);
			if (!stoppedOk) {
				try { child.kill(); } catch {}
				await withTimeout(closed.promise, Math.min(2000, Math.max(100, killWaitMs)), null);
			}
			closeControl();
			return {
				ok: outcome.kind === "ready" && stoppedOk, code: null, timedOut: false, stopped: stoppedOk,
				out, stdout, stderr,
				...(!stoppedOk && cleanup?.kind === "wait-timeout" ? { error: "Windows Job Object stop confirmation timed out" } : {})
			};
		}

		// Normal command completion is only trusted when the helper reports that the
		// Job Object has no active processes. A missing marker is a failed closeout.
		closeControl();
		const helperClosed = await withTimeout(closed.promise, killWaitMs, null);
		const unitStopped = !unit || transientUnitStopped(unit, systemctl) || await stopUnitConfirmed();
		const stoppedOk = Boolean(helperClosed && stopInfo && !stopInfo.cancelled && unitStopped);
		const commandCode = stopInfo && !stopInfo.cancelled ? stopInfo.code : null;
		return {
			ok: !waitForReady && commandCode === 0 && stoppedOk, code: commandCode, timedOut: false, stopped: stoppedOk,
			out, stdout, stderr,
			...(!stoppedOk && !launchError ? { error: "Windows Job Object stop was not confirmed" } : {}),
			...(launchError ? { error: launchError.message } : {})
		};
	})();
}

/** A timeout finishes only after the writer process tree is stopped. Callers must
 * retain their snapshot and refuse rollback when stopped is false. */
export async function runCommand(command, args, {
	env = process.env, cwd, shell = false, timeoutMs = 300000, graceMs = 2500, killWaitMs = 10000, startupTimeoutMs = 60000, onSpawn,
	unit, systemctl = "systemctl", stopUnit = stopTransientUnit, outputLimit = 4000, waitForReady
} = {}) {
	// Electron 宿主里 process.execPath 是 GUI 可执行文件；CLI 子进程必须显式带上
	// ELECTRON_RUN_AS_NODE，否则会再启动一个桌面窗口而不是运行 Node/dsh CLI。
	const runtimeEnv = typeof process.versions.electron === "string" && process.versions.electron !== ""
		? { ...env, ELECTRON_RUN_AS_NODE: "1" }
		: env;
	if (process.platform === "win32") {
		return runWindowsCommand(command, args, { env: runtimeEnv, cwd, shell, timeoutMs, killWaitMs, startupTimeoutMs, onSpawn, unit, systemctl, stopUnit, outputLimit, waitForReady });
	}

	const treeToken = randomBytes(12).toString("hex");
	const childEnv = withTreeToken(runtimeEnv, treeToken);
	let child;
	try {
		// 不把 token 暴露给调用者；仅通过环境传给子进程树，供停止时找回 setsid 后代。
		child = spawn(command, args, { env: childEnv, cwd, shell, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
	} catch (error) {
		return { ok: false, code: null, timedOut: false, stopped: true, out: error.message };
	}
	let out = "";
	let stdout = "";
	let stderr = "";
	const append = (data) => { out = (out + String(data)).slice(-outputLimit); };
	child.stdout?.on("data", (data) => { stdout = (stdout + String(data)).slice(-outputLimit); append(data); });
	child.stderr?.on("data", (data) => { stderr = (stderr + String(data)).slice(-outputLimit); append(data); });
	const closed = new Promise((resolve) => {
		child.once("error", (error) => { append(error.message); resolve({ code: null }); });
		child.once("close", (code) => resolve({ code }));
	});
	const confirmUnitStopped = async () => {
		if (!unit) return true;
		try { return await stopUnit(unit, killWaitMs, systemctl); } catch { return false; }
	};
	try { if (child.pid) onSpawn?.(child.pid); }
	catch (error) {
		const unitStopped = await confirmUnitStopped();
		const stopped = await terminatePosixTree(child, graceMs, killWaitMs, treeToken) && unitStopped;
		child.stdout?.destroy(); child.stderr?.destroy(); child.unref();
		return { ok: false, code: null, stopped, timedOut: false, out: error.message };
	}
	const controller = waitForReady ? new AbortController() : null;
	const ready = waitForReady ? Promise.resolve().then(() => waitForReady(() => stdout, controller.signal))
		.then(() => ({ ready: true }), (error) => {
			if (!controller.signal.aborted) append(error.message);
			return { ready: false };
		}) : null;
	let timer;
	const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
	const first = await Promise.race(ready ? [closed, timeout, ready] : [closed, timeout]);
	clearTimeout(timer);
	controller?.abort();
	if (first !== null && !("ready" in first)) {
		const unitStopped = !unit || transientUnitStopped(unit, systemctl) || await confirmUnitStopped();
		// 不能因为进程组已经消失就跳过：setsid 后代脱离了进程组，仍可能持有并继续
		// 写文件；terminatePosixTree 会用环境 token + /proc（或 ps）补杀并确认。
		const launcherStopped = !child.pid || await terminatePosixTree(child, graceMs, killWaitMs, treeToken);
		const stopped = unitStopped && launcherStopped;
		return { ok: !waitForReady && first.code === 0 && stopped, code: first.code, timedOut: false, stopped, out, stdout, stderr };
	}
	const unitStopped = await confirmUnitStopped();
	const launcherStopped = await terminatePosixTree(child, graceMs, killWaitMs, treeToken);
	const stopped = unitStopped && launcherStopped;
	// close also drains stdout/stderr; bound the wait if an escaped child holds a pipe.
	let drainTimer;
	await Promise.race([closed, new Promise((resolve) => { drainTimer = setTimeout(resolve, killWaitMs); })]);
	clearTimeout(drainTimer);
	child.stdout?.destroy(); child.stderr?.destroy(); child.unref();
	return { ok: first?.ready === true && stopped, code: null, timedOut: first === null, stopped, out, stdout, stderr };
}
