import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { sleep, readJson, writeJsonAtomic } from "./update-state.mjs";

let systemdRunCache;
export function systemdRunForHost() {
	if (systemdRunCache !== undefined) return systemdRunCache;
	if (process.platform !== "linux") { systemdRunCache = null; return null; }
	// XDG_RUNTIME_DIR 不能单独作为 systemd 信号：elogind/非 systemd 发行版、
	// 容器和手工 export 都会设置它，但没有 user manager，systemd-run 必然失败。
	let managed = Boolean(process.env.INVOCATION_ID || process.env.SYSTEMD_EXEC_PID);
	try { managed ||= /\.service(?:\/|$)/m.test(fs.readFileSync("/proc/self/cgroup", "utf8")); } catch {}
	if (!managed) { systemdRunCache = null; return null; }
	let candidate = null;
	for (const file of ["/usr/bin/systemd-run", "/bin/systemd-run"]) {
		try { fs.accessSync(file, fs.constants.X_OK); candidate = file; break; } catch {}
	}
	// 没有 systemd-run / 没有可用的 user manager 时返回 null，让 launchBackground
	// 走已实现的 detached 分支，而不是让整个更新接口 500。
	if (candidate === null) { systemdRunCache = null; return null; }
	try {
		const probe = spawnSync(candidate, ["--user", "--scope", "--quiet", "--collect", "true"], { timeout: 3000, windowsHide: true });
		if (probe.status !== 0) { systemdRunCache = null; return null; }
	} catch {
		systemdRunCache = null;
		return null;
	}
	systemdRunCache = candidate;
	return candidate;
}

/** Confirm both dispatcher success and the launched program's ready record. */
export async function launchBackground(script, args, {
	directory, env = process.env, readyFile, systemdRun = systemdRunForHost(), timeoutMs = 15000, spawnImpl = spawn,
	fallbackOnFailure = false
}) {
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const token = randomBytes(10).toString("hex");
	const payload = path.join(directory, `launch-${token}.json`);
	writeJsonAtomic(payload, { env, script, args });
	const bootstrap = fileURLToPath(new URL("./background-entry.mjs", import.meta.url));
	const command = systemdRun || process.execPath;
	const argv = systemdRun
		? ["--user", "--collect", "--quiet", `--unit=dsh-about-${token}`, "--property=Type=exec", process.execPath, bootstrap, payload]
		: [bootstrap, payload];
	let child;
	let error = null;
	let exitCode;
	let output = "";
	let timedOut = false;
	try {
		child = spawnImpl(command, argv, { detached: !systemdRun, windowsHide: true, stdio: ["ignore", "ignore", "pipe"], env: process.env });
		child.once("error", (cause) => { error = cause; });
		child.once("close", (code) => { exitCode = code; });
		child.stderr?.on("data", (chunk) => { output = (output + String(chunk)).slice(-1000); });
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (error) throw error;
			if (exitCode !== undefined && (systemdRun ? exitCode !== 0 : true)) throw new Error(`后台任务派发失败（exit=${exitCode}）${output}`);
			const ready = readJson(readyFile);
			if (ready?.ready === true && (!systemdRun || exitCode === 0)) {
				child.stderr?.destroy(); child.unref();
				return ready;
			}
			await sleep(40);
		}
		timedOut = true;
		// The unit may already be starting even though it has not produced a ready
		// record yet. Stop it before reporting failure so a late worker can never
		// race a retry against the same installation tree.
		if (systemdRun && spawnImpl === spawn) {
			try {
				spawnSync("systemctl", ["--user", "stop", `dsh-about-${token}.service`], {
					stdio: "ignore", timeout: 5000, windowsHide: true
				});
			} catch { /* Best effort: the ready-file timeout still fails closed. */ }
		}
		throw new Error(`后台任务启动确认超时${output}`);
	} catch (cause) {
		// Deleting the unconsumed payload cancels a delayed launch before mutation.
		fs.rmSync(payload, { force: true });
		child?.stderr?.destroy(); child?.unref();
		// systemd 探测通过但派发失败（用户 manager 在探测后退出、bus 拥堵等）
		// 时回退 detached 分支，别让整个更新接口因为隔离机制不可用而失败。
		// A ready timeout means the first dispatch may already be running. Never
		// launch a second worker in that case; only immediate dispatch failures
		// (spawn error / non-zero systemd-run exit) are safe to fall back from.
		if (systemdRun && fallbackOnFailure && !timedOut) {
			const fallbackEnv = env && typeof env === "object" && Object.hasOwn(env, "DSH_WATCH_IN_TRANSIENT")
				? { ...env, DSH_WATCH_IN_TRANSIENT: "0" }
				: env;
			return launchBackground(script, args, { directory, env: fallbackEnv, readyFile, systemdRun: null, timeoutMs, spawnImpl });
		}
		throw cause;
	}
}
