import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function waitUntilStopped(pid, duration) {
	const deadline = Date.now() + duration;
	do {
		if (!processGroupAlive(pid)) return true;
		await sleep(40);
	} while (Date.now() < deadline);
	return !processGroupAlive(pid);
}

export function transientUnitStopped(unit, systemctl = "systemctl") {
	const result = spawnSync(systemctl, ["--user", "show", "--property=ActiveState", "--property=LoadState", `${unit}.service`], { encoding: "utf8", timeout: 4000, windowsHide: true });
	const output = result.stdout || "";
	return /^(?:ActiveState=(?:inactive|failed)|LoadState=not-found)$/m.test(output);
}

async function stopTransientUnit(unit, timeoutMs, systemctl) {
	const stop = spawnSync(systemctl, ["--user", "stop", `${unit}.service`], { encoding: "utf8", timeout: timeoutMs, windowsHide: true });
	// A collected unit may already be gone; a bus error never counts as stopped.
	if (stop.error) return false;
	return transientUnitStopped(unit, systemctl);
}

async function terminatePosixTree(child, graceMs, killWaitMs) {
	if (!child.pid) return true;
	try { process.kill(-child.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") return false; }
	if (await waitUntilStopped(child.pid, graceMs)) return true;
	try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") return false; }
	return waitUntilStopped(child.pid, killWaitMs);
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
		startupTimeoutMs = 30000, onSpawn, outputLimit = 4000, waitForReady,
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
	env = process.env, cwd, shell = false, timeoutMs = 300000, graceMs = 2500, killWaitMs = 10000, startupTimeoutMs = 30000, onSpawn,
	unit, systemctl = "systemctl", stopUnit = stopTransientUnit, outputLimit = 4000, waitForReady
} = {}) {
	if (process.platform === "win32") {
		return runWindowsCommand(command, args, { env, cwd, shell, timeoutMs, killWaitMs, startupTimeoutMs, onSpawn, unit, systemctl, stopUnit, outputLimit, waitForReady });
	}

	let child;
	try {
		child = spawn(command, args, { env, cwd, shell, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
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
		const stopped = await terminatePosixTree(child, graceMs, killWaitMs) && unitStopped;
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
		const launcherStopped = !child.pid || !processGroupAlive(child.pid) || await terminatePosixTree(child, graceMs, killWaitMs);
		const stopped = unitStopped && launcherStopped;
		return { ok: !waitForReady && first.code === 0 && stopped, code: first.code, timedOut: false, stopped, out, stdout, stderr };
	}
	const unitStopped = await confirmUnitStopped();
	const launcherStopped = await terminatePosixTree(child, graceMs, killWaitMs);
	const stopped = unitStopped && launcherStopped;
	// close also drains stdout/stderr; bound the wait if an escaped child holds a pipe.
	let drainTimer;
	await Promise.race([closed, new Promise((resolve) => { drainTimer = setTimeout(resolve, killWaitMs); })]);
	clearTimeout(drainTimer);
	child.stdout?.destroy(); child.stderr?.destroy(); child.unref();
	return { ok: first?.ready === true && stopped, code: null, timedOut: first === null, stopped, out, stdout, stderr };
}
