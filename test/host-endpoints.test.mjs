import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DSH_HOME, DATA_DIR, cleanup } from "./helpers/env.mjs";
import { importHost, startHost, request, installFetchStub } from "./helpers/host.mjs";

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
