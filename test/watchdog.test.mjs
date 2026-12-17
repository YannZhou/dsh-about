import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import {
	rawCommandArgv, spawnRawDetached, tryOnceLock, lockGuardCommand, LOCK_GUARD_UNAVAILABLE,
	parseLockMarker, parseWatchdogArgs, probeDshHttp, deriveSystemdUnitFromCgroup, detectInTransientUnit
} from "../bin/dsh-watchdog.mjs";

const moduleUrl = new URL("../bin/dsh-watchdog.mjs", import.meta.url).href;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runChild(source, args = []) {
	const child = spawn(process.execPath, ["--input-type=module", "-e", source, ...args], { stdio: ["pipe", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => { stdout += chunk; });
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	return { child, output: () => ({ stdout, stderr }) };
}

async function waitFor(predicate, timeout = 8000) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await sleep(20);
	}
	throw new Error("timed out waiting for child process");
}

test("legacy raw command uses platform-specific shell while argv stays shell-free", () => {
	assert.deepEqual(rawCommandArgv(null, "echo hi", "linux"), ["/bin/sh", "-c", "echo hi"]);
	assert.deepEqual(rawCommandArgv(null, "echo hi", "darwin"), ["/bin/sh", "-c", "echo hi"]);
	assert.deepEqual(rawCommandArgv(null, "echo hi", "win32", "C:\\Windows\\System32\\cmd.exe"), ["C:\\Windows\\System32\\cmd.exe", "/d", "/s", "/c", "echo hi"]);
	const raw = ["C:\\Program Files\\node.exe", "web", "--no-open"];
	assert.equal(rawCommandArgv(raw, "ignored", "win32"), raw);
	assert.equal(rawCommandArgv(null, "", "win32"), null);
});

test("Windows kernel mutex command uses a named Mutex and no POSIX shell", () => {
	const guard = lockGuardCommand("C:\\Users\\test\\.dsh\\.watchdog.lock", "win32");
	assert.match(guard.command, /(?:^|[\\/])powershell\.exe$/i, "use the absolute PowerShell path when SystemRoot is known");
	assert(guard.args.includes("-Command"));
	assert.match(guard.args.at(-1), /System\.Threading\.Mutex/);
	assert.doesNotMatch(guard.args.join(" "), /\/bin\/sh|flock|lockf/);
});

test("detached raw spawn reports asynchronous spawn errors as failure", async () => {
	const logs = [];
	const spawnImpl = () => {
		const child = new EventEmitter();
		child.unref = () => {};
		queueMicrotask(() => child.emit("error", Object.assign(new Error("not found"), { code: "ENOENT" })));
		return child;
	};
	assert.equal(await spawnRawDetached({ rawArgv: ["missing-command"], spawnImpl, logFn: (...args) => logs.push(args) }), false);
	assert.equal(logs.length, 1);
});

test("detached raw spawn acknowledges only after spawn and keeps detached settings", async () => {
	let captured;
	const spawnImpl = (command, args, options) => {
		captured = { command, args, options };
		const child = new EventEmitter(); child.unref = () => {};
		queueMicrotask(() => child.emit("spawn"));
		return child;
	};
	assert.equal(await spawnRawDetached({ rawCommand: "echo hi", rawArgv: null, platform: "win32", cwd: "C:\\dsh", env: { ComSpec: "cmd.exe" }, spawnImpl, logFn() {} }), true);
	assert.equal(captured.command, "cmd.exe");
	assert.deepEqual(captured.args, ["/d", "/s", "/c", "echo hi"]);
	assert.equal(captured.options.detached, true);
	assert.equal(captured.options.windowsHide, true);
});

