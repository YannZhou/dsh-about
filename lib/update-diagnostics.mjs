import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as semver from "./semver.js";
import { readJson, readUpdateStatus, writeJsonAtomic, subdirectories } from "./update-state.mjs";
import { normalizeCleanUpSettings, diagnosticExpired } from "./cleanup-policy.mjs";

export function redactUpdateOutput(value, env = process.env) {
	let text = String(value ?? "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
	for (const [key, secret] of Object.entries(env)) {
		if (/(?:token|password|passwd|secret|api[-_]?key)/i.test(key) && typeof secret === "string" && secret.length >= 6) {
			text = text.replaceAll(secret, "[已隐藏]");
		}
	}
	const home = os.homedir();
	if (home && home !== path.parse(home).root) text = text.replaceAll(home, "~");
	return text
		.replace(/(\bhttps?:\/\/)[^\s/@]+@/gi, "$1[已隐藏]@")
		.replace(/(?:\b(?:gh[pousr]_|github_pat_|npm_|sk-)[\w-]{12,}|\bBearer\s+\S+)/gi, "[已隐藏]")
		.replace(/((?:\b[\w-]*(?:token|password|passwd|secret|api[-_]?key)\b|_auth)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,]+)/gi, "$1[已隐藏]");
}

export function missingModuleExport(output) {
	const match = /(?:requested module|export)\s+['"]([^'"]+)['"]\s+does not provide an export named\s+['"]([^'"]+)['"]/.exec(output);
	return match ? { package: match[1], name: match[2] } : null;
}

/** npm 注册表缺包/缺版本：所选 registry 没有目标版本需要的某个包或版本
 *  （镜像同步滞后最常见）。只认 npm 的 E404、ETARGET、EINTEGRITY 等明确的
 *  包解析错误，避免把任意网络错误误判成「换源可解」。
 *  返回错误类型与命中的下载 URL（用于诊断），不是注册表缺包时返回 null。 */
export function registryMissingPackage(output) {
	const text = String(output ?? "");
	const match404 = /404 Not Found - GET\s+(https?:\/\/[^\s]+)/i.exec(text);
	const missingPackage = /\bnpm (?:error|ERR!) code E404\b/i.test(text)
		&& (match404 !== null || /could not be found or you do not have permission/i.test(text) || /is not in this registry/i.test(text));
	const missingVersion = /\bnpm (?:error|ERR!) code ETARGET\b/i.test(text) || /No matching version found for\s+/i.test(text);
	const badTarball = /\bnpm (?:error|ERR!) code EINTEGRITY\b/i.test(text);
	if (!missingPackage && !missingVersion && !badTarball) return null;
	return {
		kind: missingPackage ? "missing-package" : missingVersion ? "missing-version" : "bad-tarball",
		url: match404 ? match404[1] : null
	};
}

function primaryError(output) {
	const lines = String(output ?? "").split(/\r?\n/).map((line) => line.trim());
	return lines.find((line) => /^(?:SyntaxError|TypeError|ReferenceError|Error\s*(?:\[[^\]]+\])?|npm (?:error|ERR!) code)\s*[: ]/.test(line)) || "";
}

export function updateCheck(phase, result, env) {
	const { ok, code, timedOut, stopped, reason, issue, dependency } = result;
	return {
		phase, ok, code: code ?? null, timedOut: timedOut === true, stopped,
		reason: reason && redactUpdateOutput(reason, env), issue,
		dependency: dependency && { name: redactUpdateOutput(dependency.name, env), version: dependency.version && redactUpdateOutput(dependency.version, env) },
		error: !ok ? redactUpdateOutput(primaryError(result.stderr) || primaryError(result.out), env) : undefined,
		output: redactUpdateOutput(result.out, env).slice(-16000)
	};
}

function repairHint(issue, stage) {
	if (issue === "module-export") return stage === "preflight"
		? "隔离环境已复现缺失的模块导出。请核对发布包声明与实际解析到的依赖版本，确认修复版本后重新预检。"
		: "请在隔离环境复现并核对实际解析到的依赖版本。如果干净环境也失败，可将这份诊断交给 DeepSeek Harness，在临时环境复现并验证修复。";
	if (issue === "node-version") return "请让运行 DSH 的宿主使用目标版本支持的 Node，再重新预检。";
	if (issue === "install-scripts") return "请核对 npm 输出中被拦截的安装脚本及其包名。";
	if (issue === "registry-missing") return stage === "preflight"
		? "所选更新源缺少目标版本所需的依赖包或版本（镜像可能尚未同步）；若当前使用的是镜像，请切换「国外官方」源或稍后重试。本次未改动正式安装。"
		: "所选更新源缺少目标版本所需的依赖包或版本，正式安装已回滚；请切换「国外官方」源或稍后重试。";
	if (issue === "install-timeout") return stage === "preflight"
		? "隔离安装等待 npm 下载超时，多为网络或镜像较慢：请开启代理或切换更快的更新源后重试；本次未改动正式安装。"
		: "npm 安装等待超时，多为网络或镜像较慢：请开启代理或切换更快的更新源后重试；本次已自动回滚到旧版本。";
	if (issue === "web") return "请在临时数据目录复现 Web 启动失败，检查启动日志后再试。";
	return "可将这份诊断交给 DeepSeek Harness，在临时环境复现并验证修复。";
}

