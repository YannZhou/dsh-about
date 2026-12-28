// 运行期数据自动清理：诊断历史保留时长、旧版完整快照保留份数。
// 清理统一作用在 $DSH_HOME/dsh-about/ 下，绝不删除插件目录或用户其它数据。
import fs from "node:fs";
import path from "node:path";
import { acquireUpdateLock, releaseUpdateLock, pruneJobDirectories, writeJsonAtomic, readUpdateStatus } from "./update-state.mjs";
import { failureRecords } from "./update-diagnostics.mjs";
import { backupSnapshots, pruneBackups } from "./update-transaction.mjs";
import { CLEANUP_DEFAULTS, normalizeCleanUpSettings, mergeCleanUpSettings, diagnosticExpired } from "./cleanup-policy.mjs";

export function cleanUpSettingsFile(directory) {
	return path.join(directory, "cleanup.json");
}

export function readCleanUpSettings(directory) {
	try {
		const stored = JSON.parse(fs.readFileSync(cleanUpSettingsFile(directory), "utf8"));
		const settings = normalizeCleanUpSettings(stored);
		if (stored?.diagnosticRetention !== settings.diagnosticRetention || stored?.backupKeep !== settings.backupKeep) {
			throw new Error("清理设置无效，请检查 cleanup.json");
		}
		return settings;
	} catch (error) {
		// 仅初次使用默认配置。配置损坏或读失败时不能擅自按默认值删除。
		if (error.code !== "ENOENT") throw error;
		return normalizeCleanUpSettings(CLEANUP_DEFAULTS);
	}
}

/** 写入配置（只接受合法字段）；返回归一化后的新配置。 */
export function writeCleanUpSettings(directory, patch) {
	const current = readCleanUpSettings(directory);
	const next = mergeCleanUpSettings(current, patch);
	writeJsonAtomic(cleanUpSettingsFile(directory), next);
	return next;
}

/** 列出旧版完整快照：按创建时间从新到旧，标注当前设置下是否保留。 */
export function listBackupSnapshots(directory, settings = readCleanUpSettings(directory)) {
	const { backupKeep } = normalizeCleanUpSettings(settings);
	return backupSnapshots(path.join(directory, "backups"))
		.map((item, index) => ({ ...item, kept: index < backupKeep }));
}

/** 清理同更新互斥。即使更新刚取得锁、还没写入状态，也不能动它的文件。 */
export function applyCleanUpPolicies(directory, { now = Date.now(), pruneJobs = false, exclude = [] } = {}) {
	const result = { settings: readCleanUpSettings(directory), backupsRemoved: 0, diagnosticsRemoved: 0, skipped: false, failed: false };
	let lock;
	try {
		lock = acquireUpdateLock(directory, "cleanup", null);
	} catch (error) {
		if (error.code !== "UPDATE_BUSY" && error.code !== "EEXIST") throw error;
		return { ...result, skipped: true };
	}
	try {
		const state = readUpdateStatus(directory, { requireReadable: true });
		if (state.inProgress || state.needsRecovery) return { ...result, skipped: true };
		const { settings } = result;
		result.backupsRemoved = pruneBackups(path.join(directory, "backups"), {
			keep: settings.backupKeep,
			onError: () => { result.failed = true; }
		});
		if (settings.diagnosticRetention !== "never") {
			// 下次更新前会从上次失败状态补写诊断。标记已过期的终态，避免延长
			// 保留期后重新生成已删记录，同时保留原始更新结果与重启账本。
			if (state.inProgress === false && state.stage !== "interrupted" && state.result?.ok === false
				&& !state.diagnosticCleared && diagnosticExpired(state.finishedAt ?? state.updatedAt, settings, now)) {
				writeJsonAtomic(path.join(directory, "update-state.json"), { ...state, diagnosticCleared: true });
			}
			for (const { report, location } of failureRecords(directory)) {
				if (!diagnosticExpired(report.finishedAt, settings, now)) continue;
				try {
					fs.rmSync(location, { recursive: true, force: true });
					result.diagnosticsRemoved += 1;
				} catch { result.failed = true; }
			}
		}
		if (pruneJobs) pruneJobDirectories(directory, { now, exclude });
		return result;
	} finally {
		releaseUpdateLock(directory, lock);
	}
}
