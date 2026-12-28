import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { makeFixture } from "./helpers/update-fixture.mjs";
import { pruneBackups, runUpdateTransaction, snapshotInstall, restoreSnapshot, verifyInstall } from "../lib/update-transaction.mjs";
import { resolveInstallContext, cliEntry, packageRootFromEntry, resolveNpmCommand } from "../lib/install-context.mjs";
import { runCommand } from "../lib/process-runner.mjs";
import { startUpdateJob, waitForUpdateJob } from "../lib/update-jobs.mjs";
import { acquireUpdateLock, claimUpdateLock, releaseUpdateLock, readUpdateStatus, writeJsonAtomic, readJson, processIdentity, ownerAlive, sleep, pruneJobDirectories } from "../lib/update-state.mjs";
import { launchBackground } from "../lib/background-launch.mjs";
import { lastUpdateFailure, recordUpdateFailure, updateFailureHistory, registryMissingPackage } from "../lib/update-diagnostics.mjs";

async function until(predicate, timeout = 10000) {
 const deadline = Date.now() + timeout;
 while (Date.now() < deadline) { if (await predicate()) return; await sleep(25); }
 assert.fail("fixture condition timed out");
}
function fixture(t, mode) { const f = makeFixture(mode); t.after(() => f.cleanup()); return f; }
function installed(f) { return JSON.parse(fs.readFileSync(path.join(f.installRoot, "package.json"), "utf8")).version; }
function writeFixtureJson(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); }
function writeFixturePlugin(modules, pkg) {
 writeFixtureJson(path.join(modules, pkg.name, "package.json"), { ...pkg, dsh: { bundle: { patch: "./cordis.patch.yml" } } });
}

test("registryMissingPackage treats npm E404 and ETARGET registry gaps as mirror failures", () => {
 const hit = registryMissingPackage("npm error code E404\nnpm error 404 Not Found - GET https://cdn.example/packages/%40deepseek-ai/dsh-client-ui-responsive/0.2.3-alpha.3/dsh-client-ui-responsive-0.2.3-alpha.3.tgz");
 assert.equal(hit.url, "https://cdn.example/packages/%40deepseek-ai/dsh-client-ui-responsive/0.2.3-alpha.3/dsh-client-ui-responsive-0.2.3-alpha.3.tgz");
 assert.equal(hit.kind, "missing-package");
 assert.equal(registryMissingPackage("npm error code ETARGET\nnpm error notarget No matching version found for @deepseek-ai/dsh-client-ui-responsive@0.2.3-alpha.3.").kind, "missing-version");
 assert.equal(registryMissingPackage("npm error code ETIMEDOUT"), null);
 assert.equal(registryMissingPackage("npm error code E404"), null);
});

test("custom prefix and bin.dsh follow the running host", t => {
 const f = fixture(t);
 const context = resolveInstallContext(f.installRoot, f.context.npm);
 assert.equal(context.prefix, f.prefix);
 assert.equal(cliEntry(f.installRoot), path.join(f.installRoot, "bin", "dsh.mjs"));
 assert.equal(packageRootFromEntry(cliEntry(f.installRoot), "@deepseek-ai/dsh"), fs.realpathSync(f.installRoot));
 assert.equal(resolveNpmCommand().shell, false);
});

test("snapshot materializes a linked root and internal dependency links", { skip: process.platform === "win32" }, async t => {
 const f = fixture(t);
 const real = path.join(f.base, "linked-real-root");
 fs.renameSync(f.installRoot, real);
 fs.symlinkSync(real, f.installRoot, "dir");
 const external = path.join(f.base, "external.txt");
 fs.writeFileSync(external, "before"); fs.symlinkSync(external, path.join(real, "dependency"));
 const saved = snapshotInstall(f.context, f.config.backupDir);
 assert.equal(fs.lstatSync(saved.snapshot).isSymbolicLink(), false);
 fs.writeFileSync(path.join(real, "package.json"), "broken"); fs.writeFileSync(external, "after");
 assert.equal(JSON.parse(fs.readFileSync(path.join(saved.snapshot, "package.json"))).version, "1.2.3");
 assert.equal(fs.readFileSync(path.join(saved.snapshot, "dependency"), "utf8"), "before");
 const restored = await restoreSnapshot(f.context, saved);
 assert.equal(restored.ok, true, restored.error);
 assert.equal(installed(f), "1.2.3");
 assert.equal(fs.readFileSync(path.join(f.installRoot, "dependency"), "utf8"), "before");
 assert(fs.existsSync(saved.snapshot), "snapshot stays until the caller persists the recovered state");
});

test("independent transaction pins prefix/registry and repairs missing CLI", async t => {
 const f = fixture(t);
 const result = await runUpdateTransaction({ ...f.config, processOptions: { env: { ...process.env, DSH_FIXTURE_ENV: "preserved", npm_config_registry: f.config.registry, npm_config_prefix: f.prefix } } });
 assert.equal(result.ok, true, result.out);
 assert.equal(installed(f), "1.2.4");
 const [call] = fs.readFileSync(f.calls, "utf8").trim().split("\n").map(JSON.parse);
 assert.equal(call.registry, f.config.registry); assert.equal(call.prefix, f.prefix); assert.equal(call.custom, "preserved");
 assert.equal(call.args[call.args.indexOf("--prefix") + 1], f.prefix);
 assert.equal((await verifyInstall(f.context, "1.2.4")).ok, true);
});

test("preflight blocks an incompatible Node before invoking npm or creating a snapshot", async t => {
 const f = fixture(t);
 const result = await runUpdateTransaction({ ...f.config, preflight: true, nodeRange: ">=999.0.0" });
 assert.equal(result.failureStage, "preflight");
 assert.equal(result.checks[0].issue, "node-version");
 assert(!fs.existsSync(f.calls));
 assert(!fs.existsSync(f.config.backupDir));
 assert.equal(installed(f), "1.2.3");
});

test("preflight compatibility warnings compare against the target DSH version and active profile", async t => {
 const f = fixture(t);
 const home = path.dirname(f.config.directory);
 const profileDir = path.join(home, "profiles", "web");
 // 仅目标版本 1.2.4 满足 engines.dsh；旧 peer 范围应被 engines.dsh 覆盖而忽略。
 writeFixturePlugin(path.join(profileDir, "node_modules"), {
  name: "target-only-plugin", version: "1.0.0",
  engines: { dsh: ">=1.2.4 <2.0.0" },
  peerDependencies: { "@deepseek-ai/dsh-settings": "^1.0.0" }
 });
 writeFixtureJson(path.join(profileDir, "package.json"), { dependencies: { "target-only-plugin": "*" } });
 // 其它 profile 的不兼容插件不应干扰当前活动 profile。
 const otherDir = path.join(home, "profiles", "coding");
 writeFixturePlugin(path.join(otherDir, "node_modules"), {
  name: "other-profile-plugin", version: "1.0.0", engines: { dsh: "^0.9.0" }
 });
 writeFixtureJson(path.join(otherDir, "package.json"), { dependencies: { "other-profile-plugin": "*" } });
 const changes = [];
 const result = await runUpdateTransaction({ ...f.config, preflight: true, dshHome: home, profileDir }, change => changes.push(change));
 assert.equal(result.ok, true, result.out);
 const snapshot = changes.find(change => change.stage === "snapshotting");
 assert.deepEqual(snapshot.preflightWarnings, []);
});