test("concurrent once callers serialize stale marker reclamation with a kernel lock", async (t) => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-watchdog-lock-test-"));
	const lockFile = path.join(base, ".dsh-watchdog-once.lock");
	const stale = 2147483647;
	fs.writeFileSync(lockFile, String(stale));
	fs.utimesSync(lockFile, new Date(0), new Date(0));
	const children = [];
	t.after(async () => {
		for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
		await Promise.all(children.map((child) => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, "close")));
		fs.rmSync(base, { recursive: true, force: true });
	});

	const runner = `import { tryOnceLock } from ${JSON.stringify(moduleUrl)}; const lockFile=process.argv[1]; const hold=process.argv[2]; const release=await tryOnceLock({lockFile,pidValue:process.pid}); console.log(release?'ACQUIRED':'BUSY'); if(release){ if(hold==='1'){ process.stdin.resume(); process.stdin.once('data',()=>{release();process.exit(0)}); } else release(); }`;
	// 两个调用方都必须一直持锁到被显式释放：若"短命"调用方（取得锁后立即释放）
	// 抢到守卫锁，它会在另一个调用方尝试前释放标记，另一个随后也能合法取得锁，
	// 两边都输出 ACQUIRED（顺序成立而非并发），本用例断言的并发互斥便不成立。
	const first = runChild(runner, [lockFile, "1"]);
	const second = runChild(runner, [lockFile, "1"]);
	children.push(first.child, second.child);
	try {
		await waitFor(() => first.output().stdout.includes("ACQUIRED") || second.output().stdout.includes("ACQUIRED"));
		await waitFor(() => (first.output().stdout.includes("ACQUIRED") && second.output().stdout.includes("BUSY")) || (first.output().stdout.includes("BUSY") && second.output().stdout.includes("ACQUIRED")));
	} catch (error) {
		throw new Error(`${error.message}: first=${JSON.stringify(first.output())}, second=${JSON.stringify(second.output())}`);
	}
	const outcomes = [first.output().stdout.trim(), second.output().stdout.trim()];
	assert.equal(outcomes.filter((value) => value === "ACQUIRED").length, 1, JSON.stringify(outcomes));
	assert.equal(outcomes.filter((value) => value === "BUSY").length, 1, JSON.stringify(outcomes));
	const owner = outcomes[0] === "ACQUIRED" ? first : second;
	owner.child.stdin.end("release");
	await Promise.all([first.child, second.child].map((child) => child.exitCode !== null ? Promise.resolve() : once(child, "close")));
	assert.equal(fs.existsSync(lockFile), false, "marker is released after owner exits");
});

test("concurrent once callers cannot delete a replacement stale marker", async (t) => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-watchdog-stale-race-"));
	const lockFile = path.join(base, ".dsh-watchdog-once.lock");
	const stale = 2147483647;
	const rounds = 8;
	const children = [];
	t.after(async () => {
		for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
		await Promise.all(children.map((child) => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, "close")));
		fs.rmSync(base, { recursive: true, force: true });
	});
	const runner = `import { tryOnceLock } from ${JSON.stringify(moduleUrl)}; const lockFile=process.argv[1]; const release=await tryOnceLock({lockFile,pidValue:process.pid}); if(!release){console.log('BUSY');process.exit(0)} console.log('ACQUIRED'); process.stdin.resume(); process.stdin.once('data',()=>{release();process.exit(0)});`;
	for (let round = 0; round < rounds; round++) {
		fs.writeFileSync(lockFile, String(stale)); fs.utimesSync(lockFile, new Date(0), new Date(0));
		const contestants = Array.from({ length: 4 }, () => runChild(runner, [lockFile]));
		children.push(...contestants.map(({ child }) => child));
		await waitFor(() => contestants.some(({ output }) => output().stdout.includes("ACQUIRED")));
		await waitFor(() => contestants.filter(({ output }) => output().stdout.trim() === "BUSY").length === 3);
		const outcomes = contestants.map(({ output }) => output().stdout.trim());
		assert.equal(outcomes.filter((value) => value === "ACQUIRED").length, 1, `round ${round}: ${JSON.stringify(outcomes)}`);
		assert.equal(outcomes.filter((value) => value === "BUSY").length, 3, `round ${round}: ${JSON.stringify(outcomes)}`);
		contestants.find(({ output }) => output().stdout.trim() === "ACQUIRED").child.stdin.end("release");
		await Promise.all(contestants.map(({ child }) => child.exitCode !== null ? Promise.resolve() : once(child, "close")));
		assert.equal(fs.existsSync(lockFile), false, `round ${round}: marker should be removed by owner`);
	}
});

/* ───────────── 内核锁原语缺失（精简 POSIX 环境无 flock/lockf）───────────── */

