import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { once } from "node:events";
import { rawCommandArgv, spawnRawDetached, tryOnceLock, lockGuardCommand } from "../bin/dsh-watchdog.mjs";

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
	assert.equal(guard.command, "powershell.exe");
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
	const first = runChild(runner, [lockFile, "1"]);
	const second = runChild(runner, [lockFile, "0"]);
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