test("preflight uses the target installation's official compatibility evaluator when available", async t => {
 const f = fixture(t, "official-compat");
 const home = path.dirname(f.config.directory);
 const profileDir = path.join(home, "profiles", "web");
 writeFixturePlugin(path.join(profileDir, "node_modules"), {
  name: "official-target-plugin", version: "1.0.0", engines: { dsh: ">=1.2.4 <2.0.0" }
 });
 writeFixtureJson(path.join(profileDir, "package.json"), { dependencies: { "official-target-plugin": "*" } });
 const changes = [];
 const result = await runUpdateTransaction({ ...f.config, preflight: true, dshHome: home, profileDir }, change => changes.push(change));
 assert.equal(result.ok, true, result.out);
 const snapshot = changes.find(change => change.stage === "snapshotting");
 assert.deepEqual(snapshot.preflightWarnings, [{
  profile: "web", plugin: "official-target-marker", version: "1.0.0",
  mismatches: ["engines.dsh: needs official-target-range, has 1.2.4"]
 }]);
});

test("isolated missing-export failure records the actual dependency and leaves the live tree alone", async t => {
 const f = fixture(t, "module-export");
 const job = await startUpdateJob({ ...f.config, preflight: true }, { systemdRun: null });
 const result = await waitForUpdateJob(f.config.directory, job.id);
 assert.equal(result.ok, false);
 assert.equal(result.failureStage, "preflight");
 assert.equal(installed(f), "1.2.3");
 assert(!fs.existsSync(f.config.backupDir));
 const calls = fs.readFileSync(f.calls, "utf8").trim().split("\n").map(JSON.parse);
 assert.equal(calls.length, 1, "a deterministic error should not trigger force reinstall");
 assert.notEqual(calls[0].prefix, f.prefix);
 assert(!fs.existsSync(path.dirname(calls[0].prefix)), "temporary installation should be removed");
 const report = lastUpdateFailure(f.config.directory);
 assert.equal(report.issue, "module-export");
 assert.match(report.summary, /EntryValidationError/);
 assert.deepEqual(report.checks.map(({ phase, code, dependency }) => ({ phase, code, dependency })), [
  { phase: "preflight-install", code: 0, dependency: undefined },
  { phase: "preflight-cli", code: 1, dependency: { name: "fixture-loader", version: "1.1.0" } }
 ]);
 const jobDir = path.join(f.config.directory, "jobs", job.id);
 await until(() => !fs.existsSync(path.join(f.config.directory, "update.lock")));
 assert.equal(readJson(path.join(jobDir, "failure.json")).issue, "module-export");
});

test("mirror missing a target dependency falls back to the official registry", async t => {
 const f = fixture(t, "mirror-404");
 const result = await runUpdateTransaction({ ...f.config, preflight: true });
 assert.equal(result.ok, true, result.out);
 assert.equal(installed(f), "1.2.4");
 assert.deepEqual(result.registryFallback, { from: f.config.registry, to: "https://registry.npmjs.org" });
 const calls = fs.readFileSync(f.calls, "utf8").trim().split("\n").map(JSON.parse);
 const preflight = calls.filter(call => call.prefix !== f.prefix);
 assert.equal(preflight.length, 2, "mirror attempt plus official retry");
 assert.equal(preflight[0].registry, f.config.registry);
 assert.equal(preflight[1].registry, "https://registry.npmjs.org");
 assert.equal(calls.at(-1).registry, "https://registry.npmjs.org", "live install stays on the registry that passed preflight");
 const fallbackCheck = result.checks.find(check => check.phase === "preflight-registry-fallback");
 assert(fallbackCheck && fallbackCheck.ok === true);
});

test("mirror missing a target version (ETARGET) also falls back to the official registry", async t => {
 const f = fixture(t, "mirror-etarget");
 const result = await runUpdateTransaction({ ...f.config, preflight: true });
 assert.equal(result.ok, true, result.out);
 assert.equal(result.registryFallback.to, "https://registry.npmjs.org");
 const checks = fs.readFileSync(f.calls, "utf8").trim().split("\n").map(JSON.parse);
 assert.equal(checks[0].registry, f.config.registry);
 assert.equal(checks[1].registry, "https://registry.npmjs.org");
});

test("an ordinary npm failure does not switch the update source", async t => {
 const f = fixture(t, "fail");
 const result = await runUpdateTransaction({ ...f.config, preflight: true });
 assert.equal(result.ok, false);
 assert.equal(result.registryFallback, undefined);
 const calls = fs.readFileSync(f.calls, "utf8").trim().split("\n").map(JSON.parse);
 assert.equal(calls.length, 1);
 assert.equal(calls[0].registry, f.config.registry);
});

test("Web preflight completes the local login redirect before allowing a live update", async t => {
 const f = fixture(t, "web");
 const result = await runUpdateTransaction({
  ...f.config, preflight: true, restart: {}, processOptions: { env: { FIXTURE_PASSWORD: "fixture-private" } }
 });
 assert.equal(result.ok, true, JSON.stringify(result.checks));
 assert.equal(installed(f), "1.2.4");
 assert.deepEqual(result.checks.map(check => check.phase), ["preflight-install", "preflight-cli", "preflight-web", "install", "cli"]);
 assert(!JSON.stringify(result).includes("fixture-private"));
});

test("a deterministic CLI failure on the live installation rolls back without a second write", async t => {
 const f = fixture(t, "module-export");
 const result = await runUpdateTransaction(f.config);
 assert.equal(result.ok, false);
 assert.equal(result.rolledBack, true);
 assert.equal(installed(f), "1.2.3");
 assert.equal(fs.readFileSync(f.calls, "utf8").trim().split("\n").length, 1);
});

test("blocked scripts trigger one force retry with a supported escape flag", async t => {
 const f = fixture(t, "blocked");
 const result = await runUpdateTransaction(f.config);
 assert.equal(result.ok, true, result.out); assert.equal(result.selfHealed, true);
 const calls = fs.readFileSync(f.calls, "utf8").trim().split("\n").map(JSON.parse);
 assert.equal(calls.length, 2); assert(calls[1].args.includes("--force")); assert(calls[1].args.includes("--dangerously-allow-all-scripts"));
 assert(!calls[1].args.some(arg => arg.startsWith("--allow-scripts=")));
});

test("unsupported escape flag retains the allowlist on retry", async t => {
 const f = fixture(t, "blocked");
 const result = await runUpdateTransaction({ ...f.config, allowAllScripts: false });
 assert.equal(result.ok, true, result.out);
 const calls = fs.readFileSync(f.calls, "utf8").trim().split("\n").map(JSON.parse);
 assert(calls[1].args.includes("--allow-scripts=fixture-native")); assert(!calls[1].args.includes("--dangerously-allow-all-scripts"));
});

