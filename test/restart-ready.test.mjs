import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, cleanup } from "./helpers/env.mjs";
import { importHost, startHost, request } from "./helpers/host.mjs";
import { writeJsonAtomic, readRestartLedger, patchRestartLedger, finalizeRestartLedger } from "../lib/update-state.mjs";

// 重启账本 + /dsh-about/ready：这两个东西合起来回答客户端唯一关心的问题 ——
// 「新版本真的装好了吗，服务真的起来了吗」。客户端看门狗只信这一份答复。
const mod = await importHost();
const host = await startHost(mod);
const stateFile = path.join(DATA_DIR, "update-state.json");

test.after(async () => { await host.close(); cleanup(); });
test.beforeEach(() => { fs.rmSync(stateFile, { force: true }); });

const seed = (extra = {}) => writeJsonAtomic(stateFile, {
	id: "fixture", kind: "dsh", inProgress: false, stage: "installed", target: "9.9.9",
	...extra
});

test("ready reports old-process while the arming host is still answering", async () => {
	// 用本进程真实 nonce 当 from：这正是「布防方自己还在应答」的场景。
	const self = (await request(host.port, "/dsh-about/describe")).json;
	seed({ restart: { kind: "dsh", target: "9.9.9", fromNonce: self.nonce, phase: "armed" } });
	const r = await request(host.port, "/dsh-about/ready?kind=dsh&target=9.9.9&from=" + self.nonce);
	assert.equal(r.status, 200);
	assert.equal(r.headers["cache-control"], "no-store");
	assert.equal(r.json.ok, true);
	// 本进程就是「即将退出的那个宿主」：nonce 与 from 相同 → 绝不算就绪
	assert.equal(r.json.ready, false);
	assert.equal(r.json.reason, "old-process");
	assert.equal(r.json.restart.phase, "armed", "旧宿主不得给自己结账");
});

test("ready settles a leftover armed ledger lazily instead of hanging the client", async () => {
	// 模拟「启动结账写盘失败」：新进程 + 账本仍 armed。
	// /ready 必须懒结账兜底，否则客户端会一直等到超时。
	seed({ restart: { kind: "dsh", target: "9.9.9", fromNonce: "old-nonce", phase: "armed" } });
	const r = await request(host.port, "/dsh-about/ready?kind=dsh&target=9.9.9&from=old-nonce");
	assert.equal(r.json.restart.phase, "done", r.body);
	assert.equal(r.json.restart.bootNonce, r.json.nonce);
	// 版本对不上（磁盘版本不是 9.9.9）→ 仍不得就绪
	assert.equal(r.json.ready, false);
	assert.equal(r.json.reason, "version-mismatch");
});

test("ready rejects a version mismatch even when the process changed", async () => {
	seed({ restart: { kind: "dsh", target: "9.9.9", fromNonce: "old-nonce", phase: "done", bootNonce: "current" } });
	const r = await request(host.port, "/dsh-about/ready?kind=dsh&target=9.9.9&from=old-nonce");
	assert.equal(r.json.ready, false);
	assert.equal(r.json.reason, "version-mismatch");
	// 版本号必须是「磁盘上的真实版本」，不能因为 target 是 9.9.9 就谎报
	assert.notEqual(r.json.version, "9.9.9");
});

test("ready reports restart-failed when the watchdog was never armed", async () => {
	seed({ restart: { kind: "dsh", target: "9.9.9", fromNonce: "old-nonce", phase: "failed", error: "看护脚本不存在" } });
	const r = await request(host.port, "/dsh-about/ready?kind=dsh&target=9.9.9&from=old-nonce");
	assert.equal(r.json.ready, false);
	assert.equal(r.json.reason, "restart-failed");
	assert.equal(r.json.restart.error, "看护脚本不存在");
});

test("ready requires from/target parameters and never guesses", async () => {
	const r = await request(host.port, "/dsh-about/ready");
	assert.equal(r.status, 200);
	assert.equal(r.json.ready, false);
	assert.equal(r.json.reason, "old-process");
	// 没给 from 时 newProcess 恒为 false：宁可让客户端继续等，也不能凭版本号自动刷新
});

test("ready exposes plugin version for plugin self-updates without touching npm", async () => {
	const r = await request(host.port, "/dsh-about/ready?kind=plugin&target=0.0.0&from=old-nonce");
	assert.equal(r.status, 200);
	assert.equal(r.json.kind, "plugin");
	assert.equal(typeof r.json.pluginVersion, "string");
	assert.equal(r.json.ready, false, "目标版本与磁盘插件版本不符时不得就绪");
});

test("update-status carries the responding process identity so clients can spot stale replay", async () => {
	seed({ restart: { kind: "dsh", target: "9.9.9", fromNonce: "old-nonce", phase: "armed" } });
	const r = await request(host.port, "/dsh-about/update-status");
	assert.equal(typeof r.json.nonce, "string");
	assert(r.json.nonce.length > 0);
	assert.equal(r.json.pid, process.pid);
});

