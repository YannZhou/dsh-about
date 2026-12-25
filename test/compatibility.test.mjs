import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { satisfies } from "../lib/semver.js";
import { clearOfficialCompatibilityCache, pluginCompatibilityWarningsFor, pluginPeerWarningsFor } from "../lib/install-context.mjs";
import { makeFixture } from "./helpers/update-fixture.mjs";

const cases = [
 ["0.2.2", ">=0.2.0 <0.3.0", true], ["0.3.0", ">=0.2.0 <0.3.0", false],
 ["0.2.2-rc.3", "*", false], ["0.2.3-rc.1", "^0.2.2-rc.1", false], ["0.2.2-rc.3", "^0.2.2-rc.1", true],
 ["0.2.2", "^0.2.2-rc.1", true], ["0.3.0", "^0.2.2", false], ["0.0.4", "^0.0.3", false],
 ["1.9.0", "^1.2.3", true], ["2.0.0", "^1.2.3", false], ["1.2.9", "~1.2.3", true], ["1.3.0", "~1.2.3", false],
 ["1.9.0", "~1", true], ["0.2.3", "^0.2", true], ["0.9.1", "^0", true], ["1.0.0", "^0", false],
 ["1.2.9", "1.2.x", true], ["1.3.0", "1.2.*", false], ["1.9.0", "1", true], ["1.2.9", "1.2", true],
 ["1.3.0", ">1.2", true], ["1.2.99", ">1.2", false], ["1.2.99", "<=1.2", true], ["1.3.0", "<=1.2", false],
 ["1.2.0", "<1.2", false], ["1.1.99", "<1.2", true], ["2.3.99", "1.2 - 2.3", true], ["2.4.0", "1.2 - 2.3", false],
 ["2.3.4", "1.2.3 - 2.3.4", true], ["1.2.2", "1.2.3 - 2.3.4", false], ["2.2.0", "^1.0.0 || >=2.1.0 <3", true],
 ["3.0.0", "^1.0.0 || >=2.1.0 <3", false], ["1.2.3+build", "=1.2.3", true], ["1.2.3", ">= 1.2.0 < 2", true],
 ["1.2.3", "", true], ["1.2.3-rc.1", "", false], ["1.2.3", ">*", false], ["1.2.3", "<=*", true],
 ["1.2.3-rc.1", ">=1.2.3-rc.0 <1.3.0", true], ["1.2.4-rc.1", ">=1.2.3-rc.0 <1.3.0", false],
 ["1.2.3", "not-a-range", null], ["1.2.3", ">=1.2.3 garbage", null], ["bad", "*", null],
 ["1.2.3", "==1.2.3", null], ["1.2.3", ">==1.2.3", null], ["1.2.3", "<==1.2.3", null],
 ["1.2.3", "^=1.2.3", true], ["1.2.3", "~=1.2.3", true], ["1.2.3", "~>=1.2.3", true],
 ["1.5.0", "^1.x.3", true], ["2.0.0", "^1.x.3", false], ["1.5.0", "~1.x.3", true],
 ["1.5.0", "1.x.3", null], ["1.5.0", "^1.x.01", null], ["1.5.0", "1.x.3 - 2", true],
 ["1.2.3", "1.2.x-alpha", true], ["1.3.0", "1.2.x-alpha", false], ["1.2.3-alpha", "1.2.x-alpha", false],
 ["1.2.3", "1.2-alpha", null], ["1.2.3", "1.2.x-alpha..1", null], ["1.2.3", "1.2.x-01", null],
 ["1.2.3", "1.2.x+build", true], ["1.2.3", "^9007199254740991.0.0", null],
 ["1.5.0", "1.2.3 - 2.0.0 <3", null], ["1.5.0", ">=1.0.0 1.2.3 - 2.0.0", null],
 ["1.5.0", "1.2.3 - 2.0.0 x", null], ["1.5.0", "1.2.3 - 2.0.0 - 3.0.0", null],
 ["1.5.0", "1.2.3 - 2.0.0", true], ["1.5.0", "1.2.3 - 2.0.0 || 3.0.0 - 4.0.0", true],
 ["1.5.0", "1.2.3 - 2.0.0 || 3.0.0", true], ["1.5.0", "=1.2 - 2.0.0", true],
 ["1.5.0", "=1.2.3 - 2.0.0", null]
];
for (const [actual, range, expected] of cases) test(`peer ${actual} satisfies ${JSON.stringify(range)} -> ${expected}`, () => assert.equal(satisfies(actual, range), expected));

