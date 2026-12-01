// 桌面端（官方 Windows/macOS 桌面 App）托管形态的宿主侧回归：
// 只读展示 + 硬拒绝 /update + 插件自更新不自动重启。
// 普通 npm/Node 宿主的行为必须保持不变（Linux 端逻辑不受影响）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DSH_HOME, DATA_DIR, cleanup } from "./helpers/env.mjs";
import { importHost, startHost, request, installFetchStub } from "./helpers/host.mjs";

// 让 currentVersion() 在测试里解析到一个固定的「已安装」版本：
// resolvePackageRoot 会扫描 $DSH_HOME/node_modules/@deepseek-ai/dsh。
const fakeDsh = path.join(DSH_HOME, "node_modules", "@deepseek-ai", "dsh");
fs.mkdirSync(path.join(fakeDsh, "lib"), { recursive: true });
fs.writeFileSync(path.join(fakeDsh, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.5", bin: { dsh: "lib/bin.js" } }));

const mod = await importHost();
const stub = installFetchStub();

function jsonResponse(body, status = 200) {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
// Keep the compatible/incompatible fixtures valid across the Node 18/24 CI matrix.
const compatibleRange = `>=${process.versions.node}`;
const futureRange = `>=${Number(process.versions.node.split(".")[0]) + 1}.0.0`;
function setRegistryFixture() {
	stub.setRegistry((url) => {
		if (url.includes("/-/package/")) {
			return jsonResponse({ latest: "0.2.2-rc.5", next: "0.2.2-rc.5", alpha: "0.2.3-alpha.3" });
		}
		return jsonResponse({
			"dist-tags": { latest: "0.2.2-rc.5", next: "0.2.2-rc.5", alpha: "0.2.3-alpha.3" },
			versions: {
				"0.2.2-rc.5": { version: "0.2.2-rc.5", engines: { node: compatibleRange } },
				"0.2.3-alpha.1": { version: "0.2.3-alpha.1", engines: { node: compatibleRange } },
				"0.2.3-alpha.3": { version: "0.2.3-alpha.3", engines: { node: futureRange } }
			}
		});
	});
	stub.setGithub(() => jsonResponse([], 403));
}
setRegistryFixture();

// 桌面宿主：Electron 版本 + profileContext.name === "desktop"。
process.versions.electron = "44.7.0";
const desktopHost = await startHost(mod, {
	profileContext: { name: "desktop", installAnchor: path.join("C:\\FakeApp", "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh", "package.json") }
});
delete process.versions.electron;
// 普通 npm/Node 宿主：无 Electron、profile 为 web。
const npmHost = await startHost(mod, { profileContext: { name: "web" } });

test.after(async () => {
	stub.restore();
	await desktopHost.close();
	await npmHost.close();
	cleanup();
});

async function resetSource(host) {
	await request(host.port, "/dsh-about/source", {
		method: "POST",
		headers: { "content-type": "application/json", origin: host.url },
		body: JSON.stringify({ source: "official" })
	});
}

test("desktopRuntimeInfo only treats Electron + desktop/as a-suppressed signals as managed", () => {
	const desktopCtx = { get: (name) => (name === "profileContext" ? { name: "desktop" } : undefined) };
	assert.equal(mod.desktopRuntimeInfo(desktopCtx, { electron: "44.7.0" }).managed, true);
	assert.equal(mod.desktopRuntimeInfo(desktopCtx, { electron: undefined }).managed, false, "plain Node host is never managed");
	const webCtx = { get: () => ({ name: "web" }) };
	assert.equal(mod.desktopRuntimeInfo(webCtx, { electron: "44.7.0" }).managed, false, "Electron-hosted web profile without asar is not the packaged desktop");
	// 本版本 profileContext 没有 name，只暴露打包应用注入的 packageManager：
	// 它本身就是「自带运行时」的信号，必须能单独把打包桌面端判出来。
	const packagedCtx = { get: () => ({ packageManager: { command: "C:\\app\\DeepSeek Harness.exe", args: ["pnpm.mjs"], env: {} } }) };
	const packaged = mod.desktopRuntimeInfo(packagedCtx, { electron: "44.7.0" });
	assert.equal(packaged.managed, true);
	assert.equal(packaged.packageManager.command, "C:\\app\\DeepSeek Harness.exe", "desktop carrier 的 pnpm 运行时必须下发给插件自更新");
	assert.equal(mod.desktopRuntimeInfo({ get: () => undefined }, { electron: undefined }).managed, false);
});

test("/describe reports the desktop management state", async () => {
	const desktop = await request(desktopHost.port, "/dsh-about/describe");
	assert.equal(desktop.status, 200);
	assert.equal(desktop.json.desktop.managed, true);
	assert.equal(desktop.json.desktop.profile, "desktop");
	const npm = await request(npmHost.port, "/dsh-about/describe");
	assert.equal(npm.json.desktop.managed, false);
});

test("/update is hard-blocked on desktop even for a valid-looking request", async () => {
	await resetSource(desktopHost);
	const r = await request(desktopHost.port, "/dsh-about/update", {
		method: "POST",
		headers: { "content-type": "application/json", origin: desktopHost.url },
		body: JSON.stringify({ version: "9.9.9" })
	});
	assert.equal(r.status, 409);
	assert.equal(r.json.code, "desktop-managed");
	assert.match(r.json.error, /桌面应用管理/);
	assert.equal(fs.existsSync(path.join(DATA_DIR, "update.lock")), false, "no lock is created");
	assert.equal(fs.existsSync(path.join(DATA_DIR, "update-state.json")), false, "no update state is created");
});

test("/versions offers nothing installable on desktop", async () => {
	await resetSource(desktopHost);
	const r = await request(desktopHost.port, "/dsh-about/versions");
	assert.equal(r.status, 200);
	assert.equal(r.json.desktopManaged, true);
	assert.deepEqual(r.json.versions, []);
	assert.equal(r.json.newest, null);
	assert.equal(r.json.latest, null, "desktop never queries the npm registry for installable versions");
});

test("/check on desktop stays on the official RC channel and ignores alpha", async () => {
	setRegistryFixture();
	await resetSource(desktopHost);
	const r = await request(desktopHost.port, "/dsh-about/check", {
		method: "POST",
		headers: { "content-type": "application/json", origin: desktopHost.url },
		body: "{}"
	});
	assert.equal(r.status, 200);
	assert.equal(r.json.desktopManaged, true);
	assert.equal(r.json.officialOnly, true);
	assert.equal(r.json.newest, "0.2.2-rc.5", "alpha must not be recommended on desktop");
	assert.equal(r.json.updateAvailable, false);
	assert.equal(r.json.preview.newest, "0.2.3-alpha.3", "alpha is returned as information only");
	assert.equal(r.json.newestNodeCompatible, true);
});

test("/check on npm keeps the existing alpha-aware behaviour", async () => {
	setRegistryFixture();
	await resetSource(npmHost);
	const r = await request(npmHost.port, "/dsh-about/check", {
		method: "POST",
		headers: { "content-type": "application/json", origin: npmHost.url },
		body: "{}"
	});
	assert.equal(r.status, 200);
	assert.equal(r.json.desktopManaged, false);
	assert.equal(r.json.newest, "0.2.3-alpha.3");
	assert.equal(r.json.updateAvailable, true);
	assert.equal(r.json.preview, null);
});

test("/versions on npm marks Node-incompatible targets", async () => {
	setRegistryFixture();
	await resetSource(npmHost);
	const r = await request(npmHost.port, "/dsh-about/versions");
	assert.equal(r.status, 200);
	assert.equal(r.json.desktopManaged, false);
	const alpha3 = r.json.versions.find((v) => v.version === "0.2.3-alpha.3");
	const alpha1 = r.json.versions.find((v) => v.version === "0.2.3-alpha.1");
	assert(alpha3, "alpha.3 is still listed for npm installs");
	assert.equal(alpha3.nodeCompatible, false);
	assert.equal(alpha3.nodeRange, futureRange);
	assert.equal(alpha1.nodeCompatible, true);
	assert.equal(alpha1.nodeRange, compatibleRange);
});
