import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DSH_HOME, DATA_DIR, cleanup } from "./helpers/env.mjs";
import { importHost, startHost, request, installFetchStub } from "./helpers/host.mjs";
import { writeJsonAtomic } from "../lib/update-state.mjs";

// A small installed dsh manifest lets the host endpoints report a version and
// compare npm data without touching the real machine installation.
const fakeDsh = path.join(DSH_HOME, "node_modules", "@deepseek-ai", "dsh");
fs.mkdirSync(path.join(fakeDsh, "lib"), { recursive: true });
fs.writeFileSync(path.join(fakeDsh, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: "3.0.0", bin: { dsh: "lib/bin.js" } }));

const mod = await importHost();
const stub = installFetchStub();
const host = await startHost(mod);
const sourceFile = path.join(DATA_DIR, "source.json");
const releasesCache = path.join(DATA_DIR, "releases-cache.json");

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const setOfficialSource = () => request(host.port, "/dsh-about/source", {
	method: "POST", headers: { "content-type": "application/json", origin: host.url }, body: JSON.stringify({ source: "official" })
});

test.beforeEach(async () => {
	fs.rmSync(releasesCache, { force: true });
	await setOfficialSource();
});
test.after(async () => {
	stub.restore();
	await host.close();
	cleanup();
});

test("GET/POST /source lists three sources and persists a valid switch", async () => {
	const list = await request(host.port, "/dsh-about/source");
	assert.equal(list.status, 200);
	assert.deepEqual(list.json.sources.map((s) => s.id), ["official", "npmmirror", "local"]);
	const response = await request(host.port, "/dsh-about/source", {
		method: "POST", headers: { "content-type": "application/json", origin: host.url }, body: JSON.stringify({ source: "npmmirror" })
	});
	assert.equal(response.status, 200);
	assert.equal(response.json.current, "npmmirror");
	assert.deepEqual(JSON.parse(fs.readFileSync(sourceFile, "utf8")), { source: "npmmirror" });
	await setOfficialSource();
	assert.equal(JSON.parse(fs.readFileSync(sourceFile, "utf8")).source, "official");
});

const postJson = (endpoint, body) => request(host.port, "/dsh-about/" + endpoint, {
	method: "POST", headers: { "content-type": "application/json", origin: host.url }, body: JSON.stringify(body)
});

test("switching source changes the registry used by check, including the version metadata", async () => {
	stub.setGithub(() => jsonResponse([]));
	stub.setRegistry((url) => {
		const latest = new URL(url).hostname === "registry.npmjs.org" ? "3.1.0" : "3.2.0";
		return jsonResponse(url.endsWith("/dist-tags") ? { latest } : { versions: { [latest]: { engines: { node: ">=18" } } } });
	});
	for (const [source, domain, version] of [
		["npmmirror", "registry.npmmirror.com", "3.2.0"], ["official", "registry.npmjs.org", "3.1.0"]
	]) {
		assert.equal((await postJson("source", { source })).json.current, source);
		const start = stub.calls.length;
		const result = await postJson("check", {});
		assert.equal(result.json.newest, version, result.body);
		const urls = stub.calls.slice(start).map(({ url }) => url).filter((url) => url.includes("@deepseek-ai/dsh"));
		assert.deepEqual(urls, ["https://" + domain + "/-/package/@deepseek-ai/dsh/dist-tags", "https://" + domain + "/@deepseek-ai/dsh"]);
	}
});

test("a concurrent source change cannot mix registries inside a running check", async () => {
	let unblock, signal;
	const started = new Promise((resolve) => { signal = resolve; });
	const delay = new Promise((resolve) => { unblock = resolve; });
	const urls = [];
	stub.setGithub(() => jsonResponse([]));
	stub.setRegistry(async (url) => {
		urls.push(url);
		if (url.endsWith("/dist-tags")) {
			signal();
			await delay;
			return jsonResponse({ latest: "3.1.0" });
		}
		return jsonResponse({ versions: { "3.1.0": {} } });
	});
	const pending = postJson("check", {});
	await started;
	try {
		assert.equal((await postJson("source", { source: "npmmirror" })).json.current, "npmmirror");
	} finally { unblock(); }
	assert.equal((await pending).json.newest, "3.1.0");
	assert.deepEqual(urls.map(url => new URL(url).hostname), ["registry.npmjs.org", "registry.npmjs.org"]);
});