test("finalize settles an armed ledger exactly once and normalizes result.restarting", () => {
	seed({
		result: { ok: true, restarting: true, hostNonce: "old-nonce" },
		restart: { kind: "dsh", target: "9.9.9", fromNonce: "old-nonce", phase: "armed" }
	});
	const first = finalizeRestartLedger(DATA_DIR, { nonce: "new-nonce", version: "9.9.9" });
	assert.notEqual(first, null);
	assert.equal(first.phase, "done");
	assert.equal(first.bootNonce, "new-nonce");
	assert.equal(first.version, "9.9.9");
	const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
	assert.equal(state.result.restarting, false, "结账后不得再让新页面 replay“正在重启”");
	assert.equal(state.result.restartCompletedNonce, "new-nonce");
	// 幂等：再结一次什么也不改
	assert.equal(finalizeRestartLedger(DATA_DIR, { nonce: "another", version: "9.9.9" }), null);
	assert.equal(readRestartLedger(DATA_DIR).bootNonce, "new-nonce");
});

test("finalize never touches the ledger of the arming host itself", () => {
	seed({ restart: { kind: "dsh", target: "9.9.9", fromNonce: "old-nonce", phase: "armed" } });
	assert.equal(finalizeRestartLedger(DATA_DIR, { nonce: "old-nonce", version: "9.9.9" }), null,
		"旧宿主自己结账会破坏 restartPending() 的兜底退出逻辑");
	assert.equal(readRestartLedger(DATA_DIR).phase, "armed");
});

test("finalize records the disk version so a failed update never auto-refreshes", () => {
	seed({ restart: { kind: "dsh", target: "9.9.9", fromNonce: "old-nonce", phase: "armed" } });
	const ledger = finalizeRestartLedger(DATA_DIR, { nonce: "new-nonce", version: "1.0.0" });
	assert.equal(ledger.version, "1.0.0", "用户手动启动一个没更新成功的 dsh 时，账本记真实版本");
});

test("ledger helpers tolerate missing or legacy state files", () => {
	fs.rmSync(stateFile, { force: true });
	assert.equal(readRestartLedger(DATA_DIR), null);
	assert.equal(patchRestartLedger(DATA_DIR, { phase: "armed" }), null, "没有状态文件时不凭空创建");
	assert.equal(finalizeRestartLedger(DATA_DIR, { nonce: "x", version: "1.0.0" }), null);
	// 旧版本状态文件没有 restart 字段
	writeJsonAtomic(stateFile, { id: "legacy", kind: "dsh", inProgress: false, stage: "installed" });
	assert.equal(readRestartLedger(DATA_DIR), null);
	assert.equal(finalizeRestartLedger(DATA_DIR, { nonce: "x", version: "1.0.0" }), null);
});

test("patchRestartLedger merges without dropping sibling fields", () => {
	seed({ result: { ok: true }, restart: { kind: "dsh", target: "9.9.9", phase: "armed", fromNonce: "old" } });
	const merged = patchRestartLedger(DATA_DIR, { requestedAt: 123 });
	assert.equal(merged.target, "9.9.9");
	assert.equal(merged.requestedAt, 123);
	const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
	assert.deepEqual(state.result, { ok: true });
});

test("a failed ledger from an older target/attempt never makes a retry look restart-failed", async () => {
	const self = (await request(host.port, "/dsh-about/describe")).json;
	seed({
		target: "2.0.0",
		result: { ok: false, error: "old failure", hostNonce: self.nonce },
		restart: { kind: "dsh", target: "1.9.9", attempt: "old-attempt", fromNonce: self.nonce, phase: "failed", error: "old arm failure" }
	});
	// 新一次重试：旧宿主仍在应答（from 就是当前 nonce），旧账本属于旧 target/attempt。
	const byTarget = await request(host.port, `/dsh-about/ready?kind=dsh&target=2.0.0&from=${self.nonce}&attempt=new-attempt`);
	assert.equal(byTarget.json.ready, false);
	assert.equal(byTarget.json.reason, "old-process", "旧尝试的失败账本不得终止新重试");
	assert.equal(byTarget.json.restart, null, "不匹配的旧账本不应作为本次结果下发");

	// 即使 target 相同，attempt 不匹配也必须忽略。
	seed({
		target: "2.0.0",
		result: { ok: false, error: "old failure", hostNonce: self.nonce },
		restart: { kind: "dsh", target: "2.0.0", attempt: "old-attempt", fromNonce: self.nonce, phase: "failed", error: "old arm failure" }
	});
	const byAttempt = await request(host.port, `/dsh-about/ready?kind=dsh&target=2.0.0&from=${self.nonce}&attempt=new-attempt`);
	assert.equal(byAttempt.json.reason, "old-process");
	assert.equal(byAttempt.json.restart, null);
});