function buildReport(state) {
	if (state.inProgress || state.diagnosticCleared || state.result?.ok !== false || state.result?.recovered === true) return null;
	const result = state.result;
	const recorded = result.checks || state.diagnostic?.checks;
	const exportError = missingModuleExport(result.out);
	const checks = Array.isArray(recorded) ? recorded : exportError && result.code === 0 && state.kind !== "plugin" ? [
		updateCheck("install", { ok: true, code: 0 }),
		updateCheck("cli", { ok: false, issue: "module-export", out: result.out })
	] : [];
	const failed = state.stage === "interrupted" && result.failureStage !== state.diagnostic?.failureStage
		? null : checks.findLast((check) => !check.ok);
	const issue = failed?.issue || (exportError ? "module-export" : undefined);
	const stage = result.failureStage || state.diagnostic?.failureStage || (exportError ? "verifying" : state.stage);
	const summary = redactUpdateOutput(failed?.error || failed?.reason || primaryError(result.out) || result.error);
	return {
		id: state.id ?? null,
		kind: state.kind ?? "dsh",
		target: state.target ?? null,
		currentVersion: result.currentVersion ?? state.diagnostic?.currentVersion ?? state.currentVersion ?? (result.rolledBack ? result.installedVersion : null) ?? null,
		finishedAt: state.finishedAt ?? state.updatedAt ?? null,
		stage, issue, summary,
		rolledBack: result.rolledBack ?? state.diagnostic?.rolledBack ?? null,
		installedVersion: result.installedVersion ?? null,
		needsRecovery: state.needsRecovery === true,
		restartError: result.lastRestartError && redactUpdateOutput(result.lastRestartError),
		checks, output: redactUpdateOutput(result.out).slice(-16000),
		hint: busyFileHint(result.out, { target: state.target, kind: state.kind ?? "dsh" }) ?? repairHint(issue, stage)
	};
}

const latestFailure = (directory) => path.join(directory, "last-update-failure.json");

/** Windows 特有：「文件正被进程占用」类错误的证据。dsh 运行期会把 fs-ext /
 *  koffi / node-pty 等原生模块的 .node 映射为进程映像，Windows 不允许覆盖、
 *  删除或重命名正在被映射的映像文件（Linux 允许），npm 安装与回滚都可能因此
 *  EBUSY / EPERM。裸 EPERM 不足以判定占用——权限类失败同样含 EPERM——故
 *  EPERM 必须与文件操作动词（unlink/rename/copyfile/.node）同现。 */
export const BUSY_FILE_RE =
	/EBUSY|ERR_PNPM_EPERM|EPERM[^\n]{0,160}(?:unlink|rename|copyfile|\.node)|operation not permitted[^\n]{0,160}(?:unlink|rename|copyfile|\.node)|resource busy|资源忙|being used by another process|cannot access the file|另一个程序正在使用|拒绝访问/i;

/** dsh 本体更新失败时的 Windows 占用提示（插件自更新另有更具体的文案）。
 *  非 Windows、非 dsh 任务或输出不含占用证据时返回 null，不影响其他诊断。 */
export function busyFileHint(output, { target = null, kind = "dsh" } = {}) {
	if (process.platform !== "win32" || kind !== "dsh" || !BUSY_FILE_RE.test(String(output ?? ""))) return null;
	const spec = target ? `@deepseek-ai/dsh@${target}` : "@deepseek-ai/dsh@latest";
	return `dsh 正在运行时，原生模块文件（*.node）被进程占用，Windows 不允许覆盖它们，更新因此失败。请先完全退出 dsh 后再重试；或在命令行执行 npm install -g ${spec}（npm ≥12 或 npm 11.19+ 需带 allow-scripts 白名单）。`;
}

/** The version a report complained about, per its own task kind. */
function installedVersionFor(report, installed) {
	return report.kind === "plugin" ? installed?.plugin : installed?.dsh;
}

/** Kept on disk for the history, but only surfaced while the target it failed
 * to install is newer than what is actually installed. "target <= installed"
 * means the update has landed (or the running version already surpassed it), so
 * the failure is no longer current — never delete the record, just hide it. */
