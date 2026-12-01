import fs from "node:fs";
import path from "node:path";

/** npmrc may contain registry credentials. Exclusive creation prevents following
 * an existing link; tighten an older backup before leaving it in place. */
export function secureBackup(file, contents) {
	try { fs.writeFileSync(file, contents, { encoding: "utf8", flag: "wx", mode: 0o600 }); }
	catch (error) {
		if (error.code !== "EEXIST") throw error;
		const info = fs.lstatSync(file);
		if (!info.isFile() || info.isSymbolicLink()) throw new Error("备份路径不是普通文件");
		fs.chmodSync(file, 0o600);
	}
}

/** 原子写凭据文件：同目录临时文件 + 0600 + rename，避免截断写把 .npmrc /
 *  auth.json 写坏；rename 也会替换符号链接而不是跟随它。 */
export function writeSecretFile(file, contents) {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
	try {
		fs.writeFileSync(temp, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
		fs.chmodSync(temp, 0o600);
		fs.renameSync(temp, file);
		fs.chmodSync(file, 0o600);
	} finally {
		try { fs.rmSync(temp, { force: true }); } catch {}
	}
}