for (const mode of ["fail", "bad-version"]) test(`${mode} restores package contents and verifies the old CLI`, async t => {
 const f = fixture(t, mode);
 const result = await runUpdateTransaction(f.config);
 assert.equal(result.ok, false); assert.equal(result.rolledBack, true, result.out); assert.equal(result.needsRecovery, false);
 const attempts = fs.readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line).args.includes("--force"));
 assert.deepEqual(attempts, process.platform === "win32" ? [false] : [false, true], "only the live POSIX install retries an ordinary failure");
 assert.equal(installed(f), "1.2.3"); assert.equal((await verifyInstall(f.context, "1.2.3")).ok, true);
 assert(!fs.readdirSync(path.dirname(f.installRoot)).some(n => n.startsWith(".dsh-rollback-")));
});

test("timeout stops stubborn installer and descendant writes before rollback", { skip: process.platform === "win32" }, async t => {
 const f = fixture(t, "hang");
 const result = await runUpdateTransaction({ ...f.config, processOptions: { timeoutMs: 700, graceMs: 100, killWaitMs: 2000 } });
 assert.equal(result.timedOut, true); assert.equal(result.rolledBack, true, result.out);
 const writes = fs.readFileSync(path.join(f.base, "writes"), "utf8");
 await sleep(120);
 assert.equal(fs.readFileSync(path.join(f.base, "writes"), "utf8"), writes);
 assert.equal(installed(f), "1.2.3"); assert.equal(fs.readFileSync(f.calls, "utf8").trim().split("\n").length, 1, "timeout must not start another installer");
 const timeoutCheck = result.checks.find(check => check.phase === "install");
 assert.equal(timeoutCheck.issue, "install-timeout");
 const report = lastUpdateFailure(f.config.directory, { id: "t", kind: "dsh", target: "1.2.4", inProgress: false, stage: "failed", finishedAt: 1, result: { ...result, failureStage: "installing" } });
 assert.match(report.hint, /代理|更新源/);
});

test("default failure hint hands the diagnosis to DeepSeek Harness for temporary-environment verification", t => {
 const f = fixture(t);
 const report = lastUpdateFailure(f.config.directory, {
  id: "hint-job", kind: "dsh", target: "1.2.4", inProgress: false, stage: "failed", finishedAt: 1,
  result: { ok: false, failureStage: "installing", out: "unexpected fixture failure", rolledBack: true, instaledVersion: "1.2.3" }
 });
 assert.match(report.hint, /DeepSeek Harness/);
 assert.match(report.hint, /临时环境复现并验证修复/);
 writeJsonAtomic(path.join(f.config.directory, "last-update-failure.json"), { ...report, hint: "可将这份诊断交给 Astra，在临时环境复现并验证修复。" });
 const legacy = lastUpdateFailure(f.config.directory, { inProgress: false, result: { ok: true } });
 assert.match(legacy.hint, /DeepSeek Harness/);
 assert.doesNotMatch(legacy.hint, /Astra/);
});

test("termination failure keeps the snapshot and never rolls back over a live writer", { skip: process.platform === "win32" }, async t => {
 const f = fixture(t, "hang");
 let pid;
 const original = process.kill.bind(process);
 const mocked = t.mock.method(process, "kill", (id, signal) => { if (id < 0 && signal !== 0) { const err = new Error("injected EPERM"); err.code = "EPERM"; throw err; } return original(id, signal); });
 try {
  const result = await runUpdateTransaction({ ...f.config, processOptions: { timeoutMs: 600, graceMs: 20, killWaitMs: 30 } }, change => { if (change.installerPid) pid = change.installerPid; });
  assert.equal(result.needsRecovery, true); assert.equal(result.rolledBack, undefined); assert(fs.existsSync(result.backup)); assert.equal(installed(f), "1.2.4");
 } finally { mocked.mock.restore(); if (pid) { try { original(-pid, "SIGKILL"); } catch {} } await sleep(80); }
});

test("spawn failures settle without waiting for the timeout", async () => {
 const result = await runCommand(path.join(process.cwd(), "does-not-exist-fixture"), [], { timeoutMs: 2000 });
 assert.equal(result.ok, false); assert.equal(result.stopped, process.platform !== "win32", "Windows helper must fail closed without a Job stop marker"); assert.equal(result.timedOut, false);
});

for (const mode of ["success", "fail"]) test(`worker survives host death and persists ${mode} using staged runtime`, async t => {
 const f = fixture(t, mode); f.set({ delay: 500 });
 const configFile = path.join(f.base, "host-config.json"); writeJsonAtomic(configFile, f.config);
 const module = new URL("../lib/update-jobs.mjs", import.meta.url).href;
 const parent = spawn(process.execPath, ["--input-type=module", "-e", `import fs from 'node:fs'; import {startUpdateJob} from ${JSON.stringify(module)}; await startUpdateJob(JSON.parse(fs.readFileSync(process.argv[1])),{systemdRun:null}); setInterval(()=>{},1000);`, configFile], { stdio: ["ignore", "pipe", "pipe"] });
 let stderr=""; parent.stderr.on("data", b=>{stderr+=b;});
 t.after(() => parent.kill());
 await until(() => fs.existsSync(path.join(f.base, "started")) || parent.exitCode !== null);
 assert.equal(parent.exitCode, null, stderr);
 parent.kill("SIGKILL");
 // Windows 上 worker 在写终态前要等 armWatchdog（launchBackground 最长 15s），
 // 慢速 CI 里 10s 默认值不够；放宽 Windows 的等待上限，其它平台保持原样。
 await until(() => readUpdateStatus(f.config.directory).stage === (mode === "success" ? "installed" : "failed"), process.platform === "win32" ? 30000 : 10000);
 const state = readUpdateStatus(f.config.directory);
 assert.equal(state.inProgress, false); assert.equal(state.result.ok, mode === "success", JSON.stringify(state)); assert.equal(installed(f), mode === "success" ? "1.2.4" : "1.2.3");
 if (mode === "fail") assert.equal(state.result.rolledBack, true);
 // The worker persists its result before releasing the lock in finally.
 // Observing the terminal state does not mean that cleanup has finished yet.
 await until(() => !fs.existsSync(path.join(f.config.directory, "update.lock")));
 assert(!fs.existsSync(path.join(f.config.directory, "update.lock")));
 const jobDir = path.join(f.config.directory, "jobs", state.id);
 assert(fs.existsSync(path.join(jobDir, "runtime", "update-transaction.mjs")));
 assert(!fs.readdirSync(jobDir).some(n => n.startsWith("launch-")), "credential payload should be removed");
});

test("worker rolls back failed installs and rejects concurrent host/plugin updates", async t => {
 const f = fixture(t, "fail"); f.set({ delay: 180 });
 const job = await startUpdateJob(f.config, { systemdRun: null });
 await assert.rejects(startUpdateJob(f.config, { systemdRun: null }), /安装任务/);
 assert.throws(() => acquireUpdateLock(f.config.directory, "plugin", "2.0.0"), /安装任务/);
 const result = await waitForUpdateJob(f.config.directory, job.id);
 assert.equal(result.ok, false); assert.equal(result.rolledBack, true, result.out); assert.equal(installed(f), "1.2.3");
});

