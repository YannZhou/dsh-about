import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runCommand } from "../lib/process-runner.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, timeoutMs = 10000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await sleep(25);
	}
	assert.fail("fixture condition timed out");
}

function fixture(t) {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-process-runner-"));
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	return directory;
}

const skip = process.platform !== "win32";

test("Windows runCommand stops detached descendants after a successful launcher exit", { skip }, async (t) => {
	const directory = fixture(t);
	const started = path.join(directory, "started");
	const writes = path.join(directory, "writes");
	const record = path.join(directory, "record.json");
	const descendant = "const fs=require('node:fs');const [started,writes]=process.argv.slice(1);fs.writeFileSync(started,'ready');const write=()=>fs.appendFileSync(writes,'x');write();setInterval(write,30);";
	const launcher = [
		"const fs=require('node:fs');const {spawn}=require('node:child_process');",
		`const started=${JSON.stringify(started)},writes=${JSON.stringify(writes)},record=${JSON.stringify(record)};`,
		`const child=spawn(process.execPath,['-e',${JSON.stringify(descendant)},started,writes],{detached:true,stdio:'ignore',windowsHide:true});`,
		"fs.writeFileSync(record,JSON.stringify({pid:child.pid}));",
		"const deadline=Date.now()+8000;const poll=()=>{if(fs.existsSync(started)){setTimeout(()=>process.exit(0),250);return}if(Date.now()>deadline)process.exit(2);setTimeout(poll,20)};poll();"
	].join("");
	const result = await runCommand(process.execPath, ["-e", launcher], { timeoutMs: 12000, killWaitMs: 8000 });
	assert.equal(result.code, 0, result.out);
	assert.equal(result.stopped, true, result.out);
	assert.equal(fs.readFileSync(started, "utf8"), "ready");
	const writesAfterReturn = fs.readFileSync(writes, "utf8");
	assert(writesAfterReturn.length > 1, "fixture must prove the detached writer wrote while the launcher was alive");
	await sleep(200);
	assert.equal(fs.readFileSync(writes, "utf8"), writesAfterReturn, "detached writer must stop before runCommand returns");
});

test("Windows Job Object runner preserves argv, cwd, environment, and stdout/stderr", { skip }, async (t) => {
	const directory = fixture(t);
	const unicodeArg = "中文 and spaces \"quoted\"";
	const script = "process.stdout.write(JSON.stringify({cwd:process.cwd(),env:process.env.DSH_RUNNER_FIXTURE,arg:process.argv[1]}));process.stderr.write('fixture-stderr');";
	const result = await runCommand(process.execPath, ["-e", script, unicodeArg], {
		cwd: directory,
		env: { ...process.env, DSH_RUNNER_FIXTURE: "environment-value" },
		timeoutMs: 5000
	});
	assert.equal(result.ok, true, result.out);
	assert.equal(result.stopped, true, result.out);
	assert.equal(result.stderr, "fixture-stderr");
	const payload = JSON.parse(result.stdout);
	// CI 的 runner 用户目录带 8.3 短名（RUNNER~1），子进程可能回报短路径；同一目录即可。
	const canonical = (value) => {
		try { return fs.realpathSync.native(value); } catch { return value; }
	};
	assert.equal(canonical(payload.cwd).toLowerCase(), canonical(directory).toLowerCase(), "cwd must be the requested directory");
	assert.equal(payload.env, "environment-value");
	assert.equal(payload.arg, unicodeArg);
});

test("Windows runCommand does not report a missing target as safely stopped", { skip }, async () => {
	const result = await runCommand(path.join(os.tmpdir(), "missing-dsh-command-fixture.exe"), [], { timeoutMs: 2000, startupTimeoutMs: 5000 });
	assert.equal(result.ok, false);
	assert.equal(result.stopped, false);
	assert.match(result.out, /CreateProcess|找不到|not recognized|cannot find/i);
});

test("Windows command stdin is redirected to an inheritable NUL handle", { skip }, async () => {
	// 用流语义判断而不是 fs.readFileSync(0)：NUL 句柄应立刻 EOF；Node 18 在 Windows
	// 上读 NUL fd 会抛 TypeError，这里只验证「读得到 EOF 且不继承宿主 stdin」。
	const result = await runCommand(process.execPath, ["-e", "process.stdin.on('data',()=>process.stdout.write('data'));process.stdin.on('end',()=>process.stdout.write('eof'));process.stdin.resume();"], { timeoutMs: 5000 });
	assert.equal(result.ok, true, result.out);
	assert.equal(result.stdout, "eof");
});