test("a failed registry selection write leaves the active source unchanged", async (t) => {
	fs.rmSync(sourceFile);
	fs.mkdirSync(sourceFile);
	t.after(() => fs.rmSync(sourceFile, { recursive: true, force: true }));
	const result = await postJson("source", { source: "npmmirror" });
	assert.equal(result.status, 500);
	assert.match(result.json.error, /保存更新源失败/);
	assert.equal((await request(host.port, "/dsh-about/source")).json.current, "official");
});

test("POST /ping measures one source and reports reachability", async () => {
	stub.setRegistry(() => jsonResponse({ latest: "3.1.0" }));
	const response = await request(host.port, "/dsh-about/ping", {
		method: "POST", headers: { "content-type": "application/json", origin: host.url }, body: JSON.stringify({ source: "official" })
	});
	assert.equal(response.status, 200);
	assert.equal(response.json.ok, true);
	assert.equal(response.json.source, "official");
	assert(Number.isFinite(response.json.ms));
});

test("GET /plugin reads dist-tags and exposes the available self-update", async () => {
	stub.setRegistry((url) => jsonResponse(url.includes("/-/package/dsh-about/dist-tags")
		? { latest: "9.0.0", next: "9.1.0-rc.1" }
		: { "dist-tags": {}, versions: {} }));
	const response = await request(host.port, "/dsh-about/plugin?force=1");
	assert.equal(response.status, 200);
	assert.equal(response.json.ok, true);
	assert.equal(response.json.name, "dsh-about");
	assert.equal(response.json.latest, "9.0.0");
	assert.equal(response.json.updateAvailable, true);
});

test("GET /compatibility reports the peer warning shape", async () => {
	const response = await request(host.port, "/dsh-about/compatibility");
	assert.equal(response.status, 200);
	assert.equal(response.json.ok, true);
	assert(Array.isArray(response.json.warnings));
	assert.equal(response.json.engineVersion, "3.0.0");
});

test("GET /compatibility gives engines.dsh precedence over peerDependencies", async () => {
	const profile = path.join(DSH_HOME, "profiles", "web");
	const plugin = path.join(profile, "node_modules", "dsh-joi-channel-theme");
	const manifestFile = path.join(plugin, "package.json");
	try {
		fs.mkdirSync(plugin, { recursive: true });
		const manifest = {
			name: "dsh-joi-channel-theme", version: "0.2.4",
			engines: { dsh: "^0.3.0-rc.1 || ^3.0.0" },
			peerDependencies: { "@deepseek-ai/dsh-settings": "^0.3.0-rc.1" },
			dsh: { bundle: { patch: "./cordis.patch.yml" } }
		};
		fs.writeFileSync(manifestFile, JSON.stringify(manifest));
		fs.writeFileSync(path.join(profile, "package.json"), JSON.stringify({ dependencies: { "dsh-joi-channel-theme": "0.2.4" } }));
		const compatible = await request(host.port, "/dsh-about/compatibility");
		assert.deepEqual(compatible.json.warnings, [], "engines.dsh alone decides and ignores the stale peer range");
		delete manifest.engines;
		fs.writeFileSync(manifestFile, JSON.stringify(manifest));
		const incompatible = await request(host.port, "/dsh-about/compatibility");
		assert.equal(incompatible.json.warnings.length, 1);
		assert.equal(incompatible.json.warnings[0].plugin, "dsh-joi-channel-theme");
		assert.deepEqual(incompatible.json.warnings[0].mismatches, ["@deepseek-ai/dsh-settings: needs ^0.3.0-rc.1, has 3.0.0"]);
	} finally {
		fs.rmSync(path.join(DSH_HOME, "profiles"), { recursive: true, force: true });
	}
});