test("stale worker is reported as interrupted and recovery data blocks new mutations", t => {
 const f = fixture(t);
 writeJsonAtomic(path.join(f.config.directory, "update-state.json"), { id: "old", inProgress: true, stage: "installing", owner: { pid: 2147483647 }, backup: "/fixture/retained" });
 const state = readUpdateStatus(f.config.directory);
 assert.equal(state.inProgress, false); assert.equal(state.stage, "interrupted"); assert.equal(state.needsRecovery, true);
 assert.throws(() => acquireUpdateLock(f.config.directory, "dsh", "2.0.0"), /需要恢复/);
});

test("an interrupted isolated check leaves no live recovery requirement", t => {
 const f = fixture(t);
 writeJsonAtomic(path.join(f.config.directory, "update-state.json"), {
  id: "old", kind: "dsh", inProgress: true, stage: "preflight", owner: { pid: 2147483647 }, installer: { pid: 2147483646 }
 });
 const state = readUpdateStatus(f.config.directory);
 assert.equal(state.stage, "interrupted");
 assert.equal(state.needsRecovery, false);
 assert.equal(lastUpdateFailure(f.config.directory).stage, "preflight");
 const lock = acquireUpdateLock(f.config.directory, "dsh", "2.0.0");
 releaseUpdateLock(f.config.directory, lock);
});

test("a clean success hides but keeps the stored failure report", t => {
 const f = fixture(t);
 const file = path.join(f.config.directory, "last-update-failure.json");
 const failed = { id: "old", kind: "dsh", target: "1.2.4", inProgress: false, stage: "failed", finishedAt: 100, result: { ok: false, error: "旧失败", out: "" } };
 recordUpdateFailure(f.config.directory, failed);
 assert.equal(lastUpdateFailure(f.config.directory).id, "old");
 assert(fs.existsSync(file));
 const success = { id: "new", kind: "dsh", target: "1.2.4", inProgress: false, stage: "installed", finishedAt: 200, result: { ok: true, installedVersion: "1.2.4" } };
 // A success already in update-state hides the old report but never deletes it.
 assert.equal(lastUpdateFailure(f.config.directory, success), null);
 recordUpdateFailure(f.config.directory, success);
 assert(fs.existsSync(file), "failure records are kept for the history");
 const history = updateFailureHistory(f.config.directory);
 assert.equal(history.length, 1);
 assert.equal(history[0].id, "old");
 assert.equal(history[0].superseded, false, "no installed version was supplied");
 // target <= installed is stale even without a recorded success.
 recordUpdateFailure(f.config.directory, failed);
 assert.equal(lastUpdateFailure(f.config.directory, { inProgress: false, stage: "idle" }, { dsh: "1.2.4" }), null);
 assert.equal(lastUpdateFailure(f.config.directory, { inProgress: false, stage: "idle" }, { dsh: "1.3.0" }), null);
 assert.equal(updateFailureHistory(f.config.directory, { installed: { dsh: "1.3.0" } })[0].superseded, true);
 // A target that is still newer than the installation is the current failure.
 assert.equal(lastUpdateFailure(f.config.directory, { inProgress: false, stage: "idle" }, { dsh: "1.0.0" }).id, "old");
 // A running attempt must not surface the previous failure.
 assert.equal(lastUpdateFailure(f.config.directory, { inProgress: true, stage: "preflight" }), null);
});

test("durable locks serialize updates and detect Linux PID reuse", t => {
 const f = fixture(t);
 const lock = acquireUpdateLock(f.config.directory, "plugin", "2.0.0");
 assert.throws(() => acquireUpdateLock(f.config.directory, "dsh", "2.0.0"), /安装任务/);
 releaseUpdateLock(f.config.directory, { id: "unrelated" }); assert(fs.existsSync(path.join(f.config.directory, "update.lock")));
 releaseUpdateLock(f.config.directory, lock); assert(!fs.existsSync(path.join(f.config.directory, "update.lock")));
 if (process.platform === "linux") assert.equal(ownerAlive({ ...processIdentity(), fingerprint: "wrong" }), false);
});

test("stale primary and reclamation locks can both be recovered", t => {
 const f=fixture(t); const lockFile=path.join(f.config.directory,"update.lock");
 const stale={id:"stale-owner",owner:{pid:2147483647},startedAt:0};
 writeJsonAtomic(lockFile,stale); writeJsonAtomic(`${lockFile}.reclaim`,stale);
 fs.utimesSync(lockFile,new Date(0),new Date(0)); fs.utimesSync(`${lockFile}.reclaim`,new Date(0),new Date(0));
 const lock=acquireUpdateLock(f.config.directory,"dsh","2.0.0");
 assert.equal(JSON.parse(fs.readFileSync(lockFile,"utf8")).id,lock.id);
 assert(!fs.existsSync(`${lockFile}.reclaim`)); assert(!fs.existsSync(`${lockFile}.reclaim.reclaim`));
 releaseUpdateLock(f.config.directory,lock);
});

test("legacy empty and nested stale reclaim locks are recovered without deleting live guards", t => {
 const f=fixture(t); const file=path.join(f.config.directory,"update.lock");
 const stale={id:"stale",owner:{pid:2147483647}};
 writeJsonAtomic(file,stale); fs.utimesSync(file,new Date(0),new Date(0));
 const live={id:"active-reclaimer",owner:processIdentity()};
 writeJsonAtomic(`${file}.reclaim`,live); fs.utimesSync(`${file}.reclaim`,new Date(0),new Date(0));
 assert.throws(()=>acquireUpdateLock(f.config.directory,"plugin","2.0.0"),/安装任务/);
 assert.equal(readJson(`${file}.reclaim`).id,live.id);
 fs.writeFileSync(`${file}.reclaim`,"");
 assert.throws(()=>acquireUpdateLock(f.config.directory,"plugin","2.0.0"),/安装任务/,"fresh empty records may still be initializing");
 for(const suffix of [".reclaim",".reclaim.reclaim"]) { fs.writeFileSync(file+suffix,""); fs.utimesSync(file+suffix,new Date(0),new Date(0)); }
 const lock=acquireUpdateLock(f.config.directory,"plugin","2.0.0");
 assert(!fs.existsSync(`${file}.reclaim`)); assert(!fs.existsSync(`${file}.reclaim.reclaim`));
 releaseUpdateLock(f.config.directory,lock);
});

