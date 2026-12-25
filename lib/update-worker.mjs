import fs from "node:fs";
import path from "node:path";
import { readJson, writeJsonAtomic, claimUpdateLock, releaseUpdateLock, processIdentity, sleep, ownerAlive, appendUpdateLog, pruneJobDirectories } from "./update-state.mjs";
import { pruneBackups, runUpdateTransaction } from "./update-transaction.mjs";
import { recordUpdateFailure } from "./update-diagnostics.mjs";
import { armWatchdog } from "./restart.mjs";
import { cliEntry } from "./install-context.mjs";

const config = readJson(process.argv[2]);
if (!config) throw new Error("更新任务配置不存在");
const { directory, jobDir, lock } = config;
const stateFile = path.join(directory, "update-state.json");
let claimed = false;
let state = { id: lock.id, kind: "dsh", target: config.target, currentVersion: config.context.currentVersion, startedAt: lock.startedAt, owner: processIdentity(), inProgress: true, hostNonce: config.restart?.hostNonce, attempt: config.attempt ?? null };
function report(change) {
	if (change.stage && change.stage !== state.stage) appendUpdateLog(directory, `job=${lock.id} target=${config.target} stage=${change.stage}`);
	state = { ...state, ...change, updatedAt: Date.now() };
	if (change.installerPid) state.installer = processIdentity(change.installerPid);
	if (change.installerPid === null) state.installer = null;
	writeJsonAtomic(stateFile, state);
	if (state.inProgress === false) recordUpdateFailure(directory, state);
}
try {
	claimUpdateLock(directory, lock);
	claimed = true;
	report({ stage: "launching" });
	writeJsonAtomic(path.join(jobDir, "ready.json"), { ready: true, ...processIdentity() });
	const deadline = Date.now() + 20000;
	while (!fs.existsSync(path.join(jobDir, "commit.json"))) {
		if (Date.now() > deadline || readJson(path.join(directory, "update.lock"))?.id !== lock.id) throw new Error("宿主未确认任务启动，未修改安装目录");
		await sleep(40);
	}
	const result = await runUpdateTransaction(config, report);
	if (config.restart && (result.ok || result.rolledBack && !ownerAlive(config.hostOwner))) {
		try {
			report({ stage: "arming-restart" });
			if (config.restart.relaunchDsh) {
				const entry = cliEntry(config.context.installRoot);
				if (!entry) throw new Error("更新后的 dsh CLI 入口不存在");
				config.restart.argv = [process.execPath, entry, ...config.restart.argv.slice(2)];
			}
			result.restarting = await armWatchdog(config.restart, jobDir, path.join(jobDir, "runtime", "dsh-watchdog.mjs"), config.systemdRun);
		} catch (error) { result.restarting = false; result.lastRestartError = error.message; }
	}
	result.hostNonce = config.restart?.hostNonce;
	// 重启账本：布防方（本 worker）写下 armed，由**新宿主**在启动时结账为 done。
	// 这是「重启已完成」的唯一服务端真相，客户端只读它，不再各自维护 replay 状态。
	const restart = config.restart
		? {
			kind: "dsh",
			target: config.target,
			attempt: config.attempt ?? null,
			fromNonce: config.restart.hostNonce ?? null,
			requestedAt: Date.now(),
			phase: result.restarting ? "armed" : "failed",
			error: result.restarting ? null : result.lastRestartError ?? null
		}
		: undefined;
	appendUpdateLog(directory, `job=${lock.id} ok=${result.ok} rolledBack=${result.rolledBack === true}\n${result.out || result.error || ""}`);
	report({
		inProgress: false, stage: result.ok ? "installed" : "failed", needsRecovery: result.needsRecovery === true,
		backup: result.backup, diagnostic: undefined, result, finishedAt: Date.now(),
		installer: result.needsRecovery ? state.installer : null,
		...(restart === undefined ? {} : { restart })
	});
} catch (error) {
	if (!claimed) {
		// Another worker already claimed this job, or the host cancelled it. Do not
		// touch the shared state, lock, snapshots, or job cleanup.
		appendUpdateLog(directory, `job=${lock.id} claim rejected: ${error.message}`);
		process.exitCode = 1;
	} else if (readJson(path.join(directory, "update.lock"))?.id === lock.id && readJson(stateFile)?.inProgress) {
		// A lost/replaced lock means this delayed launch no longer owns the state.
		report({ inProgress: false, stage: "failed", needsRecovery: Boolean(state.backup), result: { ok: false, failureStage: state.stage, error: error.message, out: state.backup ? "快照保留于 " + state.backup : "" }, finishedAt: Date.now() });
	}
} finally {
	const ownsLock = claimed && readJson(path.join(directory, "update.lock"))?.id === lock.id;
	if (ownsLock && !state.needsRecovery) releaseUpdateLock(directory, lock);
	if (ownsLock && state.needsRecovery !== true) {
		// 成功（或已安全回滚）后只保留最近一份快照；失败待恢复时绝对不能删。
		try { pruneBackups(path.join(directory, "backups"), { keep: 1 }); } catch {}
	}
	if (ownsLock) {
		try { pruneJobDirectories(directory, { exclude: [lock.id] }); } catch {}
	}
}