function supersededReport(report, installed) {
	const target = semver.valid(report.target);
	if (target === null) return false;
	const comparison = semver.compare(target, installedVersionFor(report, installed));
	return comparison === comparison && comparison <= 0;
}

/** A completed success of the same kind supersedes a stored failure record. */
function succeededAfter(state, report) {
	if (state?.inProgress !== false || state.result?.ok !== true) return false;
	if ((state.kind ?? "dsh") !== (report.kind ?? "dsh")) return false;
	return Number(state.finishedAt ?? state.updatedAt ?? 0) >= Number(report.finishedAt ?? 0);
}

/** 旧版本写入的失败记录里修复建议仍指向旧名字；读取时统一换成 DeepSeek Harness。 */
function normalizedHint(hint) {
	return typeof hint === "string" ? hint.replaceAll("Astra", "DeepSeek Harness") : hint;
}

function cleanUpSettingsFor(directory) {
	try {
		return normalizeCleanUpSettings(JSON.parse(fs.readFileSync(path.join(directory, "cleanup.json"), "utf8")));
	} catch {
		return normalizeCleanUpSettings(null);
	}
}

function sanitizedReport(report) {
	return {
		...report,
		hint: normalizedHint(report.hint),
		summary: report.summary && redactUpdateOutput(report.summary),
		output: report.output && redactUpdateOutput(report.output).slice(-16000),
		restartError: report.restartError && redactUpdateOutput(report.restartError),
		checks: Array.isArray(report.checks) ? report.checks.map((check) => ({
			...check,
			reason: check.reason && redactUpdateOutput(check.reason),
			error: check.error && redactUpdateOutput(check.error),
			output: check.output && redactUpdateOutput(check.output).slice(-16000)
		})) : report.checks
	};
}

export function recordUpdateFailure(directory, state) {
	const report = buildReport(state);
	if (!report) return;
	try {
		if (/^[\w-]{1,80}$/.test(report.id || "")) {
			writeJsonAtomic(path.join(directory, "jobs", report.id, "failure.json"), report);
		}
		writeJsonAtomic(latestFailure(directory), report);
	} catch { /* update-state.json remains available for diagnosis and recovery. */ }
}

function readFailureFile(file) {
	return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readJson(file) : null;
}

/** 只读取插件的任务目录和常规文件，清理与历史列表共用。 */
export function* failureRecords(directory) {
	const jobs = path.join(directory, "jobs");
	for (const name of subdirectories(jobs)) {
		if (!/^[\w-]{1,80}$/.test(name)) continue;
		const job = path.join(jobs, name);
		const report = readFailureFile(path.join(job, "failure.json"));
		if (report) yield { report, location: job };
	}
	const latest = latestFailure(directory);
	const report = readFailureFile(latest);
	if (report) yield { report, location: latest };
}

/** Every recorded failure, newest first. History survives later successful
 * updates on purpose; only the display decision (`superseded`) changes. */
export function updateFailureHistory(directory, { installed = null, limit = 20, summaryOnly = false, settings = cleanUpSettingsFor(directory) } = {}) {
	const reports = new Map();
	const now = Date.now();
	for (const { report } of failureRecords(directory)) {
		if (typeof report !== "object" || diagnosticExpired(report.finishedAt, settings, now)) continue;
		const key = [report.id ?? "", report.finishedAt ?? "", report.target ?? ""].join("\u0000");
		if (reports.has(key)) continue;
		const { id, kind, target, stage, finishedAt, summary } = report;
		reports.set(key, summaryOnly ? { id, kind, target, stage, finishedAt, summary } : report);
	}
	return [...reports.values()]
		.sort((left, right) => Number(right.finishedAt ?? 0) - Number(left.finishedAt ?? 0))
		.slice(0, Math.max(1, limit))
		.map((report) => ({ ...sanitizedReport(report), superseded: supersededReport(report, installed) }));
}

/** Latest failure that still describes the current installation.
 * `installed` carries the versions actually on disk ("dsh" / "plugin"). */
export function lastUpdateFailure(directory, state = readUpdateStatus(directory), installed = null) {
	if (state?.result?.recovered === true) return null;
	const cleanUp = cleanUpSettingsFor(directory);
	const report = buildReport(state);
	if (report) return supersededReport(report, installed) || diagnosticExpired(report.finishedAt, cleanUp) ? null : report;
	const stored = readFailureFile(latestFailure(directory));
	if (!stored || state?.inProgress === true) return null;
	if (supersededReport(stored, installed) || succeededAfter(state, stored) || diagnosticExpired(stored.finishedAt, cleanUp)) return null;
	return { ...stored, hint: normalizedHint(stored.hint) };
}