test("currentProfileInfo uses profileContext or the default web profile without cross-profile scanning", () => {
	assert.deepEqual(
		mod.currentProfileInfo({ get: (name) => (name === "profileContext" ? { name: "custom", dir: "/fixture/custom" } : undefined) }),
		{ name: "custom", dir: "/fixture/custom" }
	);
	assert.deepEqual(
		mod.currentProfileInfo({ get: (name) => (name === "profileContext" ? {
			name: "custom", dir: "/fixture/custom",
			installAnchor: "/opt/dsh/package.json", runtimeVersion: "4.0.0"
		} : undefined) }),
		{ name: "custom", dir: "/fixture/custom", installAnchor: "/opt/dsh/package.json", runtimeVersion: "4.0.0" }
	);
	const fallback = mod.currentProfileInfo({ get: () => undefined });
	assert.equal(fallback.name, "web");
	assert.equal(fallback.dir, path.join(DSH_HOME, "profiles", "web"));
});

test("currentProfileInfo infers custom profile names from the official dsh [--profile] <name> syntax", () => {
	const original = process.argv;
	try {
		const cases = [
			[["tui"], "tui"],
			[["coding", "--patch", "./extra.yml"], "coding"],
			[["rescue", "--from-default-profile", "web"], "rescue"],
			[["--profile", "coding", "web"], "coding"],
			[["--profile=coding", "web"], "coding"],
			[["--port", "3080", "web"], "web"],
			[["plugin", "--profile", "tui", "add", "pkg"], "tui"]
		];
		for (const [args, expected] of cases) {
			process.argv = ["node", "/path/dsh", ...args];
			const info = mod.currentProfileInfo({ get: () => undefined });
			assert.equal(info.name, expected, JSON.stringify(args));
			assert.equal(info.dir, path.join(DSH_HOME, "profiles", expected));
		}
		process.argv = ["node", "/path/dsh"];
		assert.equal(mod.currentProfileInfo({ get: () => undefined }).name, "web");
	} finally {
		process.argv = original;
	}
});

test("pluginPeerWarnings fallback uses profileContext installAnchor and launcher runtimeVersion", async () => {
	const root = path.join(DSH_HOME, "fake-install");
	const profileDir = path.join(DSH_HOME, "profiles", "custom-anchor");
	const pluginDir = path.join(profileDir, "node_modules", "anchor-plugin");
	try {
		fs.mkdirSync(root, { recursive: true });
		fs.mkdirSync(pluginDir, { recursive: true });
		fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: "9.9.9" }));
		fs.writeFileSync(path.join(pluginDir, "package.json"), JSON.stringify({
			name: "anchor-plugin", version: "1.0.0", engines: { dsh: "^3.0.0" },
			dsh: { bundle: { patch: "./cordis.patch.yml" } }
		}));
		fs.writeFileSync(path.join(profileDir, "package.json"), JSON.stringify({ dependencies: { "anchor-plugin": "1.0.0" } }));
		const warnings = await mod.pluginPeerWarnings({ get: () => undefined }, {
			name: "custom-anchor", dir: profileDir,
			installAnchor: path.join(root, "package.json"), runtimeVersion: "4.0.0"
		});
		assert.deepEqual(warnings, [{
			profile: "custom-anchor", plugin: "anchor-plugin", version: "1.0.0",
			mismatches: ["engines.dsh: needs ^3.0.0, has 4.0.0"]
		}], "应使用启动器提供的 4.0.0 与 installAnchor，而不是磁盘上另一套 9.9.9");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(profileDir, { recursive: true, force: true });
	}
});