const dshPrereleasePeerRanges = [
 ["0.2.2-rc.3", "^0.1.0-rc.6 || ^0.1.2-alpha.2 || ^0.2.0-rc.1"],
 ["0.2.2-rc.3", "^0.1.7-rc.1 || ^0.2.0-rc.1"],
 ["0.2.2-rc.3", "^0.1.0-rc.7 || ^0.1.1-rc.2 || ^0.1.2-alpha.2 || ^0.2.0-rc.1 || ^0.2.1-alpha.3 || ^0.2.1-rc.1"]
];
for (const [actual, range] of dshPrereleasePeerRanges) test("dsh prerelease policy accepts " + actual + " for " + JSON.stringify(range), () => assert.equal(satisfies(actual, range, { includePrerelease: true }), true));
test("dsh prerelease policy still rejects an unrelated prerelease", () => assert.equal(satisfies("0.3.0-rc.1", "^0.1.7-rc.1 || ^0.2.0-rc.1", { includePrerelease: true }), false));

test("hyphen ranges require a whole clause and stay node-semver compatible under includePrerelease", () => {
	const invalid = [
		"1.2.3 - 2.0.0 <3",
		">=1.0.0 1.2.3 - 2.0.0",
		"1.2.3 - 2.0.0 x",
		"1.2.3 - 2.0.0 - 3.0.0"
	];
	for (const range of invalid) {
		assert.equal(satisfies("1.5.0", range, { includePrerelease: true }), null, `${range} must be invalid`);
		assert.equal(satisfies("0.4.0-alpha.1", range, { includePrerelease: true }), null, `${range} must be invalid`);
	}
	// 合法 hyphen range 仍按 node-semver 的 includePrerelease 上界语义工作。
	assert.equal(satisfies("1.5.0", "1.2.3 - 2.0.0", { includePrerelease: true }), true);
	assert.equal(satisfies("1.2.3-alpha", "1.2.3 - 2.0.0", { includePrerelease: true }), true);
	assert.equal(satisfies("2.0.1-0", "1.2.3 - 2.0.0", { includePrerelease: true }), false);
	assert.equal(satisfies("0.4.0-alpha.1", "0.1.0 - 0.5.0", { includePrerelease: true }), true);
});

function writePackage(dir, pkg) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg)); }
function writeBundle(dir, pkg) {
	writePackage(dir, { ...pkg, dsh: { bundle: { patch: "./cordis.patch.yml" }, ...(pkg.dsh ?? {}) } });
}
/** 写一个带 node_modules 与（默认）package.json 的 profile。 */
function writeProfile(home, profile, packages, { manifest = true } = {}) {
	const dir = path.join(home, "profiles", profile);
	const modules = path.join(dir, "node_modules");
	fs.mkdirSync(modules, { recursive: true });
	for (const pkg of packages) writeBundle(path.join(modules, pkg.name), pkg);
	if (manifest) writePackage(dir, { name: `dsh-profile-${profile}`, dependencies: Object.fromEntries(packages.map((pkg) => [pkg.name, "*"])) });
	return { dir, modules };
}
/** 改 fixture 里 @deepseek-ai/dsh 的版本，模拟运行中的 DSH 版本。 */
function setRuntimeVersion(f, version) {
	const file = path.join(f.installRoot, "package.json");
	const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
	pkg.version = version;
	fs.writeFileSync(file, JSON.stringify(pkg));
}
/** 在 fixture 的 DSH 安装树里放一个最小的官方 app-boot 包，验证官方接口优先。 */
function writeOfficialAppBoot(hostRoot, source) {
	const dir = path.join(hostRoot, "node_modules", "@deepseek-ai", "dsh-app-boot");
	writePackage(dir, {
		name: "@deepseek-ai/dsh-app-boot", version: "0.4.0-alpha.1", type: "module",
		main: "lib/index.js", exports: { ".": "./lib/index.js", "./package.json": "./package.json" }
	});
	fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
	fs.writeFileSync(path.join(dir, "lib", "index.js"), source);
}
const JOI_RANGE = "^0.1.7-rc.1 || ^0.2.0-rc.1 || ^0.3.0-rc.1";
const JOI_DSH_RANGE = `${JOI_RANGE} || ^0.4.0-alpha.1`;