test("only the matching attempt can finalize or report a ledger", async () => {
	seed({
		result: { ok: true, restarting: true, hostNonce: "old-nonce" },
		restart: { kind: "dsh", target: "9.9.9", attempt: "attempt-1", fromNonce: "old-nonce", phase: "armed" }
	});
	// 错误 attempt 不得触发懒结账。
	const wrong = await request(host.port, "/dsh-about/ready?kind=dsh&target=9.9.9&from=old-nonce&attempt=attempt-2");
	assert.equal(wrong.json.ready, false);
	assert.equal(wrong.json.restart, null);
	assert.equal(readRestartLedger(DATA_DIR).phase, "armed", "错误 attempt 不能结账");
	// 正确 attempt 才能结账（目标版本不匹配所以仍不就绪）。
	const right = await request(host.port, "/dsh-about/ready?kind=dsh&target=9.9.9&from=old-nonce&attempt=attempt-1");
	assert.equal(right.json.restart.phase, "done");
	assert.equal(right.json.restart.attempt, "attempt-1");
	assert.equal(right.json.reason, "version-mismatch");
});

test("a stale client from cannot mark a process ready without a matching ledger or result", async () => {
	const target = mod.pluginSelfManifest().version;
	const r = await request(host.port, `/dsh-about/ready?kind=plugin&target=${encodeURIComponent(target)}&from=stale-nonce-from-an-older-process`);
	assert.equal(r.json.ready, false, "旧进程仍在应答时不得凭任意 from 判 ready");
	assert.equal(r.json.reason, "not-finalized");
});

test("a done ledger must have been booted by the current process", async () => {
	const self = (await request(host.port, "/dsh-about/describe")).json;
	seed({
		restart: { kind: "dsh", target: self.version, attempt: "attempt-done", fromNonce: "old-nonce", phase: "done", bootNonce: "another-process" }
	});
	const r = await request(host.port, `/dsh-about/ready?kind=dsh&target=${encodeURIComponent(self.version)}&from=old-nonce&attempt=attempt-done`);
	assert.equal(r.json.ready, false, "bootNonce 不是当前进程时不能算已重启完成");
	assert.equal(r.json.reason, "not-finalized");
});

test("plugin self-update ledger records the plugin version, not the DSH version", async () => {
	const self = (await request(host.port, "/dsh-about/describe")).json;
	const target = mod.pluginSelfManifest().version;
	seed({
		restart: { kind: "plugin", target, attempt: "plugin-attempt", fromNonce: "old-nonce", phase: "armed" }
	});
	const r = await request(host.port, `/dsh-about/ready?kind=plugin&target=${encodeURIComponent(target)}&from=old-nonce&attempt=plugin-attempt`);
	assert.equal(r.json.ready, true, r.body);
	assert.equal(r.json.restart.version, target);
	assert.notEqual(r.json.restart.version, self.version, "插件账本不能写成 DSH 版本");
});

test("update-status keeps the job startedAt instead of overwriting it with process start", async () => {
	const jobStartedAt = Date.now() - 5000;
	seed({ startedAt: jobStartedAt, target: "9.9.9" });
	const r = await request(host.port, "/dsh-about/update-status");
	assert.equal(r.json.startedAt, jobStartedAt);
	assert.equal(typeof r.json.nonce, "string");
	assert.equal(typeof r.json.pid, "number");
});

test("HMR re-evaluation keeps process identity and cannot settle the old process's ledger", async () => {
	const old = (await request(host.port, "/dsh-about/describe")).json;
	seed({
		target: old.version,
		result: { ok: true, restarting: true, hostNonce: old.nonce },
		restart: { kind: "dsh", target: old.version, attempt: "hmr-attempt", fromNonce: old.nonce, phase: "armed" }
	});
	const reloaded = await import(new URL("../lib/index.js?hmr-reload=1", import.meta.url).href);
	const reloadedHost = await startHost(reloaded);
	try {
		const next = (await request(reloadedHost.port, "/dsh-about/describe")).json;
		assert.equal(next.pid, process.pid);
		assert.equal(next.nonce, old.nonce, "同一进程的模块重载不得更换进程身份");
		const r = await request(reloadedHost.port, `/dsh-about/ready?kind=dsh&target=${encodeURIComponent(old.version)}&from=${old.nonce}&attempt=hmr-attempt`);
		assert.equal(r.json.ready, false, "旧进程仍活着，不能因为同 PID 模块重载被判成新宿主");
		assert.equal(r.json.restart.phase, "armed", "同进程模块重载不得结账");
	} finally {
		await reloadedHost.close();
	}
});