test("Windows runCommand reports an unsuccessful child exit after confirming its Job is stopped", { skip }, async () => {
	const result = await runCommand(process.execPath, ["-e", "process.stderr.write('expected-error');process.exit(7)"], { timeoutMs: 5000 });
	assert.equal(result.ok, false);
	assert.equal(result.code, 7);
	assert.equal(result.stopped, true, result.out);
	assert.match(result.stderr, /expected-error/);
});

test("Windows runCommand accepts a real exit code of 259 after the Job is stopped", { skip }, async () => {
	const result = await runCommand(process.execPath, ["-e", "process.exit(259)"], { timeoutMs: 5000 });
	assert.equal(result.code, 259);
	assert.equal(result.stopped, true, result.out);
	assert.equal(result.ok, false);
});

test("Windows runCommand timeout kills the whole Job before returning", { skip }, async (t) => {
	const directory = fixture(t);
	const started = path.join(directory, "started");
	const writes = path.join(directory, "writes");
	const record = path.join(directory, "record.json");
	const descendant = "const fs=require('node:fs');const [started,writes]=process.argv.slice(1);fs.writeFileSync(started,'ready');setInterval(()=>fs.appendFileSync(writes,'x'),20);";
	const launcher = [
		"const fs=require('node:fs');const {spawn}=require('node:child_process');",
		`const started=${JSON.stringify(started)},writes=${JSON.stringify(writes)},record=${JSON.stringify(record)};`,
		`const child=spawn(process.execPath,['-e',${JSON.stringify(descendant)},started,writes],{detached:true,stdio:'ignore',windowsHide:true});`,
		"fs.writeFileSync(record,JSON.stringify({pid:child.pid}));setInterval(()=>{},1000);"
	].join("");
	const result = await runCommand(process.execPath, ["-e", launcher], { timeoutMs: 700, killWaitMs: 3000 });
	assert.equal(result.timedOut, true);
	assert.equal(result.stopped, true, result.out);
	await until(() => fs.existsSync(writes));
	const count = fs.readFileSync(writes, "utf8").length;
	await sleep(200);
	assert.equal(fs.readFileSync(writes, "utf8").length, count, "timed-out detached writer must not continue");
});

test("Windows command timeout starts after helper preparation and handles short deadlines", { skip }, async () => {
	const startedAt = Date.now();
	const result = await runCommand(process.execPath, ["-e", "setInterval(()=>{},1000)"], { timeoutMs: 80, killWaitMs: 3000 });
	assert.equal(result.timedOut, true);
	assert.equal(result.stopped, true, result.out);
	assert(Date.now() - startedAt >= 80);
});

test("Windows waitForReady cleanup cancels the Job and waits for all writers", { skip }, async (t) => {
	const directory = fixture(t);
	const writes = path.join(directory, "writes");
	const descendant = "const fs=require('node:fs');const writes=process.argv[1];setInterval(()=>fs.appendFileSync(writes,'x'),20);";
	const launcher = `const {spawn}=require('node:child_process');spawn(process.execPath,['-e',${JSON.stringify(descendant)},${JSON.stringify(writes)}],{detached:true,stdio:'ignore',windowsHide:true});setInterval(()=>{},1000);`;
	const result = await runCommand(process.execPath, ["-e", launcher], {
		timeoutMs: 8000,
		killWaitMs: 3000,
		waitForReady: async () => until(() => fs.existsSync(writes), 3000)
	});
	assert.equal(result.ok, true, result.out);
	assert.equal(result.stopped, true, result.out);
	const writeCount = fs.readFileSync(writes, "utf8").length;
	await sleep(200);
	assert.equal(fs.readFileSync(writes, "utf8").length, writeCount, "ready completion must stop descendants before returning");
});

test("Windows shell:true is rejected without invoking a command", { skip }, async () => {
	let spawned = false;
	const result = await runCommand("cmd.exe", ["/c", "echo should-not-run"], { shell: true, onSpawn: () => { spawned = true; } });
	assert.equal(result.ok, false);
	assert.equal(result.stopped, true);
	assert.match(result.out, /shell:true is not supported/);
	assert.equal(spawned, false);
});