test("engines.dsh alone decides and ignores stale peer ranges (dsh-joi-channel-theme@0.2.4 regression)", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "joi-home");
	const { dir } = writeProfile(home, "web", [{
		name: "dsh-joi-channel-theme", version: "0.2.4",
		engines: { dsh: JOI_DSH_RANGE },
		peerDependencies: { "@deepseek-ai/dsh-settings": JOI_RANGE }
	}]);
	// 官方规则：有 engines.dsh 时 peerDependencies 被忽略 → 不提示。
	assert.deepEqual(pluginPeerWarningsFor(home, f.installRoot), []);
	// 去掉 engines.dsh 后旧 peer 范围才真正不满足运行时版本。
	const manifest = path.join(dir, "node_modules", "dsh-joi-channel-theme", "package.json");
	const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
	delete pkg.engines;
	fs.writeFileSync(manifest, JSON.stringify(pkg));
	const warnings = pluginPeerWarningsFor(home, f.installRoot);
	assert.equal(warnings.length, 1);
	assert.equal(warnings[0].plugin, "dsh-joi-channel-theme");
	assert.deepEqual(warnings[0].mismatches, [`@deepseek-ai/dsh-settings: needs ${JOI_RANGE}, has 0.4.0-alpha.1`]);
});

test("a failing engines.dsh is reported alone even when peers would match", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "engines-fail-home");
	writeProfile(home, "web", [{
		name: "plugin-engines-fail", version: "1.0.0",
		engines: { dsh: "^0.3.0-rc.1" },
		peerDependencies: { "@deepseek-ai/dsh-settings": "^0.4.0-alpha.1" }
	}]);
	assert.deepEqual(pluginPeerWarningsFor(home, f.installRoot), [{
		profile: "web", plugin: "plugin-engines-fail", version: "1.0.0",
		mismatches: ["engines.dsh: needs ^0.3.0-rc.1, has 0.4.0-alpha.1"]
	}]);
});

test("without engines.dsh, dsh peers compare with the running DSH version, not installed component copies", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "peer-runtime-home");
	const { modules } = writeProfile(home, "web", [{
		name: "plugin-peer-runtime", version: "1.0.0",
		peerDependencies: { "@deepseek-ai/dsh-settings": "^0.4.0-alpha.1", "@deepseek-ai/dsh": "^0.4.0-alpha.1", react: "^18.2.0" }
	}]);
	// 故意放一个版本完全不同的已安装副本；官方不看它，只看运行期 DSH 版本。
	writePackage(path.join(modules, "@deepseek-ai", "dsh-settings"), { name: "@deepseek-ai/dsh-settings", version: "9.9.9" });
	assert.deepEqual(pluginPeerWarningsFor(home, f.installRoot), []);
	const manifest = path.join(modules, "plugin-peer-runtime", "package.json");
	const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
	pkg.peerDependencies = {
		"@deepseek-ai/dsh-settings": "^0.3.0-rc.1",
		"@deepseek-ai/dsh": "^0.3.0-rc.1",
		react: "^16.0.0"
	};
	fs.writeFileSync(manifest, JSON.stringify(pkg));
	const warnings = pluginPeerWarningsFor(home, f.installRoot);
	assert.equal(warnings.length, 1);
	assert.deepEqual(warnings[0].mismatches, [
		"@deepseek-ai/dsh-settings: needs ^0.3.0-rc.1, has 0.4.0-alpha.1",
		"@deepseek-ai/dsh: needs ^0.3.0-rc.1, has 0.4.0-alpha.1"
	], "exact @deepseek-ai/dsh peer and dsh-* peers are checked; unrelated peers are ignored");
});

