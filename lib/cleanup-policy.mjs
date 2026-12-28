// 自动清理策略（纯函数）：诊断历史保留时长与旧版完整快照保留份数。
// 独立成模块，供宿主清理模块、诊断读取与测试共同使用，避免循环依赖。

export const CLEANUP_RETENTION_OPTIONS = [
	{ id: "today", days: 1, label: "当天", desc: "只保留当天的诊断历史" },
	{ id: "7d", days: 7, label: "7 天", desc: "自动清理 7 天前的诊断历史" },
	{ id: "30d", days: 30, label: "30 天", desc: "自动清理 30 天前的诊断历史" },
	{ id: "never", days: null, label: "永久", desc: "不按时间自动清理诊断历史" }
];
export const CLEANUP_RETENTIONS = CLEANUP_RETENTION_OPTIONS.map((item) => item.id);
export const CLEANUP_BACKUP_KEEP_OPTIONS = [1, 2];
export const CLEANUP_DEFAULTS = { diagnosticRetention: "30d", backupKeep: 1 };

/** 归一化配置：未知字段/非法值回退默认值；保留份数只允许 1 或 2。 */
export function normalizeCleanUpSettings(value) {
	const raw = value && typeof value === "object" ? value : {};
	return {
		diagnosticRetention: CLEANUP_RETENTIONS.includes(raw.diagnosticRetention) ? raw.diagnosticRetention : CLEANUP_DEFAULTS.diagnosticRetention,
		backupKeep: CLEANUP_BACKUP_KEEP_OPTIONS.includes(raw.backupKeep) ? raw.backupKeep : CLEANUP_DEFAULTS.backupKeep
	};
}

/** 只把合法的补丁字段并入当前配置，避免一次非法输入把其它设置打回默认。 */
export function mergeCleanUpSettings(current, patch) {
	const base = normalizeCleanUpSettings(current);
	const raw = patch && typeof patch === "object" ? patch : {};
	const next = { ...base };
	if (CLEANUP_RETENTIONS.includes(raw.diagnosticRetention)) {
		next.diagnosticRetention = raw.diagnosticRetention;
	}
	if (CLEANUP_BACKUP_KEEP_OPTIONS.includes(raw.backupKeep)) next.backupKeep = raw.backupKeep;
	return next;
}

/** 某条诊断记录按保留时长是否应被清理。
 *  - 当天：早于本地当天零点即过期；
 *  - 7 天 / 30 天：超过对应天数即过期；
 *  - 永久：从不过期；无有效时间戳时保守保留。 */
export function diagnosticExpired(finishedAt, settings = CLEANUP_DEFAULTS, now = Date.now()) {
	if (typeof finishedAt !== "number" && typeof finishedAt !== "string") return false;
	const time = Number(finishedAt);
	if (!Number.isFinite(time) || time <= 0 || time >= now || !Number.isFinite(now)) return false;
	const normalized = normalizeCleanUpSettings(settings);
	if (normalized.diagnosticRetention === "never") return false;
	if (normalized.diagnosticRetention === "today") {
		return time < new Date(now).setHours(0, 0, 0, 0);
	}
	const days = normalized.diagnosticRetention === "7d" ? 7 : 30;
	return now - time > days * 24 * 60 * 60 * 1000;
}