test("concurrent stale-lock contenders leave exactly one live owner", async t => {
 const f=fixture(t); const file=path.join(f.config.directory,"update.lock");
 for(const suffix of ["",".reclaim"]) { writeJsonAtomic(file+suffix,{id:"stale",owner:{pid:2147483647}}); fs.utimesSync(file+suffix,new Date(0),new Date(0)); }
 const module=new URL("../lib/update-state.mjs",import.meta.url).href;
 const children=[];
 t.after(async()=>{await Promise.all(children.map(child=>new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)return resolve();child.once("close",resolve);child.kill();})));});
 const outcomes=[];
 for(let i=0;i<6;i++) {
  const child=spawn(process.execPath,["--input-type=module","-e",`import fs from 'node:fs';import path from 'node:path';import {acquireUpdateLock,sleep} from ${JSON.stringify(module)};const [directory,base,index]=process.argv.slice(1);fs.writeFileSync(path.join(base,'ready-'+index),'');while(!fs.existsSync(path.join(base,'go')))await sleep(10);try{const lock=acquireUpdateLock(directory,'dsh','2.0.0');console.log(JSON.stringify({won:true,id:lock.id,pid:process.pid}));setInterval(()=>{},1000);}catch(error){console.log(JSON.stringify({won:false,error:error.message}));}`,f.config.directory,f.base,String(i)],{stdio:["ignore","pipe","pipe"]});
  children.push(child); let output=""; let errors="";
  child.stderr.on("data",b=>{errors+=b;});
  outcomes.push(new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(new Error(`contender timed out: ${errors}`)),10000);
   child.stdout.on("data",b=>{output+=b;if(output.includes("\n")){clearTimeout(timer);resolve(JSON.parse(output.trim()));}});
   child.once("error",error=>{clearTimeout(timer);reject(error);});
  }));
 }
 await until(()=>children.every((_,i)=>fs.existsSync(path.join(f.base,`ready-${i}`))));
 fs.writeFileSync(path.join(f.base,"go"),"");
 const results=await Promise.all(outcomes); const winners=results.filter(result=>result.won);
 assert.equal(winners.length,1,JSON.stringify(results));
 assert.equal(readJson(file).id,winners[0].id); assert(ownerAlive({pid:winners[0].pid}));
});

for(const mode of ["recorded", "legacy-auto", "legacy-profile"]) test(`interrupted plugin recovery verifies the installed package (${mode})`,async t=>{
 const f=fixture(t); const {recoverUpdate}=await import("../lib/update-recovery.mjs");
 const profiles=path.join(path.dirname(f.config.directory),"profiles","web");
 const root=path.join(profiles,"node_modules","@yannzhou","dsh-about");
 fs.mkdirSync(path.join(root,"lib"),{recursive:true});
 fs.writeFileSync(path.join(root,"package.json"),JSON.stringify({name:"@yannzhou/dsh-about",version:"1.8.3",type:"module",main:"./lib/index.js",exports:{"./client":"./lib/client.js"},dsh:{bundle:{patch:"./cordis.patch.yml"}}}));
 fs.writeFileSync(path.join(root,"lib/index.js"),"export const plugin = true;\n");
 fs.writeFileSync(path.join(root,"lib/client.js"),"window.__ModuleLoader__.load({});\n");
 fs.writeFileSync(path.join(root,"cordis.patch.yml"),"fixture\n");
 fs.writeFileSync(path.join(profiles,"package.json"),JSON.stringify({dependencies:{"@yannzhou/dsh-about":"1.8.3"}}));
 const id="1234567890abcdef12345678";
 writeJsonAtomic(path.join(f.config.directory,"update-state.json"),{id,kind:"plugin",target:"1.8.3",inProgress:true,stage:"installing",owner:{pid:2147483647},installer:{pid:2147483646},...(mode==="recorded"?{plugin:{profile:"web",key:"@yannzhou/dsh-about",name:"@yannzhou/dsh-about"}}:{})});
 const interrupted=readUpdateStatus(f.config.directory); assert.equal(interrupted.needsRecovery,true); assert.equal(interrupted.backup,undefined);
 assert.throws(()=>acquireUpdateLock(f.config.directory,"dsh","2.0.0"),/需要恢复/);
 let result;
 if(mode==="legacy-profile") {
  const other=path.join(path.dirname(profiles),"coding");fs.mkdirSync(other);fs.copyFileSync(path.join(profiles,"package.json"),path.join(other,"package.json"));
  const {fileURLToPath}=await import("node:url");
  const command=spawnSync(process.execPath,[fileURLToPath(new URL("../scripts/recover-update.mjs",import.meta.url)),"--profile","web"],{env:{...process.env,DSH_HOME:path.dirname(f.config.directory)},encoding:"utf8",timeout:10000});
  assert.equal(command.status,0,command.stderr);assert.match(command.stdout,/web.*1\.8\.3/);
  result={ok:true,version:readUpdateStatus(f.config.directory).result.installedVersion};
 } else result=await recoverUpdate(f.config.directory);
 assert.equal(result.ok,true,result.error); assert.equal(result.version,"1.8.3");
 const state=readUpdateStatus(f.config.directory); assert.equal(state.stage,"recovered"); assert.equal(state.needsRecovery,false);
 assert(!fs.existsSync(path.join(f.config.directory,"update.lock")));
 const next=acquireUpdateLock(f.config.directory,"plugin","2.0.0");releaseUpdateLock(f.config.directory,next);
});

for(const invalid of ["entry", "dependency", "client"]) test(`plugin recovery rejects invalid ${invalid} and can retry after repair`,async t=>{
 const f=fixture(t); const {recoverUpdate}=await import("../lib/update-recovery.mjs");
 const root=path.join(path.dirname(f.config.directory),"profiles","web","node_modules","@yannzhou","dsh-about");
 fs.mkdirSync(root,{recursive:true}); fs.writeFileSync(path.join(root,"package.json"),JSON.stringify({name:"@yannzhou/dsh-about",version:"1.8.3",type:"module",main:"./index.js",exports:{"./client":"./client.js"},dsh:{bundle:{patch:"./cordis.patch.yml"}}}));
 fs.writeFileSync(path.join(path.dirname(path.dirname(path.dirname(root))),"package.json"),JSON.stringify({dependencies:{"@yannzhou/dsh-about":"1.8.3"}}));
 fs.writeFileSync(path.join(root,"client.js"),invalid==="client"?"function (":"window.__ModuleLoader__.load({});");
 fs.writeFileSync(path.join(root,"cordis.patch.yml"),"fixture\n");
 if(invalid!=="entry")fs.writeFileSync(path.join(root,"index.js"),invalid==="dependency"?"import './missing.mjs';":"export const name='dsh-about';");
 writeJsonAtomic(path.join(f.config.directory,"update-state.json"),{id:"1234567890abcdef12345678",kind:"plugin",target:"1.8.3",inProgress:true,owner:{pid:2147483647},installer:{pid:2147483646},plugin:{profile:"web",key:"@yannzhou/dsh-about",name:"@yannzhou/dsh-about"}});
 const result=await recoverUpdate(f.config.directory); assert.equal(result.ok,false);
 assert.equal(readUpdateStatus(f.config.directory).needsRecovery,true);
 assert.match(readUpdateStatus(f.config.directory).result.error,/未解除更新阻塞/);
 assert.throws(()=>acquireUpdateLock(f.config.directory,"plugin","2.0.0"),/需要恢复/);
 fs.writeFileSync(path.join(root,"index.js"),"export const name='dsh-about';");fs.writeFileSync(path.join(root,"client.js"),"window.__ModuleLoader__.load({});");
 const repaired=await recoverUpdate(f.config.directory);assert.equal(repaired.ok,true,repaired.error);
 assert.equal(readUpdateStatus(f.config.directory).needsRecovery,false);
});