test("workspace peer aliases mean the runtime version, but workspace engines.dsh does not", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "workspace-home");
	writeProfile(home, "web", [
		{ name: "plugin-workspace-peer", version: "1.0.0", peerDependencies: { "@deepseek-ai/dsh-settings": "workspace:^" } },
		{ name: "plugin-workspace-engines", version: "1.0.0", engines: { dsh: "workspace:*" } }
	]);
	assert.deepEqual(pluginPeerWarningsFor(home, f.installRoot), [{
		profile: "web", plugin: "plugin-workspace-engines", version: "1.0.0",
		mismatches: ["engines.dsh: needs workspace:*, has 0.4.0-alpha.1"]
	}]);
});

test("exact-version exemptions in profile compatibility.json suppress warnings", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "exempt-home");
	const { dir } = writeProfile(home, "web", [{
		name: "plugin-exempt", version: "2.0.0",
		engines: { dsh: "^0.3.0-rc.1" }
	}]);
	const compatibility = path.join(dir, "compatibility.json");
	fs.writeFileSync(compatibility, JSON.stringify({ "plugin-exempt@2.0.0": ["0.4.0-alpha.1"] }));
	assert.deepEqual(pluginPeerWarningsFor(home, f.installRoot), []);
	// 豁免只对精确版本生效。
	fs.writeFileSync(compatibility, JSON.stringify({ "plugin-exempt@2.0.0": ["0.4.0-alpha.2"] }));
	assert.equal(pluginPeerWarningsFor(home, f.installRoot).length, 1);
	// 损坏的 compatibility.json 按无豁免处理，不影响扫描。
	fs.writeFileSync(compatibility, "{not json");
	assert.equal(pluginPeerWarningsFor(home, f.installRoot).length, 1);
});

test("an explicit active profile limits the scan; without one all profiles are scanned", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "profile-scope-home");
	const { dir: webDir } = writeProfile(home, "web", [{
		name: "plugin-bad", version: "1.0.0", engines: { dsh: "^0.3.0-rc.1" }
	}]);
	writeProfile(home, "headless", [{
		name: "plugin-good", version: "1.0.0", engines: { dsh: "^0.4.0-alpha.1" }
	}]);
	assert.equal(pluginPeerWarningsFor(home, f.installRoot, { profileDir: webDir }).length, 1);
	assert.deepEqual(pluginPeerWarningsFor(home, f.installRoot, { profileDir: path.join(home, "profiles", "headless") }), []);
	assert.equal(pluginPeerWarningsFor(home, f.installRoot).length, 1, "fallback scans every profile");
});

test("ignores stale node_modules leftovers, non-bundle dependencies, and respects declared packages", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "inventory-home");
	const { dir, modules } = writeProfile(home, "web", [
		{ name: "plugin-installed", version: "1.0.0", engines: { dsh: "^0.4.0-alpha.1" } }
	]);
	// 不在 profile 依赖清单里的残留 bundle：不提示。
	writeBundle(path.join(modules, "stale-bundle"), { name: "stale-bundle", version: "0.1.0", engines: { dsh: "^0.2.0" } });
	// 普通依赖（没有 dsh.bundle）：即使声明不兼容也不算已安装插件。
	writePackage(path.join(modules, "plain-dependency"), { name: "plain-dependency", version: "0.1.0", engines: { dsh: "^0.2.0" } });
	assert.deepEqual(pluginPeerWarningsFor(home, f.installRoot), []);
	// 清单缺失时退回扫描 node_modules 中的全部 bundle。
	const manifest = path.join(dir, "package.json");
	fs.rmSync(manifest, { force: true });
	const warnings = pluginPeerWarningsFor(home, f.installRoot);
	assert.equal(warnings.length, 1);
	assert.equal(warnings[0].plugin, "stale-bundle");
});