test("Windows waitForReady rejection preserves its error and stops the Job", { skip }, async (t) => {
	const directory = fixture(t);
	const writes = path.join(directory, "writes");
	const descendant = "const fs=require('node:fs');const file=process.argv[1];setInterval(()=>fs.appendFileSync(file,'x'),20);";
	const launcher = `const {spawn}=require('node:child_process');spawn(process.execPath,['-e',${JSON.stringify(descendant)},${JSON.stringify(writes)}],{detached:true,stdio:'ignore',windowsHide:true});setInterval(()=>{},1000);`;
	const result = await runCommand(process.execPath, ["-e", launcher], {
		timeoutMs: 5000,
		killWaitMs: 3000,
		waitForReady: async () => {
			await until(() => fs.existsSync(writes), 3000);
			throw new Error("fixture ready failure");
		}
	});
	assert.equal(result.ok, false);
	assert.equal(result.stopped, true, result.out);
	assert.match(result.stderr, /fixture ready failure/);
	const count = fs.readFileSync(writes, "utf8").length;
	await sleep(200);
	assert.equal(fs.readFileSync(writes, "utf8").length, count);
});

test("Windows helper stdin EOF cancels its Job and detached writers", { skip }, async (t) => {
	const directory = fixture(t);
	const helper = fileURLToPath(new URL("../lib/windows-job-runner.ps1", import.meta.url));
	const root = process.env.SystemRoot || process.env.WINDIR;
	const powershell = root ? path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
	const token = `eof${process.pid}${Date.now()}`;
	const readyMarker = `\x1eDSH_READY:${token}:`;
	const stoppedMarker = `\x1eDSH_STOPPED:${token}:-1:1\x1f`;
	const started = path.join(directory, "started");
	const writes = path.join(directory, "writes");
	const descendant = "const fs=require('node:fs');const [started,writes]=process.argv.slice(1);fs.writeFileSync(started,'ready');setInterval(()=>fs.appendFileSync(writes,'x'),20);";
	const launcher = `const fs=require('node:fs'),{spawn}=require('node:child_process');const d=${JSON.stringify(directory)};spawn(process.execPath,['-e',${JSON.stringify(descendant)},${JSON.stringify(started)},${JSON.stringify(writes)}],{detached:true,stdio:'ignore',windowsHide:true});setInterval(()=>{},1000);`;
	const child = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper], {
		cwd: directory, env: process.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"]
	});
	let stdout = "";
	let stderr = "";
	let exitCode = null;
	child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
	child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
	child.once("close", (code) => { exitCode = code; });
	t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
	child.stdin.write(JSON.stringify({ command: process.execPath, args: ["-e", launcher], readyToken: token, stoppedToken: token }) + "\n");
	await until(() => stdout.includes(readyMarker), 15000);
	child.stdin.write("START\n");
	await until(() => fs.existsSync(started) && fs.existsSync(writes) && fs.readFileSync(writes, "utf8").length > 2, 10000);
	child.stdin.end();
	await until(() => stderr.includes(stoppedMarker), 10000);
	await until(() => exitCode !== null, 5000);
	assert.equal(exitCode, 0, stderr);
	const count = fs.readFileSync(writes, "utf8").length;
	await sleep(200);
	assert.equal(fs.readFileSync(writes, "utf8").length, count, "EOF must stop the detached writer through Job cleanup");
});

test("POSIX runCommand stops a setsid descendant after the launcher exits", { skip: process.platform === "win32" }, async (t) => {
	const directory = fixture(t);
	const started = path.join(directory, "started");
	const writes = path.join(directory, "writes");
	const descendant = "const fs=require('node:fs');const [started,writes]=process.argv.slice(1);fs.writeFileSync(started,'ready');const write=()=>fs.appendFileSync(writes,'x');write();setInterval(write,30);";
	const launcher = [
		"const fs=require('node:fs');const {spawn}=require('node:child_process');",
		`const started=${JSON.stringify(started)},writes=${JSON.stringify(writes)};`,
		`spawn(process.execPath,['-e',${JSON.stringify(descendant)},started,writes],{detached:true,stdio:'ignore'});`,
		"const deadline=Date.now()+8000;const poll=()=>{if(fs.existsSync(started)){setTimeout(()=>process.exit(0),250);return}if(Date.now()>deadline)process.exit(2);setTimeout(poll,20)};poll();"
	].join("");
	const result = await runCommand(process.execPath, ["-e", launcher], { timeoutMs: 12000, killWaitMs: 8000 });
	assert.equal(result.code, 0, result.out);
	assert.equal(result.stopped, true, result.out);
	const writesAfterReturn = fs.readFileSync(writes, "utf8");
	assert(writesAfterReturn.length > 1, "fixture must prove the detached writer wrote while the launcher was alive");
	await sleep(200);
	assert.equal(fs.readFileSync(writes, "utf8"), writesAfterReturn, "setsid descendant must stop before runCommand returns");
});