for(const live of ["owner", "installer"]) test(`plugin recovery refuses a live ${live}`,async t=>{
 const f=fixture(t);const {recoverUpdate}=await import("../lib/update-recovery.mjs");
 const state={id:"1234567890abcdef12345678",kind:"plugin",target:"1.8.3",inProgress:false,needsRecovery:true,owner:{pid:2147483647},installer:{pid:2147483646},[live]:processIdentity()};
 writeJsonAtomic(path.join(f.config.directory,"update-state.json"),state);
 await assert.rejects(recoverUpdate(f.config.directory),/仍在运行/);
 assert.deepEqual(readUpdateStatus(f.config.directory),state);
});

test("legacy plugin recovery requires an explicit profile when installs are ambiguous",async t=>{
 const f=fixture(t); const {recoverUpdate}=await import("../lib/update-recovery.mjs");
 for(const profile of ["web","coding"]) { const dir=path.join(path.dirname(f.config.directory),"profiles",profile); fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,"package.json"),JSON.stringify({dependencies:{"@yannzhou/dsh-about":"1.8.2"}})); }
 writeJsonAtomic(path.join(f.config.directory,"update-state.json"),{id:"1234567890abcdef12345678",kind:"plugin",target:"1.8.3",inProgress:true,owner:{pid:2147483647},installer:{pid:2147483646}});
 await assert.rejects(recoverUpdate(f.config.directory),/无法唯一确定/);
});

test("nonzero systemd dispatcher cancels launch even when a ready file exists", async t => {
 const f = fixture(t); const readyFile = path.join(f.base, "ready.json"); writeJsonAtomic(readyFile, { ready: true });
 let captured;
 const spawnImpl = (command, args) => { captured={command,args}; const child = new EventEmitter(); child.stderr = new EventEmitter(); child.stderr.destroy=()=>{}; child.unref=()=>{}; queueMicrotask(()=>child.emit("close", 1)); return child; };
 await assert.rejects(launchBackground("fixture.mjs", [], { directory: f.base, readyFile, systemdRun: "fake-systemd", timeoutMs: 200, spawnImpl, env: { SECRET_TOKEN: "do-not-expose" } }), /exit=1/);
 assert(!JSON.stringify(captured).includes("do-not-expose"));
 assert(!fs.readdirSync(f.base).some(n => n.startsWith("launch-")));
});

test("dispatcher startup timeout cancels the unconsumed credential payload", async t => {
 const f = fixture(t);
 const spawnImpl = () => { const child = new EventEmitter(); child.unref=()=>{}; return child; };
 await assert.rejects(launchBackground("fixture.mjs", [], { directory: f.base, readyFile: path.join(f.base,"absent.json"), systemdRun: "fake-systemd", timeoutMs: 60, spawnImpl }), /超时/);
 assert(!fs.readdirSync(f.base).some(n=>n.startsWith("launch-")));
});

test("snapshot rejects a backup directory inside the installation", t => {
 const f=fixture(t); assert.throws(()=>snapshotInstall(f.context,f.installRoot),/不能位于/);
});

test("snapshot preserves dependency cycles entirely inside the backup", {skip:process.platform==="win32"}, async t=>{
 const f=fixture(t); fs.mkdirSync(path.join(f.installRoot,"deps")); fs.symlinkSync(f.installRoot,path.join(f.installRoot,"deps","self"),"dir");
 const saved=snapshotInstall(f.context,f.config.backupDir);
 assert.equal(fs.realpathSync(path.join(saved.snapshot,"deps","self")),fs.realpathSync(saved.snapshot));
 const result=await restoreSnapshot(f.context,saved); assert.equal(result.ok,true,result.error);
 assert.equal(fs.realpathSync(path.join(f.installRoot,"deps","self")),fs.realpathSync(f.installRoot));
});

test("secure bootstrap preserves custom env through a clean systemd manager environment", async t=>{
 const f=fixture(t); const readyFile=path.join(f.base,"env-ready.json"); const script=path.join(f.base,"env-worker.mjs");
 fs.writeFileSync(script,`import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(readyFile)},JSON.stringify({ready:true,registry:process.env.npm_config_registry,home:process.env.DSH_HOME,proxy:process.env.HTTPS_PROXY,custom:process.env.DSH_FIXTURE_ENV}));setInterval(()=>{},1000);`);
 let worker; let captured;
 const spawnImpl=(command,args)=>{
  captured=args; const index=args.indexOf(process.execPath);
  worker=spawn(process.execPath,args.slice(index+1),{env:{PATH:path.dirname(process.execPath)},detached:true,stdio:"ignore"});
  const launcher=new EventEmitter();launcher.unref=()=>{};
  queueMicrotask(()=>launcher.emit("close",0)); return launcher;
 };
 t.after(()=>worker?.kill());
 const env={PATH:process.env.PATH,npm_config_registry:"https://fixture.invalid/",DSH_HOME:path.join(f.base,"custom home"),HTTPS_PROXY:"https://fixture-proxy.invalid/",DSH_FIXTURE_ENV:"preserved-secret"};
 const ready=await launchBackground(script,[],{directory:f.base,readyFile,systemdRun:"fake-systemd",spawnImpl,env});
 assert.equal(ready.registry,env.npm_config_registry);assert.equal(ready.home,env.DSH_HOME);assert.equal(ready.proxy,env.HTTPS_PROXY);assert.equal(ready.custom,env.DSH_FIXTURE_ENV);
 assert(!JSON.stringify(captured).includes("preserved-secret"));
});

test("killed-worker snapshot can be recovered explicitly after all writers stop", async t=>{
 const f=fixture(t); const {recoverUpdate}=await import("../lib/update-recovery.mjs");
 const saved=snapshotInstall(f.context,f.config.backupDir); fs.writeFileSync(path.join(f.installRoot,"package.json"),"broken");
 const id="1234567890abcdef12345678";
 writeJsonAtomic(path.join(f.config.directory,"jobs",id,"config.json"),f.config);
 writeJsonAtomic(path.join(f.config.directory,"update-state.json"),{id,inProgress:true,stage:"installing",owner:{pid:2147483647},backup:saved.snapshot});
 const result=await recoverUpdate(f.config.directory); assert.equal(result.ok,true,result.error); assert.equal(installed(f),"1.2.3");
 assert.equal(readUpdateStatus(f.config.directory).needsRecovery,false); assert(!fs.existsSync(path.join(f.config.directory,"update.lock")));
});

test("recovery clears a missing snapshot when the live tree is already the pre-update version", async t=>{
 const f=fixture(t); const {recoverUpdate}=await import("../lib/update-recovery.mjs");
 const id="1234567890abcdef12345678";
 writeJsonAtomic(path.join(f.config.directory,"jobs",id,"config.json"),f.config);
 writeJsonAtomic(path.join(f.config.directory,"update-state.json"),{id,kind:"dsh",target:"1.2.4",currentVersion:"1.2.3",inProgress:true,stage:"rolling-back",owner:{pid:2147483647},backup:path.join(f.config.backupDir,"dsh-1.2.3-missing")});
 const result=await recoverUpdate(f.config.directory);
 assert.equal(result.ok,true,result.error);
 assert.equal(installed(f),"1.2.3");
 const state=readUpdateStatus(f.config.directory); assert.equal(state.needsRecovery,false);
});