test("resolves declared plugins from the shared profiles/node_modules tree", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "shared-modules-home");
	writeBundle(path.join(home, "profiles", "node_modules", "shared-plugin"), {
		name: "shared-plugin", version: "1.0.0", engines: { dsh: "^0.3.0-rc.1" }
	});
	const profileDir = path.join(home, "profiles", "web");
	writePackage(profileDir, { dependencies: { "shared-plugin": "*" } });
	const warnings = pluginPeerWarningsFor(home, f.installRoot, { profileDir });
	assert.equal(warnings.length, 1);
	assert.equal(warnings[0].plugin, "shared-plugin");
	assert.deepEqual(warnings[0].mismatches, ["engines.dsh: needs ^0.3.0-rc.1, has 0.4.0-alpha.1"]);
});

test("requires dsh.bundle.patch and ignores optional-only dependencies unless selected", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "bundle-shape-home");
	const { dir } = writeProfile(home, "web", [
		// 有 dsh.bundle 但没有 patch：官方插件列表不按可管理 bundle 处理。
		{ name: "plugin-no-patch", version: "1.0.0", engines: { dsh: "^0.3.0-rc.1" }, dsh: { bundle: { platforms: ["linux"] } } },
		{ name: "plugin-optional", version: "1.0.0", engines: { dsh: "^0.3.0-rc.1" } }
	]);
	writePackage(dir, {
		dependencies: { "plugin-no-patch": "*" },
		optionalDependencies: { "plugin-optional": "*" }
	});
	assert.deepEqual(pluginPeerWarningsFor(home, f.installRoot, { profileDir: dir }), []);
	// 被 dsh.profile.bundles 选中后，optional 依赖才纳入已安装插件。
	writePackage(dir, {
		dependencies: { "plugin-no-patch": "*" },
		optionalDependencies: { "plugin-optional": "*" },
		dsh: { profile: { bundles: ["plugin-optional"] } }
	});
	const warnings = pluginPeerWarningsFor(home, f.installRoot, { profileDir: dir });
	assert.equal(warnings.length, 1);
	assert.equal(warnings[0].plugin, "plugin-optional");
});

test("resolves declared bundles from the installation tree before the profile tree", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	writeBundle(path.join(f.installRoot, "node_modules", "@fixture", "bundle"), {
		name: "@fixture/bundle", version: "0.4.0-alpha.1", engines: { dsh: "^0.4.0-alpha.1" }
	});
	const home = path.join(f.base, "anchor-home");
	const { dir } = writeProfile(home, "web", [
		{ name: "@fixture/bundle", version: "0.3.0", engines: { dsh: "^0.3.0-rc.1" } }
	]);
	// 官方 resolveBundleDir 先查 dsh 安装树；profile 里的旧副本不应触发误报。
	assert.deepEqual(pluginPeerWarningsFor(home, f.installRoot, { profileDir: dir }), []);
});

test("malformed requirement declarations are reported instead of crashing the scan", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "malformed-home");
	writeProfile(home, "web", [
		{ name: "plugin-bad-engines", version: "1.0.0", engines: { dsh: 7 } },
		{ name: "plugin-bad-peer", version: "1.0.0", peerDependencies: { "@deepseek-ai/dsh-settings": 7 } }
	]);
	const warnings = pluginPeerWarningsFor(home, f.installRoot);
	assert.equal(warnings.length, 2);
	assert.match(warnings.find((w) => w.plugin === "plugin-bad-engines").mismatches[0], /engines\.dsh: invalid range 7/);
	assert.match(warnings.find((w) => w.plugin === "plugin-bad-peer").mismatches[0], /invalid range 7/);
});