test("GET /compatibility and /update-status use the official pluginManager listBundles verdict", async () => {
	const stateFile = path.join(DATA_DIR, "update-state.json");
	const officialHost = await startHost(mod, {
		pluginManager: {
			async listBundles() {
				return [
					{
						name: "dsh-joi-channel-theme", version: "0.2.4", installed: true, enabled: true, availability: "profile",
						error: {
							code: "incompatible-version",
							incompatible: [{
								name: "dsh-joi-channel-theme", version: "0.2.4", runtimeVersion: "3.0.0",
								requirements: { "@deepseek-ai/dsh-settings": "^0.3.0-rc.1" }
							}]
						}
					},
					{
						name: "other-error", version: "1.0.0", installed: true, enabled: true, availability: "profile",
						error: { code: "operation-error", diagnostic: "not a compatibility problem" }
					},
					{
						name: "malformed-manifest", version: "1.0.0", installed: true, enabled: true, availability: "profile",
						error: { code: "operation-error", diagnostic: "Plugin manifest engines.dsh must be a string" }
					},
					{
						name: "shipped-enabled", version: "1.0.0", installed: false, enabled: true, availability: "installation",
						error: {
							code: "incompatible-version",
							incompatible: [{
								name: "shipped-enabled", version: "1.0.0", runtimeVersion: "3.0.0",
								requirements: { "engines.dsh": "^2.0.0" }
							}]
						}
					},
					{
						name: "catalog-only", version: "1.0.0", installed: false, enabled: false, availability: "missing"
					}
				];
			}
		}
	});
	try {
		const expected = [{
			profile: "web", plugin: "dsh-joi-channel-theme", version: "0.2.4",
			mismatches: ["@deepseek-ai/dsh-settings: needs ^0.3.0-rc.1, has 3.0.0"]
		}, {
			profile: "web", plugin: "malformed-manifest", version: "1.0.0",
			mismatches: ["manifest: Plugin manifest engines.dsh must be a string"]
		}, {
			profile: "web", plugin: "shipped-enabled", version: "1.0.0",
			mismatches: ["engines.dsh: needs ^2.0.0, has 3.0.0"]
		}];
		const compatibility = await request(officialHost.port, "/dsh-about/compatibility");
		assert.equal(compatibility.status, 200);
		assert.deepEqual(compatibility.json.warnings, expected);
		writeJsonAtomic(stateFile, {
			id: "fixture-official", kind: "dsh", inProgress: false, stage: "installed", target: "3.0.1",
			finishedAt: Date.now(), result: { ok: true }
		});
		const status = await request(officialHost.port, "/dsh-about/update-status");
		assert.equal(status.status, 200);
		assert.deepEqual(status.json.result.compatibilityWarnings, expected);
	} finally {
		fs.rmSync(stateFile, { force: true });
		await officialHost.close();
	}
});

test("GET /releases caches GitHub data per day, filters drafts and marks npm status", async () => {
	let githubCalls = 0;
	stub.setGithub(() => {
		githubCalls += 1;
		return jsonResponse([
			{ tag_name: "v4.0.0-rc.1", name: "4.0.0-rc.1", prerelease: true, published_at: "2026-12-01T00:00:00Z", body: "release body" },
			{ tag_name: "v4.0.0", name: "4.0.0", draft: true, prerelease: false, published_at: "2026-12-02T00:00:00Z", body: "draft" }
		]);
	});
	stub.setRegistry(() => jsonResponse({ "dist-tags": { latest: "3.0.0" }, versions: { "3.0.0": {}, "4.0.0-rc.1": {} } }));
	const first = await request(host.port, "/dsh-about/releases");
	assert.equal(first.status, 200);
	assert.equal(first.json.ok, true);
	assert.equal(first.json.fresh, true);
	assert.equal(first.json.releases.length, 1, "draft releases are not shown");
	const only = first.json.releases[0];
	assert.equal(only.version, "4.0.0-rc.1");
	assert.equal(only.onNpm, true);
	assert.equal(only.aheadOfNpm, true);
	const second = await request(host.port, "/dsh-about/releases");
	assert.equal(second.status, 200);
	assert.equal(second.json.fresh, false, "same-day cache avoids another GitHub request");
	assert.equal(githubCalls, 1);
});