test("manual recovery refuses a live update owner", async t=>{
 const f=fixture(t);const {recoverUpdate}=await import("../lib/update-recovery.mjs");const saved=snapshotInstall(f.context,f.config.backupDir);
 writeJsonAtomic(path.join(f.config.directory,"update-state.json"),{id:"1234567890abcdef12345678",inProgress:false,needsRecovery:true,owner:processIdentity(),backup:saved.snapshot});
 await assert.rejects(recoverUpdate(f.config.directory),/仍在运行/);assert(fs.existsSync(saved.snapshot));
});

test("systemd timeout awaits unit stop confirmation before settling", async t=>{
 let confirmed=false;
 const result=await runCommand(process.execPath,["-e","setInterval(()=>{},1000)"],{unit:"fixture-only",timeoutMs:80,graceMs:30,killWaitMs:1000,stopUnit:async()=>{await sleep(100);confirmed=true;return true;}});
 assert.equal(confirmed,true);assert.equal(result.timedOut,true);assert.equal(result.stopped,true);
});

test("failed unit stop prevents rollback authorization", async()=>{
 const result=await runCommand(process.execPath,["-e","setInterval(()=>{},1000)"],{unit:"fixture-only",timeoutMs:80,graceMs:30,killWaitMs:1000,stopUnit:async()=>false});
 assert.equal(result.stopped,false);assert.equal(result.ok,false);
});

test("npm transient service gets pinned config despite a clean manager environment",{skip:process.platform==="win32"},async t=>{
 const f=fixture(t);const dispatcher=path.join(f.base,"fake-systemd-run");
 fs.writeFileSync(dispatcher,`#!${process.execPath}\nconst{spawn}=require('node:child_process');const args=process.argv.slice(2);const index=args.indexOf(${JSON.stringify(process.execPath)});const child=spawn(args[index],args.slice(index+1),{env:{PATH:${JSON.stringify(path.dirname(process.execPath))}},stdio:'inherit'});child.on('error',()=>{process.exitCode=1;});child.on('close',c=>{process.exitCode=c??1;});`,{mode:0o755});
 const jobDir=path.join(f.base,"job");fs.mkdirSync(jobDir);
 const systemctl=path.join(f.base,"fake-systemctl");fs.writeFileSync(systemctl,`#!${process.execPath}\nconsole.log("ActiveState=inactive\\nLoadState=not-found");`,{mode:0o755});
 const result=await runUpdateTransaction({...f.config,systemdRun:dispatcher,jobDir,processOptions:{systemctl},lock:{id:"1234567890abcdef12345678"}});
 assert.equal(result.ok,true,result.out);
 const call=JSON.parse(fs.readFileSync(f.calls,"utf8").trim());assert.equal(call.registry,f.config.registry);assert.equal(call.prefix,f.prefix);
 assert.equal(fs.readdirSync(jobDir).length,0,"npm credential payload is removed");
});

test("watchdog acknowledges initialization before any host exit",async t=>{
 const f=makeFixture(); const readyFile=path.join(f.base,"watchdog-ready.json");
 t.after(async()=>{
  const owner=readJson(readyFile);
  if(ownerAlive(owner)) {
   try { process.kill(owner.pid,"SIGTERM"); } catch(error) { if(error.code!=="ESRCH") throw error; }
   await until(()=>!ownerAlive(owner));
  }
  // The watchdog can still write its initial log after acknowledging readiness.
  // Stop it before deleting the fixture, including on Windows / Node 18.
  f.cleanup();
 });
 const watchdog=new URL("../bin/dsh-watchdog.mjs",import.meta.url);
 const {fileURLToPath}=await import("node:url");
 const ready=await launchBackground(fileURLToPath(watchdog),["once"],{directory:f.base,readyFile,systemdRun:null,env:{...process.env,DSH_HOME:f.base,DSH_WATCH_PID:String(process.pid),DSH_WATCH_PORT:"9",DSH_WATCH_NO_SYSTEMD:"1",DSH_WATCH_READY:readyFile}});
 assert.equal(ready.ready,true);assert(ownerAlive({pid:ready.pid}));
});

