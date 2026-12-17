import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (relative) => fs.readFileSync(path.join(root, relative), "utf8");

test("package identity and client registration stay on dsh-about", () => {
	const pkg = JSON.parse(read("package.json"));
	assert.equal(pkg.name, "dsh-about", "npm package name must be the bare name");
	assert.equal(pkg.dsh?.bundle?.patch, "./cordis.patch.yml");
	assert.equal(pkg.dsh?.client?.platform, "web");
	assert.equal(pkg.engines?.dsh, ">=0.1.2-0 <1.0.0");
	assert.equal(pkg.exports?.["./icon"], "./icon.svg");
	assert.equal(pkg.exports?.["./locale/*.json"], "./locale/*.json");
	assert(fs.existsSync(path.join(root, "icon.svg")), "the bundle icon must be packaged");
	for (const locale of ["en", "zh"]) {
		const meta = JSON.parse(read(`locale/${locale}.json`));
		assert.equal(typeof meta.meta?.title, "string");
		assert.equal(typeof meta.meta?.description, "string");
	}

	const patch = read("cordis.patch.yml");
	assert.match(patch, /- id: dsh-about\s+name: 'dsh-about'/, "patch entry must mount dsh-about");

	const client = read("lib/client.js");
	assert.match(client, /id: "dsh-about"/, "client module id must equal the package name");
	assert.match(client, /const PLUGIN_PKG = "dsh-about"/, "self-update package name must equal the package name");
	assert.doesNotMatch(client, /@yannzhou\/dsh-about/, "the current client must not reference the retired scoped name");

	assert.match(read("lib/index.js"), /export const name = "dsh-about"/, "host plugin id must stay dsh-about");
});