test("missing kernel lock primitive degrades to the legacy PID marker on POSIX", async (t) => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-watchdog-no-primitive-"));
	const lockFile = path.join(base, ".dsh-watchdog-once.lock");
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const unavailable = async () => LOCK_GUARD_UNAVAILABLE;
	const release = await tryOnceLock({ lockFile, pidValue: process.pid, platform: "linux", acquireMutex: unavailable });
	assert.notEqual(release, null, "缺 flock 时回退旧标记逻辑，不能直接放弃拉起");
	const marker = parseLockMarker(fs.readFileSync(lockFile, "utf8"));
	assert.equal(marker.pid, process.pid);
	assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).owner.pid, process.pid, "marker keeps an owner field for the uninstall hook");
	if (process.platform === "linux") assert.match(marker.fingerprint ?? "", /^\d+$/, "new markers carry a PID start-time fingerprint");
	assert.equal(parseLockMarker(String(process.pid)).pid, process.pid, "旧纯数字 marker 仍可读取");
	release();
	assert.equal(fs.existsSync(lockFile), false, "回退路径同样要释放标记");
	// Windows 保持严格语义：原语缺失不猜测，直接放弃（沿用实机验证过的行为）。
	assert.equal(await tryOnceLock({ lockFile, pidValue: process.pid, platform: "win32", acquireMutex: unavailable }), null);
	assert.equal(fs.existsSync(lockFile), false);
});

