// Windows 修复项的单测：asar 安装拒绝、Electron 版 CLI shim、npm 11.19
// allow-scripts 能力探测、Windows 占用提示。非 Windows 专属项跨平台运行。
import "./helpers/env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resolveInstallContext, ensureCliLink, windowsShortExecPath } from "../lib/install-context.mjs";
import { npmVersionTuple, npmSupportsAllowScripts, allowScriptsArgsFor } from "../lib/index.js";
import { busyFileHint, BUSY_FILE_RE } from "../lib/update-diagnostics.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-about-win-fix-"));
process.env.NPM_CONFIG_USERCONFIG = path.join(tmp, "empty-user-npmrc");
fs.writeFileSync(process.env.NPM_CONFIG_USERCONFIG, "");
test.after(async () => {
	// 刚退出的 node.exe 副本可能仍被 Windows 短暂占用（镜像句柄 / 杀软），带重试清理。
	for (let attempt = 0; attempt < 8; attempt++) {
		try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); return; }
		catch { if (attempt === 7) return; await new Promise((resolve) => setTimeout(resolve, 150)); }
	}
});

function fakePackage(root, { name = "@deepseek-ai/dsh", version = "1.2.3", bin = "lib/bin.js" } = {}) {
	fs.mkdirSync(path.join(root, "lib"), { recursive: true });
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name, version, bin: { dsh: bin } }));
	fs.writeFileSync(path.join(root, "lib", "bin.js"), "console.log(process.argv.includes('--version') ? '1.2.3' : 'ok');\n");
	return root;
}

test("resolveInstallContext refuses a dsh runtime packed inside app.asar", () => {
	const asarRoot = path.join(tmp, "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh");
	fakePackage(asarRoot);
	assert.throws(
		() => resolveInstallContext(asarRoot, { command: process.execPath, argsPrefix: [], shell: false }),
		/app\.asar/,
		"the read-only bundle must never be treated as an upgradable npm global install"
	);
});