test("reports a scan error when the running DSH version cannot be determined", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	fs.rmSync(path.join(f.installRoot, "package.json"), { force: true });
	const warnings = pluginPeerWarningsFor(path.join(f.base, "missing-runtime-home"), f.installRoot);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0].error, /无法确定当前 DSH 版本/);
});

test("uses the official evaluatePluginCompatibility and exemptions when the installation provides them", async t => {
	const f = makeFixture();
	t.after(() => {
		clearOfficialCompatibilityCache(f.installRoot);
		delete globalThis.__dshAboutOfficialCompatCalls;
		f.cleanup();
	});
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "official-home");
	// 用非默认 profile 名，确保官方豁免读取确实用的是传入的 profileDir，而不是回退到 web。
	const { dir } = writeProfile(home, "custom", [
		// 本地实现会接受它，但官方判定拒绝 → 使用官方结果才出现告警。
		{ name: "official-call", version: "1.0.0", engines: { dsh: "^0.4.0-alpha.1" } },
		// 本地实现会拒绝它，但官方豁免表放行 → 不出现告警。
		{ name: "official-exempt", version: "1.0.0", engines: { dsh: "^0.3.0" } }
	]);
	globalThis.__dshAboutOfficialCompatCalls = [];
	writeOfficialAppBoot(f.installRoot, [
		"export function evaluatePluginCompatibility(manifest, exemptions, runtimeVersion) {",
		"  const exempted = exemptions[`${manifest.name}@${manifest.version}`]?.includes(runtimeVersion) === true;",
		"  if (manifest.name === 'official-call') return { name: manifest.name, version: manifest.version, runtimeVersion, requirements: { 'engines.dsh': 'official-says-no' }, exempted: false };",
		"  // 与真实 app-boot 一致：命中豁免时仍返回 issue，只是 exempted: true。",
		"  if (manifest.name === 'official-exempt') return { name: manifest.name, version: manifest.version, runtimeVersion, requirements: { 'engines.dsh': '^0.3.0' }, exempted };",
		"  return undefined;",
		"}",
		"export function readProfileVersionExemptions(profileDir) {",
		"  globalThis.__dshAboutOfficialCompatCalls?.push(profileDir);",
		`  return profileDir === ${JSON.stringify(dir)} ? { 'official-exempt@1.0.0': ['0.4.0-alpha.1'] } : {};`,
		"}"
	].join("\n"));
	const warnings = await pluginCompatibilityWarningsFor(home, f.installRoot, { profileDir: dir });
	assert.deepEqual(globalThis.__dshAboutOfficialCompatCalls, [dir], "readProfileVersionExemptions must receive the active profile directory");
	assert.deepEqual(warnings, [{
		profile: "custom", plugin: "official-call", version: "1.0.0",
		mismatches: ["engines.dsh: needs official-says-no, has 0.4.0-alpha.1"]
	}]);
});

test("falls back to the local evaluator when no official app-boot export is available", async t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "fallback-home");
	const { dir } = writeProfile(home, "web", [
		{ name: "local-plugin", version: "1.0.0", engines: { dsh: "^0.3.0-rc.1" } }
	]);
	const warnings = await pluginCompatibilityWarningsFor(home, f.installRoot, { profileDir: dir });
	assert.equal(warnings.length, 1);
	assert.deepEqual(warnings[0].mismatches, ["engines.dsh: needs ^0.3.0-rc.1, has 0.4.0-alpha.1"]);
});