test("watchdog once still acquires the marker when the lock helper is absent from PATH", { skip: process.platform === "win32" }, async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-watchdog-no-helper-"));
	const lockFile = path.join(base, ".dsh-watchdog-once.lock");
	try {
		const runner = `import { tryOnceLock } from ${JSON.stringify(moduleUrl)}; const release = await tryOnceLock({ lockFile: process.argv[1], pidValue: process.pid }); console.log(release ? 'ACQUIRED' : 'BUSY'); if (release) release();`;
		// 去掉 PATH 里的系统目录 → spawn flock/lockf 得到真实 ENOENT，走回退分支。
		const child = spawn(process.execPath, ["--input-type=module", "-e", runner, lockFile], {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, PATH: "/nonexistent-path-for-flock-probe" }
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => { stdout += chunk; });
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		const [code] = await once(child, "close");
		assert.equal(code, 0, stderr);
		assert.equal(stdout.trim(), "ACQUIRED", "缺 flock 时看护必须仍能拿到标记，而不是静默退出");
		assert.equal(fs.existsSync(lockFile), false, "child released the marker before exiting");
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("entry detection resolves symlinked paths so the CLI still runs", { skip: process.platform === "win32" }, async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-watchdog-entry-"));
	try {
		const link = path.join(base, "dsh-watchdog-linked.mjs");
		fs.symlinkSync(fileURLToPath(new URL("../bin/dsh-watchdog.mjs", import.meta.url)), link);
		// 用链接路径调用：argv[1] 与模块 realpath 不同（macOS /var → /private/var 即此形态）。
		const child = spawn(process.execPath, [link, "check", "--port", "1"], { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => { stdout += chunk; });
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		const [code] = await once(child, "close");
		assert.equal(code, 1, stderr);
		assert.match(stdout, /DOWN: port 1 not responding/, "symlinked entry must still execute main");
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("probeDshHttp accepts only valid DSH statuses and enforces a total deadline", async (t) => {
	const listen = async (handler) => {
		const server = http.createServer(handler);
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(async () => {
			server.closeAllConnections?.();
			await new Promise((resolve) => server.close(resolve));
		});
		return server.address().port;
	};
	const statusServer = async (status) => listen((_req, res) => {
		res.writeHead(status, { "content-type": "text/plain" });
		res.end("fixture");
	});
	const ok = await statusServer(200);
	assert.equal(await probeDshHttp({ host: "127.0.0.1", port: ok, timeoutMs: 500, totalTimeoutMs: 1000 }), true);
	const redirect = await statusServer(303);
	assert.equal(await probeDshHttp({ host: "127.0.0.1", port: redirect, timeoutMs: 500, totalTimeoutMs: 1000 }), true);
	const unauthorized = await statusServer(401);
	assert.equal(await probeDshHttp({ host: "127.0.0.1", port: unauthorized, timeoutMs: 500, totalTimeoutMs: 1000 }), true);
	const badGateway = await statusServer(502);
	assert.equal(await probeDshHttp({ host: "127.0.0.1", port: badGateway, timeoutMs: 500, totalTimeoutMs: 1000 }), false);
	const notFound = await statusServer(404);
	assert.equal(await probeDshHttp({ host: "127.0.0.1", port: notFound, timeoutMs: 500, totalTimeoutMs: 1000 }), false);
	const streaming = await listen((_req, res) => {
		res.on("error", () => {});
		res.writeHead(200, { "content-type": "text/html" });
		res.write("<html>");
		const timer = setInterval(() => { try { res.write("."); } catch { clearInterval(timer); } }, 20);
		res.on("close", () => clearInterval(timer));
	});
	const startedAt = Date.now();
	assert.equal(await probeDshHttp({ host: "127.0.0.1", port: streaming, timeoutMs: 150, totalTimeoutMs: 300 }), false,
		"a response that never ends must not count as ready");
	assert(Date.now() - startedAt < 2000, "the probe must obey its overall deadline");
});

test("watchdog CLI parser does not mistake option values for commands", () => {
	const parsed = parseWatchdogArgs(["--pid", "123", "once", "--port", "3080", "--host", "127.0.0.1"]);
	assert.equal(parsed.error, null);
	assert.equal(parsed.command, "once");
	assert.equal(parsed.pid, 123);
	assert.equal(parsed.port, 3080);
	assert.equal(parsed.host, "127.0.0.1");
	assert.equal(parseWatchdogArgs(["check", "--port", "1"]).command, "check");
	assert.notEqual(parseWatchdogArgs(["once", "--port", "0"]).error, null);
	assert.notEqual(parseWatchdogArgs(["once", "--port", "65536"]).error, null);
	assert.notEqual(parseWatchdogArgs(["once", "--pid", "abc"]).error, null);
	assert.notEqual(parseWatchdogArgs(["--pid", "123", "unknown"]).error, null);
});

test("systemd unit derivation uses the innermost service of the host cgroup", () => {
	assert.equal(
		deriveSystemdUnitFromCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/dsh-web.service\n"),
		"dsh-web"
	);
	assert.equal(deriveSystemdUnitFromCgroup("0::/system.slice/dsh@prod.service"), "dsh@prod");
	assert.equal(deriveSystemdUnitFromCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/app.scope"), null);
	assert.equal(deriveSystemdUnitFromCgroup(""), null);
});

test("transient detection requires a real dsh-about unit cgroup on Linux", () => {
	assert.equal(detectInTransientUnit({ platform: "linux", cgroupText: "0::/user.slice/dsh-about-abcdef1234.service/app.slice/x.scope", envValue: "0" }), true);
	assert.equal(detectInTransientUnit({ platform: "linux", cgroupText: "0::/user.slice/user@1000.service/app.slice/vte.scope", envValue: "1" }), false,
		"stale DSH_WATCH_IN_TRANSIENT must not be trusted after a detached fallback");
	assert.equal(detectInTransientUnit({ platform: "darwin", envValue: "1" }), true);
	assert.equal(detectInTransientUnit({ platform: "darwin", envValue: "0" }), false);
});

test("tryOnceLock releases its guard and leaves no marker when lock creation fails", async (t) => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-watchdog-lock-create-"));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const notDirectory = path.join(base, "file");
	fs.writeFileSync(notDirectory, "not a directory");
	let released = false;
	const acquireMutex = async () => () => { released = true; };
	const release = await tryOnceLock({
		lockFile: path.join(notDirectory, "once.lock"),
		pidValue: process.pid,
		platform: "linux",
		acquireMutex
	});
	assert.equal(release, null);
	assert.equal(released, true, "guard must be released on a non-EEXIST open failure");
});

test("tryOnceLock reclaims a marker whose PID was reused", { skip: process.platform !== "linux" }, async (t) => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-watchdog-reuse-"));
	const lockFile = path.join(base, ".dsh-watchdog-once.lock");
	const child = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)"], { stdio: "ignore" });
	t.after(() => {
		try { child.kill(); } catch { /* 已退出 */ }
		fs.rmSync(base, { recursive: true, force: true });
	});
	await once(child, "spawn");
	fs.writeFileSync(lockFile, JSON.stringify({ pid: child.pid, fingerprint: "not-the-start-time", owner: { pid: child.pid, fingerprint: "not-the-start-time" } }));
	const release = await tryOnceLock({
		lockFile,
		pidValue: process.pid,
		platform: "linux",
		acquireMutex: async () => () => {}
	});
	assert.notEqual(release, null, "a live PID with a different start-time fingerprint is a stale marker");
	assert.equal(parseLockMarker(fs.readFileSync(lockFile, "utf8")).pid, process.pid);
	release();
	assert.equal(fs.existsSync(lockFile), false);
});