test("electron-host CLI shims carry ELECTRON_RUN_AS_NODE and a BOM-safe ps1", { skip: process.platform !== "win32" }, () => {
	const prefix = path.join(tmp, "prefix");
	const pkg = fakePackage(path.join(prefix, "node_modules", "@deepseek-ai", "dsh"));
	process.versions.electron = "44.7.0";
	try {
		ensureCliLink({ installRoot: pkg, prefix, binDir: prefix, currentVersion: "1.2.3", npm: { command: process.execPath, argsPrefix: [], shell: false } });
	} finally {
		delete process.versions.electron;
	}
	const cmd = fs.readFileSync(path.join(prefix, "dsh.cmd"), "utf8");
	assert.match(cmd, /ELECTRON_RUN_AS_NODE=1/);
	const ps1 = fs.readFileSync(path.join(prefix, "dsh.ps1"), "utf8");
	assert.equal(ps1.charCodeAt(0), 0xFEFF, "Windows PowerShell 5.1 only decodes UTF-8 correctly with a BOM");
	assert.match(ps1, /ELECTRON_RUN_AS_NODE = '1'/);
	const sh = fs.readFileSync(path.join(prefix, "dsh"), "utf8");
	assert.match(sh, /^#!\/bin\/sh\nELECTRON_RUN_AS_NODE=1 exec /);
});

test("normal node-host CLI shims stay plain (non-Electron)", { skip: process.platform !== "win32" }, () => {
	const prefix = path.join(tmp, "prefix-plain");
	const pkg = fakePackage(path.join(prefix, "node_modules", "@deepseek-ai", "dsh"));
	ensureCliLink({ installRoot: pkg, prefix, binDir: prefix, currentVersion: "1.2.3", npm: { command: process.execPath, argsPrefix: [], shell: false } });
	const cmd = fs.readFileSync(path.join(prefix, "dsh.cmd"), "utf8");
	assert.doesNotMatch(cmd, /ELECTRON_RUN_AS_NODE/);
});

test("windowsShortExecPath leaves ASCII paths untouched", () => {
	assert.equal(windowsShortExecPath("C:\\Program Files\\nodejs\\node.exe"), "C:\\Program Files\\nodejs\\node.exe");
});

test("cmd shim falls back to PowerShell for Unicode Node paths and preserves args and exit code", { skip: process.platform !== "win32" }, () => {
	const prefix = path.join(tmp, "unicode-prefix");
	const pkg = fakePackage(path.join(prefix, "node_modules", "@deepseek-ai", "dsh"), { bin: "lib/probe.mjs" });
	const nodeDir = path.join(tmp, "节点目录");
	fs.mkdirSync(nodeDir, { recursive: true });
	const unicodeNode = path.join(nodeDir, "node-运行&.exe");
	// 复制而不是硬链接：Windows 上硬链接与正在运行的 node.exe 共享同一文件对象，
	// 测试清理时 unlink 会 EPERM（CI runner 的临时目录与 Node 安装同卷时必现）。
	fs.copyFileSync(process.execPath, unicodeNode);
	fs.writeFileSync(path.join(pkg, "lib", "probe.mjs"), [
		"import fs from 'node:fs';",
		"fs.writeFileSync(process.env.DSH_SHIM_PROBE, JSON.stringify({ argv: process.argv.slice(2), node: process.execPath }));",
		"process.exitCode = 23;"
	].join("\n"));
	ensureCliLink({ installRoot: pkg, prefix, binDir: prefix, currentVersion: "1.2.3", npm: {}, execPath: unicodeNode });
	const cmd = fs.readFileSync(path.join(prefix, "dsh.cmd"), "utf8");
	assert.match(cmd, /powershell\.exe" .* -File/);
	const resultFile = path.join(tmp, "shim-result.json");
	const result = spawnSync("cmd.exe", ["/d", "/c", path.join(prefix, "dsh.cmd"), "two words", "雪", "percent value"], {
		env: { ...process.env, DSH_SHIM_PROBE: resultFile }, encoding: "utf8", timeout: 30000, windowsHide: true
	});
	assert.equal(result.status, 23, result.stderr || result.stdout);
	assert.deepEqual(JSON.parse(fs.readFileSync(resultFile, "utf8")), {
		argv: ["two words", "雪", "percent value"], node: unicodeNode
	});
});

test("npm allow-scripts capability covers npm 11.19+ and npm 12", () => {
	assert.equal(npmSupportsAllowScripts(null), false);
	assert.equal(npmSupportsAllowScripts({ major: 11, minor: 18, patch: 0 }), false);
	assert.equal(npmSupportsAllowScripts({ major: 11, minor: 19, patch: 1 }), true);
	assert.equal(npmSupportsAllowScripts({ major: 12, minor: 0, patch: 0 }), true);
	assert.deepEqual(allowScriptsArgsFor({ major: 11, minor: 18, patch: 0 }), []);
	const supportedArgs = allowScriptsArgsFor({ major: 11, minor: 19, patch: 1 });
	assert(Array.isArray(supportedArgs) && supportedArgs.length === 1 && supportedArgs[0].startsWith("--allow-scripts="), "npm 11.19+ should pass the allowlist");
	assert.deepEqual(allowScriptsArgsFor(11), [], "legacy numeric major keeps the old conservative behaviour");
});

test("npmVersionTuple parses a real npm --version invocation", () => {
	const fakeNpm = path.join(tmp, "fake-npm.mjs");
	fs.writeFileSync(fakeNpm, "console.log('11.19.1');\n");
	assert.deepEqual(npmVersionTuple(process.execPath, false, [fakeNpm]), { major: 11, minor: 19, patch: 1 });
});

test("Windows busy-file diagnosis is limited to win32 and real occupancy evidence", () => {
	assert.equal(BUSY_FILE_RE.test("EBUSY: resource busy or locked"), true);
	assert.equal(BUSY_FILE_RE.test("EPERM: operation not permitted, rename 'C:\\dsh\\fs_ext.node'"), true);
	assert.equal(BUSY_FILE_RE.test("EPERM: operation not permitted, mkdir 'C:\\dsh'"), false, "bare EPERM is not occupancy");
	const hint = busyFileHint("npm error code EBUSY\nEBUSY: resource busy or locked, unlink 'koffi.node'", { target: "0.2.3-alpha.1" });
	if (process.platform === "win32") {
		assert.match(hint, /完全退出 dsh/);
		assert.match(hint, /@deepseek-ai\/dsh@0\.2\.3-alpha\.1/);
		assert.equal(busyFileHint("EBUSY: resource busy", { kind: "plugin" }), null);
	} else {
		assert.equal(hint, null);
	}
});