test("retries the official evaluator after app-boot first failed to load", async t => {
	const f = makeFixture();
	t.after(() => { clearOfficialCompatibilityCache(f.installRoot); f.cleanup(); });
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "retry-load-home");
	const { dir } = writeProfile(home, "web", [
		{ name: "retry-plugin", version: "1.0.0", engines: { dsh: "^0.3.0-rc.1" } }
	]);
	// 第一次 app-boot 缺失：退回本地实现。
	const before = await pluginCompatibilityWarningsFor(home, f.installRoot, { profileDir: dir });
	assert.deepEqual(before, [{
		profile: "web", plugin: "retry-plugin", version: "1.0.0",
		mismatches: ["engines.dsh: needs ^0.3.0-rc.1, has 0.4.0-alpha.1"]
	}]);
	// 同一 hostRoot 补上 app-boot 后，不应继续复用上一次的失败结果。
	writeOfficialAppBoot(f.installRoot, [
		"export function evaluatePluginCompatibility(manifest, exemptions, runtimeVersion) {",
		"  return { name: manifest.name, version: manifest.version, runtimeVersion, requirements: { 'engines.dsh': 'official-after-retry' }, exempted: false };",
		"}"
	].join("\n"));
	const after = await pluginCompatibilityWarningsFor(home, f.installRoot, { profileDir: dir });
	assert.deepEqual(after, [{
		profile: "web", plugin: "retry-plugin", version: "1.0.0",
		mismatches: ["engines.dsh: needs official-after-retry, has 0.4.0-alpha.1"]
	}]);
});

test("reloads an app-boot module repaired after it provided no evaluator", async t => {
	const f = makeFixture();
	t.after(() => { clearOfficialCompatibilityCache(f.installRoot); f.cleanup(); });
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "retry-repair-home");
	const { dir } = writeProfile(home, "web", [
		{ name: "repair-plugin", version: "1.0.0", engines: { dsh: "^0.3.0-rc.1" } }
	]);
	// 模块能导入但没有公开判定函数（损坏/极旧安装）→ 退回本地实现。
	writeOfficialAppBoot(f.installRoot, "export const notTheEvaluator = true;\n");
	const before = await pluginCompatibilityWarningsFor(home, f.installRoot, { profileDir: dir });
	assert.deepEqual(before, [{
		profile: "web", plugin: "repair-plugin", version: "1.0.0",
		mismatches: ["engines.dsh: needs ^0.3.0-rc.1, has 0.4.0-alpha.1"]
	}]);
	// 修复为公开 evaluatePluginCompatibility 后，Node 的 ESM 模块缓存中旧模块必须被绕过。
	writeOfficialAppBoot(f.installRoot, [
		"export function evaluatePluginCompatibility(manifest, exemptions, runtimeVersion) {",
		"  return { name: manifest.name, version: manifest.version, runtimeVersion, requirements: { 'engines.dsh': 'official-after-repair' }, exempted: false };",
		"}"
	].join("\n"));
	const after = await pluginCompatibilityWarningsFor(home, f.installRoot, { profileDir: dir });
	assert.deepEqual(after, [{
		profile: "web", plugin: "repair-plugin", version: "1.0.0",
		mismatches: ["engines.dsh: needs official-after-repair, has 0.4.0-alpha.1"]
	}]);
});

test("local fallback reports invalid hyphen engine ranges as incompatible", t => {
	const f = makeFixture(); t.after(() => f.cleanup());
	setRuntimeVersion(f, "0.4.0-alpha.1");
	const home = path.join(f.base, "invalid-hyphen-home");
	const { dir } = writeProfile(home, "web", [
		{ name: "plugin-bad-hyphen", version: "1.0.0", engines: { dsh: "1.2.3 - 2.0.0 <3" } },
		{ name: "plugin-valid-hyphen", version: "1.0.0", engines: { dsh: "0.1.0 - 0.5.0" } }
	]);
	const warnings = pluginPeerWarningsFor(home, f.installRoot, { profileDir: dir });
	assert.deepEqual(warnings, [{
		profile: "web", plugin: "plugin-bad-hyphen", version: "1.0.0",
		mismatches: ["engines.dsh: needs 1.2.3 - 2.0.0 <3, has 0.4.0-alpha.1"]
	}]);
});