test("independent update and watchdog relaunch a temporary service after host death",async t=>{
 const f=makeFixture();f.set({delay:250});
 const serverScript=path.join(f.base,"temporary-server.mjs");
 const oldRecord=path.join(f.base,"old-server.json"),newRecord=path.join(f.base,"new-server.json");
 fs.writeFileSync(serverScript,`import http from 'node:http';import fs from 'node:fs';const server=http.createServer((q,r)=>r.end('fixture'));server.listen(Number(process.argv[2]),'127.0.0.1',()=>fs.writeFileSync(process.argv[3],JSON.stringify({pid:process.pid,port:server.address().port})));`);
 const old=spawn(process.execPath,[serverScript,"0",oldRecord],{stdio:"ignore"});
 let watchdogPid;
 t.after(()=>{old.kill();const restarted=readJson(newRecord);if(restarted?.pid){try{process.kill(restarted.pid,"SIGTERM");}catch{}}if(watchdogPid){try{process.kill(watchdogPid,"SIGTERM");}catch{}}f.cleanup();});
 await until(()=>fs.existsSync(oldRecord));const oldInfo=readJson(oldRecord);
 const previous={DSH_WATCH_NO_SYSTEMD:process.env.DSH_WATCH_NO_SYSTEMD,DSH_WATCH_COUNTDOWN:process.env.DSH_WATCH_COUNTDOWN,DSH_WATCH_START_TIMEOUT:process.env.DSH_WATCH_START_TIMEOUT,DSH_HOME:process.env.DSH_HOME};
 Object.assign(process.env,{DSH_WATCH_NO_SYSTEMD:"1",DSH_WATCH_COUNTDOWN:"0",DSH_WATCH_START_TIMEOUT:"5",DSH_HOME:path.join(f.base,"dsh-home")});
 let job;
 try{job=await startUpdateJob({...f.config,attempt:"fixture-attempt",restart:{pid:old.pid,port:oldInfo.port,argv:[process.execPath,serverScript,String(oldInfo.port),newRecord],hostNonce:"fixture-old-host"}},{systemdRun:null});}
 finally{for(const [key,value]of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
 await until(()=>fs.existsSync(path.join(f.base,"started")));old.kill("SIGKILL");
 const result=await waitForUpdateJob(f.config.directory,job.id);assert.equal(result.ok,true,result.out);assert.equal(result.restarting,true,result.lastRestartError);
 const persisted=readJson(path.join(f.config.directory,"update-state.json"));
 assert.equal(persisted.attempt,"fixture-attempt");
 assert.equal(persisted.restart.phase,"armed");
 assert.equal(persisted.restart.attempt,"fixture-attempt");
 assert.equal(persisted.restart.fromNonce,"fixture-old-host");
 assert.equal(persisted.restart.target,f.config.target);
 watchdogPid=readJson(path.join(f.config.directory,"jobs",job.id,"watchdog-ready.json"))?.pid;
 await until(()=>fs.existsSync(newRecord),10000);
 const restarted=readJson(newRecord);assert.notEqual(restarted.pid,old.pid);assert.equal(restarted.port,oldInfo.port);assert.equal(installed(f),"1.2.4");
});

test("CLI verification uses the host Node even when PATH selects another node",{skip:process.platform==="win32"},async t=>{
 const f=fixture(t);const otherBin=path.join(f.base,"other-node-bin");fs.mkdirSync(otherBin);
 fs.writeFileSync(path.join(otherBin,"node"),"#!/bin/sh\necho 9.9.9\n",{mode:0o755});
 const result=await verifyInstall(f.context,"1.2.3","",{env:{...process.env,PATH:otherBin}});
 assert.equal(result.ok,true,result.out);
});

// 本用例模拟 systemd 瞬态环境（DSH_WATCH_IN_TRANSIENT=1）下不被旧标记误导的裸拉起，
// 该 cgroup 判定只存在于 Linux；Windows 与 macOS 没有 systemd-run 瞬态机制。
test("watchdog ignores a stale transient flag and raw-launches with preserved environment",{skip:process.platform!=="linux"},async t=>{
 const f=makeFixture();const readyFile=path.join(f.base,"raw-watch-ready.json"),record=path.join(f.base,"raw-service.json");
 const fakeBin=path.join(f.base,"fake-bin");fs.mkdirSync(fakeBin);
 fs.writeFileSync(path.join(fakeBin,"systemctl"),`#!${process.execPath}\nconsole.log('unknown');process.exitCode=3;`,{mode:0o755});
 const script=path.join(f.base,"raw-server.mjs");fs.writeFileSync(script,`import http from 'node:http';import fs from 'node:fs';const server=http.createServer((q,r)=>r.end('fixture'));server.listen(0,'127.0.0.1',()=>fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({pid:process.pid,home:process.env.DSH_HOME,custom:process.env.DSH_FIXTURE_ENV})));`);
 let watchdogPid;
 t.after(()=>{for(const pid of [watchdogPid,readJson(record)?.pid]){if(pid){try{process.kill(pid,'SIGTERM');}catch{}}}f.cleanup();});
 const {fileURLToPath}=await import('node:url');
 const ready=await launchBackground(fileURLToPath(new URL('../bin/dsh-watchdog.mjs',import.meta.url)),['once'],{directory:f.base,readyFile,systemdRun:null,env:{...process.env,PATH:fakeBin+path.delimiter+process.env.PATH,DSH_HOME:f.base,DSH_FIXTURE_ENV:'preserved-private-env',DSH_WATCH_NO_SYSTEMD:'0',DSH_WATCH_IN_TRANSIENT:'1',DSH_WATCH_PID:'0',DSH_WATCH_PORT:'9',DSH_WATCH_COUNTDOWN:'0',DSH_WATCH_READY:readyFile,DSH_WATCH_ARGV:JSON.stringify([process.execPath,script])}});
 watchdogPid=ready.pid;await until(()=>fs.existsSync(record),10000);
 assert.equal(readJson(record).home,f.base);assert.equal(readJson(record).custom,'preserved-private-env');
});

test("pruneBackups keeps the newest snapshot and removes older successful ones", t => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-prune-backups-"));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const names = ["dsh-1.0.0-1-1", "dsh-1.0.1-2-2", "dsh-1.0.2-3-3"];
	for (const [index, name] of names.entries()) {
		const dir = path.join(base, name);
		fs.mkdirSync(dir);
		const time = new Date(Date.now() - (names.length - index) * 1000);
		fs.utimesSync(dir, time, time);
	}
	fs.mkdirSync(path.join(base, "unrelated"));
	assert.equal(pruneBackups(base, { keep: 1 }), 2);
	assert.deepEqual(fs.readdirSync(base).sort(), ["dsh-1.0.2-3-3", "unrelated"]);
});

test("pruneJobDirectories keeps recent job folders and protects the current one", t => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-prune-jobs-"));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const jobs = path.join(base, "jobs");
	fs.mkdirSync(jobs);
	for (const name of ["old", "current", "recent", "failed"]) fs.mkdirSync(path.join(jobs, name));
	writeJsonAtomic(path.join(jobs, "failed", "failure.json"), { id: "failed", finishedAt: Date.now() });
	const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
	fs.utimesSync(path.join(jobs, "old"), old, old);
	fs.utimesSync(path.join(jobs, "failed"), old, old);
	assert.equal(pruneJobDirectories(base, { keep: 1, exclude: ["current"] }), 1);
	assert.deepEqual(fs.readdirSync(jobs).sort(), ["current", "failed", "recent"]);
});

test("a job can be claimed by only one worker", t => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-claim-"));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const lock = acquireUpdateLock(base, "dsh", "2.0.0");
	fs.mkdirSync(path.join(base, "jobs", lock.id), { recursive: true });
	claimUpdateLock(base, lock);
	assert.throws(() => claimUpdateLock(base, lock), /已被另一个 worker 领取/);
	releaseUpdateLock(base, lock);
});

test("Linux ownerAlive rejects a reused PID with a different starttime fingerprint", { skip: process.platform !== "linux" }, () => {
	assert.equal(ownerAlive({ pid: 1, fingerprint: "not-the-real-starttime" }), false);
});

test("root-owned install prefix is rejected before snapshotting without needsRecovery", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
	const f = fixture(t);
	const mode = fs.statSync(f.prefix).mode;
	fs.chmodSync(f.prefix, 0o555);
	try {
		const result = await runUpdateTransaction({ ...f.config, preflight: false, restart: null });
		assert.equal(result.ok, false);
		assert.notEqual(result.needsRecovery, true, "权限失败不能把用户锁进恢复流程");
		assert.match(result.error, /没有写权限/);
		assert.equal(installed(f), "1.2.3", "原安装未被改动");
		assert.equal(fs.existsSync(f.config.backupDir), false, "未创建快照");
	} finally {
		fs.chmodSync(f.prefix, mode);
	}
});

test("recovery clears an interrupted pre-install state without a snapshot", async t => {
	const f = fixture(t);
	const { recoverUpdate } = await import("../lib/update-recovery.mjs");
	writeJsonAtomic(path.join(f.config.directory, "update-state.json"), {
		id: "1234567890abcdef12345678", kind: "dsh", target: "1.2.4", currentVersion: "1.2.3",
		inProgress: false, needsRecovery: true, owner: { pid: 2147483647 }
	});
	const result = await recoverUpdate(f.config.directory);
	assert.equal(result.ok, true);
	assert.equal(result.recovered, true);
	const state = readUpdateStatus(f.config.directory);
	assert.equal(state.needsRecovery, false);
	assert.equal(state.stage, "recovered");
	const lock = acquireUpdateLock(f.config.directory, "dsh", "1.2.4");
	releaseUpdateLock(f.config.directory, lock);
});
