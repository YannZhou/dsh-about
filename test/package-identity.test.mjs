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

	const patch = read("cordis.patch.yml");
	assert.match(patch, /- id: dsh-about\s+name: 'dsh-about'/, "patch entry must mount dsh-about");

	const client = read("lib/client.js");
	assert.match(client, /id: "dsh-about"/, "client module id must equal the package name");
	assert.match(client, /const PLUGIN_PKG = "dsh-about"/, "self-update package name must equal the package name");
	assert.doesNotMatch(client, /@yannzhou\/dsh-about/, "the current client must not reference the retired scoped name");

	assert.match(read("lib/index.js"), /export const name = "dsh-about"/, "host plugin id must stay dsh-about");
});
