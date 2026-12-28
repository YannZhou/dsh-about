import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DATA_DIR, cleanup } from "./helpers/env.mjs";
import { importHost, startHost, request } from "./helpers/host.mjs";
import { acquireUpdateLock, releaseUpdateLock, writeJsonAtomic, readJson, processIdentity } from "../lib/update-state.mjs";
import { readCleanUpSettings, writeCleanUpSettings, listBackupSnapshots, applyCleanUpPolicies } from "../lib/cleanup.mjs";
import { normalizeCleanUpSettings, diagnosticExpired } from "../lib/cleanup-policy.mjs";
import { lastUpdateFailure, updateFailureHistory, recordUpdateFailure } from "../lib/update-diagnostics.mjs";

const host = await startHost(await importHost());
const hostStartedAt = Date.now();
test.after(async () => { await host.close(); cleanup(); });

function tempDir(t, name) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-cleanup-${name}-`));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeSnapshot(dir, version, time) {
	const folder = path.join(dir, "backups", `dsh-${version}-${time}-${process.pid}`);
	fs.mkdirSync(folder, { recursive: true });
	return folder;
}

test("cleanup settings default to a 30-day diagnostic retention and keeping one snapshot", (t) => {
	const dir = tempDir(t, "defaults");
	assert.deepEqual(readCleanUpSettings(dir), { diagnosticRetention: "30d", backupKeep: 1 });
	writeCleanUpSettings(dir, { diagnosticRetention: "7d", backupKeep: 2 });
	assert.deepEqual(readCleanUpSettings(dir), { diagnosticRetention: "7d", backupKeep: 2 });
	writeCleanUpSettings(dir, { diagnosticRetention: "bogus", backupKeep: 9 });
	assert.deepEqual(readCleanUpSettings(dir), { diagnosticRetention: "7d", backupKeep: 2 }, "ignored invalid fields must not reset valid choices");
});

test("diagnostic expiry follows today, 7 days, 30 days and never", () => {
	const now = new Date(2026, 5, 11, 12).getTime();
	const recent = now - 2 * 60 * 1000;
	const old40 = now - 40 * 24 * 60 * 60 * 1000;
	assert.equal(diagnosticExpired(old40, { diagnosticRetention: "today" }, now), true);
	assert.equal(diagnosticExpired(old40, { diagnosticRetention: "7d" }, now), true);
	assert.equal(diagnosticExpired(old40, { diagnosticRetention: "30d" }, now), true);
	assert.equal(diagnosticExpired(old40, { diagnosticRetention: "never" }, now), false);
	assert.equal(diagnosticExpired(recent, { diagnosticRetention: "today" }, now + 1 * 24 * 60 * 60 * 1000), true);
	assert.equal(diagnosticExpired(recent, { diagnosticRetention: "today" }, now), false);
	assert.equal(diagnosticExpired(recent, { diagnosticRetention: "7d" }, now), false);
	assert.equal(diagnosticExpired(recent, { diagnosticRetention: "30d" }, now), false);
	assert.equal(diagnosticExpired(0, { diagnosticRetention: "today" }, now), false, "records without a timestamp are kept");
	assert.equal(diagnosticExpired(Number.MAX_VALUE, { diagnosticRetention: "today" }, now), false, "invalid dates are conservatively kept");
	assert.deepEqual(normalizeCleanUpSettings({ diagnosticRetention: "7d", backupKeep: 2 }), { diagnosticRetention: "7d", backupKeep: 2 });
});

test("today retention follows the local calendar day across local midnight", () => {
	const beforeMidnight = new Date(2026, 5, 10, 23, 50).getTime();
	const afterMidnight = new Date(2026, 5, 11, 0, 10).getTime();
	assert.equal(diagnosticExpired(beforeMidnight, { diagnosticRetention: "today" }, afterMidnight), true);
	assert.equal(diagnosticExpired(afterMidnight, { diagnosticRetention: "today" }, afterMidnight), false);
	assert.equal(diagnosticExpired(afterMidnight, { diagnosticRetention: "today" }, beforeMidnight), false);
	for (const days of [7, 30]) {
		const cutoff = afterMidnight - days * 86_400_000;
		assert.equal(diagnosticExpired(cutoff, { diagnosticRetention: days + "d" }, afterMidnight), false);
		assert.equal(diagnosticExpired(cutoff - 1, { diagnosticRetention: days + "d" }, afterMidnight), true);
	}
});

test("snapshots list versions and creation times newest first and mark which stay", (t) => {
	const dir = tempDir(t, "snapshots");
	makeSnapshot(dir, "0.3.0-rc.3", 1797000000000);
	makeSnapshot(dir, "0.4.0-alpha.1", 1798349814593);
	makeSnapshot(dir, "0.4.0-rc.1", 1799000000000);
	writeCleanUpSettings(dir, { backupKeep: 2 });
	const list = listBackupSnapshots(dir);
	assert.deepEqual(list.map((item) => item.version), ["0.4.0-rc.1", "0.4.0-alpha.1", "0.3.0-rc.3"]);
	assert.deepEqual(list.map((item) => item.kept), [true, true, false]);
	assert.equal(list[0].createdAt, 1799000000000);
});

test("cleanup applies retention policies, removes expired failures, and preserves active recovery data", (t) => {
	const dir = tempDir(t, "apply");
	const now = 1799000000000;
	makeSnapshot(dir, "0.2.0", now - 9000);
	makeSnapshot(dir, "0.3.0", now - 6000);
	makeSnapshot(dir, "0.4.0", now - 3000);
	const jobs = path.join(dir, "jobs");
	writeJsonAtomic(path.join(jobs, "old-job", "failure.json"), { id: "old-job", target: "0.2.0", finishedAt: now - 40 * 24 * 60 * 60 * 1000, stage: "preflight", summary: "old" });
	writeJsonAtomic(path.join(jobs, "recent-job", "failure.json"), { id: "recent-job", target: "0.4.0", finishedAt: now - 2 * 24 * 60 * 60 * 1000, stage: "preflight", summary: "recent" });
	writeJsonAtomic(path.join(dir, "last-update-failure.json"), { id: "old-job", target: "0.2.0", finishedAt: now - 40 * 24 * 60 * 60 * 1000, stage: "preflight", summary: "old" });
	writeCleanUpSettings(dir, { diagnosticRetention: "7d", backupKeep: 2 });
	const result = applyCleanUpPolicies(dir, { now });
	assert.equal(result.backupsRemoved, 1);
	assert.equal(result.diagnosticsRemoved, 2);
	assert.deepEqual(fs.readdirSync(path.join(dir, "backups")).sort(), ["dsh-0.3.0-1798999994000-" + process.pid, "dsh-0.4.0-1798999997000-" + process.pid]);
	assert(!fs.existsSync(path.join(jobs, "old-job")), "expired failure job directory is removed whole");
	assert(fs.existsSync(path.join(jobs, "recent-job", "failure.json")), "recent failure stays");
	assert(!fs.existsSync(path.join(dir, "last-update-failure.json")));
	// An in-progress/待恢复任务存在时不删快照与诊断
	writeJsonAtomic(path.join(dir, "update-state.json"), { id: "active", inProgress: true, stage: "installing", owner: processIdentity() });
	makeSnapshot(dir, "0.1.0", now - 12000);
	const skipped = applyCleanUpPolicies(dir, { now });
	assert.equal(skipped.skipped, true);
	assert.equal(fs.readdirSync(path.join(dir, "backups")).length, 3);
});

test("diagnostics history respects the configured retention when read", (t) => {
	const dir = tempDir(t, "diagnostics");
	const now = Date.now();
	const old = { id: "old", kind: "dsh", target: "0.2.3-alpha.2", finishedAt: now - 40 * 24 * 60 * 60 * 1000, stage: "preflight", summary: "old failure", inProgress: false, result: { ok: false, failureStage: "preflight", out: "" } };
	const recent = { id: "recent", kind: "dsh", target: "0.4.0-rc.1", finishedAt: now - 2 * 24 * 60 * 60 * 1000, stage: "preflight", summary: "recent failure", inProgress: false, result: { ok: false, failureStage: "preflight", out: "" } };
	recordUpdateFailure(dir, old);
	recordUpdateFailure(dir, recent);
	writeCleanUpSettings(dir, { diagnosticRetention: "7d" });
	const history = updateFailureHistory(dir);
	assert.deepEqual(history.map((item) => item.id), ["recent"]);
	assert.equal(lastUpdateFailure(dir, { inProgress: false, stage: "idle" })?.id, "recent");
	writeCleanUpSettings(dir, { diagnosticRetention: "30d" });
	assert.deepEqual(updateFailureHistory(dir).map((item) => item.id), ["recent"]);
	writeJsonAtomic(path.join(dir, "cleanup.json"), { diagnosticRetention: "never", backupKeep: 1 });
	assert.deepEqual(updateFailureHistory(dir).map((item) => item.id).sort(), ["old", "recent"]);
});

test("GET/POST cleanup over HTTP lists snapshots and applies post saves", async (t) => {
	// 宿主在启动约 3 秒后会按默认设置执行一次自动清理（快照保留 1 份）；先等它真正跑完，
	// 否则它可能恰好在本用例写入两份快照后并发裁掉较旧的一份，造成假失败。
	// 必须始终让出一次事件循环（+50ms）：前序用例若已同步阻塞到 3 秒以后，逾期的定时器
	// 此时还没被调度，不先让出就会在稍后的 await 里执行并裁掉刚写好的夹具。
	const waitMs = Math.max(0, 3600 - (Date.now() - hostStartedAt)) + 50;
	await new Promise((resolve) => setTimeout(resolve, waitMs));
	const backDir = path.join(DATA_DIR, "backups");
	const jobsDir = path.join(DATA_DIR, "jobs");
	const now = Date.now();
	const oldTime = now - 40 * 24 * 60 * 60 * 1000;
	const makeDir = (dir) => fs.mkdirSync(dir, { recursive: true });
	t.after(() => { fs.rmSync(backDir, { recursive: true, force: true }); fs.rmSync(jobsDir, { recursive: true, force: true }); fs.rmSync(path.join(DATA_DIR, "last-update-failure.json"), { force: true }); });
	makeDir(backDir);
	makeDir(path.join(backDir, `dsh-0.4.0-alpha.1-${now - 3000}-11`));
	makeDir(path.join(backDir, `dsh-0.3.0-rc.3-${oldTime}-22`));
	writeJsonAtomic(path.join(jobsDir, "old-fail", "failure.json"), { id: "old-fail", kind: "dsh", target: "0.2.0", finishedAt: oldTime, stage: "preflight", summary: "old failure", inProgress: false, result: { ok: false, failureStage: "preflight", out: "" } });
	writeJsonAtomic(path.join(jobsDir, "recent-fail", "failure.json"), { id: "recent-fail", kind: "dsh", target: "0.4.0", finishedAt: now - 2 * 24 * 60 * 60 * 1000, stage: "preflight", summary: "recent failure", inProgress: false, result: { ok: false, failureStage: "preflight", out: "" } });
	writeJsonAtomic(path.join(DATA_DIR, "last-update-failure.json"), { id: "old-fail", target: "0.2.0", finishedAt: oldTime, stage: "preflight", summary: "old failure" });
	const initial = await request(host.port, "/dsh-about/cleanup");
	assert.equal(initial.status, 200, initial.body);
	assert.equal(initial.json.ok, true);
	assert.equal(initial.json.backups.length, 2);
	assert.equal(initial.json.backups[0].version, "0.4.0-alpha.1");
	assert.equal(initial.json.backups[0].createdAt, now - 3000);
	assert.equal(initial.json.backups[0].kept, true);
	assert.equal(initial.json.backups[1].version, "0.3.0-rc.3");
	assert.equal(initial.json.backups[1].kept, false);
	assert(initial.json.failures.some((item) => item.id === "recent-fail"), "recent diagnostics is listed");
	const saved = await request(host.port, "/dsh-about/cleanup", {
		method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ diagnosticRetention: "7d", backupKeep: 2 })
	});
	assert.equal(saved.status, 200, saved.body);
	assert.deepEqual(saved.json.settings, { diagnosticRetention: "7d", backupKeep: 2 });
	assert.equal(saved.json.backups.length, 2, "keeping two removes nothing from two snapshots");
	assert.equal(saved.json.backups[1].kept, true);
	assert(!saved.json.failures.some((item) => item.id === "old-fail"), "expired diagnostic is cleaned up");
	assert(saved.json.failures.some((item) => item.id === "recent-fail"));
	assert.equal(readJson(path.join(DATA_DIR, "cleanup.json")).diagnosticRetention, "7d");
	assert(!fs.existsSync(path.join(DATA_DIR, "last-update-failure.json")));
	// 非法设置必须拒绝且不落盘
	const bad = await request(host.port, "/dsh-about/cleanup", {
		method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ backupKeep: 3 })
	});
	assert.equal(bad.status, 400);
	assert.equal(readJson(path.join(DATA_DIR, "cleanup.json")).backupKeep, 2);
});

test("cleanup HTTP returns every diagnostic when history exceeds 50 records", async (t) => {
	const jobsDir = path.join(DATA_DIR, "jobs");
	const originalSettings = fs.readFileSync(path.join(DATA_DIR, "cleanup.json"));
	const ids = Array.from({ length: 55 }, (_, index) => `cleanup-page-${index}`);
	for (const [index, id] of ids.entries()) {
		writeJsonAtomic(path.join(jobsDir, id, "failure.json"), {
			id, kind: "dsh", target: "0.4.0", finishedAt: Date.now() - index,
			stage: "preflight", summary: "fixture", output: "full log", checks: [{ output: "trace" }], inProgress: false,
			result: { ok: false, failureStage: "preflight", out: "" }
		});
	}
	t.after(() => {
		for (const id of ids) fs.rmSync(path.join(jobsDir, id), { recursive: true, force: true });
		fs.writeFileSync(path.join(DATA_DIR, "cleanup.json"), originalSettings);
	});
	const listed = await request(host.port, "/dsh-about/cleanup");
	assert.equal(listed.status, 200, listed.body);
	assert.equal(listed.json.failures.length, ids.length);
	assert.equal(listed.json.failures[0].summary, "fixture");
	assert.equal(listed.json.failures[0].output, undefined);
	assert.equal(listed.json.failures[0].checks, undefined);
	const saved = await request(host.port, "/dsh-about/cleanup", {
		method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ diagnosticRetention: "never" })
	});
	assert.equal(saved.status, 200, saved.body);
	assert.equal(saved.json.failures.length, ids.length);
});

test("a held lock, even before a state write, or pending recovery protects snapshots, reports and runtimes", (t) => {
	const dir = tempDir(t, "locked");
	const now = Date.now();
	const old = makeSnapshot(dir, "1.0.0", now - 5000);
	makeSnapshot(dir, "1.1.0", now);
	const failure = path.join(dir, "jobs", "expired", "failure.json");
	writeJsonAtomic(failure, { id: "expired", finishedAt: now - 35 * 86_400_000 });
	const runtime = path.join(dir, "jobs", "stale");
	fs.mkdirSync(runtime);
	fs.utimesSync(runtime, 1, 1);
	const verify = () => {
		assert.equal(applyCleanUpPolicies(dir, { pruneJobs: true }).skipped, true);
		for (const file of [old, failure, runtime]) assert(fs.existsSync(file));
	};
	const lock = acquireUpdateLock(dir, "dsh", "1.2.0");
	verify();
	assert.equal(readJson(path.join(dir, "update.lock")).id, lock.id);
	releaseUpdateLock(dir, lock);
	writeJsonAtomic(path.join(dir, "update-state.json"), { inProgress: false, needsRecovery: true, backup: old });
	verify();
	writeJsonAtomic(path.join(dir, "update-state.json"), { inProgress: false, needsRecovery: false });
	assert.equal(applyCleanUpPolicies(dir, { pruneJobs: true }).skipped, false);
	for (const file of [old, failure, runtime, path.join(dir, "update.lock")]) assert(!fs.existsSync(file));
});

test("cleanup ignores invalid timestamps, partial snapshots and unrecognized backup names", (t) => {
	const dir = tempDir(t, "unknown");
	const saved = makeSnapshot(dir, "0.4.0-alpha.1", Date.now() - 5000);
	const other = makeSnapshot(dir, "notes", Date.now());
	const partial = path.join(dir, "backups", "dsh-1.0.0-1799000000000-1.partial");
	fs.mkdirSync(partial);
	const invalid = path.join(dir, "jobs", "invalid", "failure.json");
	writeJsonAtomic(invalid, { id: "invalid", finishedAt: "missing" });
	fs.utimesSync(invalid, 1, 1);
	assert.deepEqual(listBackupSnapshots(dir).map(entry => entry.name), [path.basename(saved)]);
	const result = applyCleanUpPolicies(dir, { pruneJobs: true });
	assert.equal(result.backupsRemoved + result.diagnosticsRemoved, 0);
	for (const file of [saved, other, partial, invalid]) assert(fs.existsSync(file));
});

test("cleanup and diagnostic history ignore symbolic links in roots, jobs, files and snapshots", { skip: process.platform === "win32" }, (t) => {
	const dir = tempDir(t, "links");
	const external = tempDir(t, "outside");
	const now = Date.now();
	const old = makeSnapshot(external, "1.0.0", now - 4000);
	const recent = makeSnapshot(external, "1.1.0", now);
	const outsideReport = path.join(external, "jobs", "outside", "failure.json");
	writeJsonAtomic(outsideReport, { id: "outside", finishedAt: now - 50 * 86_400_000 });
	for (const name of ["jobs", "backups"]) fs.symlinkSync(path.join(external, name), path.join(dir, name), "dir");
	const verify = () => {
		assert.deepEqual(listBackupSnapshots(dir), []);
		assert.deepEqual(updateFailureHistory(dir, { settings: { diagnosticRetention: "never" } }), []);
		applyCleanUpPolicies(dir, { pruneJobs: true });
		for (const file of [old, recent, outsideReport]) assert(fs.existsSync(file));
	};
	verify();
	for (const name of ["jobs", "backups"]) {
		fs.unlinkSync(path.join(dir, name));
		fs.mkdirSync(path.join(dir, name));
	}
	for (const folder of [old, recent]) fs.symlinkSync(folder, path.join(dir, "backups", path.basename(folder)), "dir");
	fs.symlinkSync(path.dirname(outsideReport), path.join(dir, "jobs", "outside"), "dir");
	fs.mkdirSync(path.join(dir, "jobs", "linked"));
	fs.symlinkSync(outsideReport, path.join(dir, "jobs", "linked", "failure.json"));
	fs.symlinkSync(outsideReport, path.join(dir, "last-update-failure.json"));
	verify();
	assert(fs.existsSync(path.join(dir, "jobs", "linked", "failure.json")));
});

test("saving cleanup preferences during an update reports deferred cleanup without deleting files", async (t) => {
	const originalSettings = readCleanUpSettings(DATA_DIR);
	const lock = acquireUpdateLock(DATA_DIR, "dsh", "1.0.0");
	t.after(() => {
		releaseUpdateLock(DATA_DIR, lock);
		writeCleanUpSettings(DATA_DIR, originalSettings);
		fs.rmSync(path.join(DATA_DIR, "backups"), { recursive: true, force: true });
	});
	const old = makeSnapshot(DATA_DIR, "0.1.0", Date.now() - 5000);
	makeSnapshot(DATA_DIR, "0.2.0", Date.now());
	const saved = await request(host.port, "/dsh-about/cleanup", {
		method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ backupKeep: 1 })
	});
	assert.equal(saved.status, 200);
	assert.equal(saved.json.cleanup.skipped, true);
	assert.equal(readCleanUpSettings(DATA_DIR).backupKeep, 1);
	assert.equal(saved.json.backups.length, 2);
	assert(fs.existsSync(old));
});

test("unreadable cleanup or update state cannot trigger deletion under fallback defaults", (t) => {
	const dir = tempDir(t, "invalid-state");
	const old = makeSnapshot(dir, "1.0.0", Date.now() - 5000);
	makeSnapshot(dir, "1.1.0", Date.now());
	for (const [file, contents] of [
		["cleanup.json", "{"],
		["cleanup.json", JSON.stringify({ diagnosticRetention: "never", backupKeep: 0 })],
		["update-state.json", "{"]
	]) {
		fs.writeFileSync(path.join(dir, file), contents);
		assert.throws(() => applyCleanUpPolicies(dir));
		assert(fs.existsSync(old));
		assert(!fs.existsSync(path.join(dir, "update.lock")));
		fs.rmSync(path.join(dir, file));
	}
});

test("lengthening retention does not recreate a cleared failure from the last update state", (t) => {
	const dir = tempDir(t, "expired-state");
	const stateFile = path.join(dir, "update-state.json");
	const failed = {
		id: "previous", kind: "dsh", inProgress: false, stage: "failed", finishedAt: Date.now() - 31 * 86_400_000,
		result: { ok: false, error: "expired report" }
	};
	writeJsonAtomic(stateFile, failed);
	recordUpdateFailure(dir, failed);
	applyCleanUpPolicies(dir);
	writeCleanUpSettings(dir, { diagnosticRetention: "never" });
	assert.equal(lastUpdateFailure(dir), null);
	const state = readJson(stateFile);
	assert.deepEqual(state.result, failed.result);
	recordUpdateFailure(dir, state);
	assert.deepEqual(updateFailureHistory(dir), []);
});
