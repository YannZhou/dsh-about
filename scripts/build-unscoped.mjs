#!/usr/bin/env node
/**
 * 生成「裸名」发布变体：`dist/dsh-about/`。
 *
 * 官方「添加插件」输入框按 **npm 包名** 解析，而本插件发布在 scoped 名
 * `@yannzhou/dsh-about` 下 —— 用户直接输入 `dsh-about` 会 404。npm 上
 * `dsh-about` 这个裸名是空的，所以这里把同一份代码打成裸名变体一起发布，
 * 让 `dsh plugin add dsh-about` 也能装。
 *
 * 只改「名字」，不改行为。命名有三处必须与包名一致，任何一处漏改都会让
 * 客户端模块表建图失败（表现为「插件装上了但界面没有任何变化」）：
 *
 *   1. package.json          name
 *   2. cordis.patch.yml      insert[].name（= 包名，供 client-modules 建图）
 *   3. lib/client.js         window.__ModuleLoader__.load({ id })
 *                            + PLUGIN_PKG（自更新时 add 的包名）
 *
 * 宿主半体不需要改：pluginSelfManifest() 读的是**运行中那份代码**的
 * package.json，detectPluginInstall()/update-recovery 本来就同时认 scoped
 * 与裸名两种依赖键。
 *
 * 运行：node scripts/build-unscoped.mjs（npm run build:unscoped）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const pkg = JSON.parse(read("package.json"));
const SCOPED = pkg.name;
const BARE = "dsh-about";

if (typeof SCOPED !== "string" || !SCOPED.startsWith("@")) {
	throw new Error(`期望 package.json 的 name 是 scoped 名，实际是 ${JSON.stringify(SCOPED)}`);
}

/** 递归复制一项 files 白名单条目（文件或目录）。 */
function copyEntry(rel, outRoot) {
	const from = path.join(root, rel);
	const to = path.join(outRoot, rel);
	if (!fs.existsSync(from)) throw new Error(`files 白名单里的 ${rel} 不存在`);
	const stat = fs.statSync(from);
	if (stat.isDirectory()) {
		fs.mkdirSync(to, { recursive: true });
		for (const name of fs.readdirSync(from)) copyEntry(path.join(rel, name), outRoot);
		return;
	}
	fs.mkdirSync(path.dirname(to), { recursive: true });
	fs.copyFileSync(from, to);
}

const outRoot = path.join(root, "dist", BARE);
fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(outRoot, { recursive: true });

for (const rel of pkg.files) copyEntry(rel, outRoot);

// 1) package.json：换名，其余原样（版本、files 白名单、dsh 清单都不变）。
const outPkg = {
	...pkg,
	name: BARE,
	description: `${pkg.description}（裸名发布变体，与 ${SCOPED} 同一份代码）`,
};
// scripts 原样保留：`postuninstall` 要在裸名安装下也把运行期数据清干净，
// `files` 白名单里的 scripts/ 目录已经一起复制过去了。
fs.writeFileSync(path.join(outRoot, "package.json"), `${JSON.stringify(outPkg, null, 2)}\n`);

// 2) cordis.patch.yml：entry 的 name 必须等于包名，id 保持 dsh-about。
const patchPath = path.join(outRoot, "cordis.patch.yml");
let patch = fs.readFileSync(patchPath, "utf8");
const scopedLine = `name: '${SCOPED}'`;
if (!patch.includes(scopedLine)) throw new Error(`cordis.patch.yml 里找不到 ${scopedLine}`);
patch = patch.replace(scopedLine, `name: '${BARE}'`);
fs.writeFileSync(patchPath, patch);

// 3) lib/client.js：客户端模块 id 与自更新包名。
const clientPath = path.join(outRoot, "lib", "client.js");
let client = fs.readFileSync(clientPath, "utf8");
for (const [from, to] of [
	[`id: "${SCOPED}"`, `id: "${BARE}"`],
	[`const PLUGIN_PKG = "${SCOPED}"`, `const PLUGIN_PKG = "${BARE}"`],
]) {
	if (!client.includes(from)) throw new Error(`lib/client.js 里找不到 ${from}`);
	client = client.replace(from, to);
}
fs.writeFileSync(clientPath, client);

console.log(`已生成 ${path.relative(root, outRoot)}/ （${BARE}@${pkg.version}）`);
console.log(`  package.json     name: ${BARE}`);
console.log(`  cordis.patch.yml name: '${BARE}'`);
console.log(`  lib/client.js    id / PLUGIN_PKG: ${BARE}`);