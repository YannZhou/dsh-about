import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

// Execute the shipped browser module with a minimal hook/DOM harness. Only the
// selected effects are mounted; no network, browser dependencies or real timers.
function mountStatus(initial = { ok: true, inProgress: false, stage: "idle" }, options = {}) {
	const effects = [], states = [], refs = [], intervals = new Map(), listeners = new Map(), storage = options.sessionStorage || new Map();
	const mountedEffects = new Map(), localStorage = options.storage || new Map();
	const timeouts = new Map(), pluginCleanups = [], components = new Map();
	const dicts = {}, localeListeners = new Set(), opened = [], openedBundles = [];
	const pluginNavigation = options.pluginNavigation === null
		? undefined
		: (options.pluginNavigation || { openBundle(packageName) { openedBundles.push(packageName); } });
	let activeLocale = options.locale || "zh", localeRevision = 0, reloads = 0, settingsCloseCalls = 0;
	let data = initial, now = 0, calls = 0, stateIndex = 0, refIndex = 0, timerId = 0, component, cleanUpComponent = null, plugin, dirty = false;
	const fetched = [], requests = [];
	const okResponse = (body, init = {}) => ({
		ok: init.ok !== undefined ? init.ok : true,
		status: init.status !== undefined ? init.status : 200,
		json: async () => body
	});
	const lookup = (ns, key, params) => {
		const table = (dicts[ns] && dicts[ns][activeLocale]) || (dicts[ns] && dicts[ns].zh) || {};
		let template = table[key];
		if (template === undefined) template = key;
		if (!params) return template;
		return String(template).replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match);
	};
	const locale = {
		register(ns, dictionaries) { dicts[ns] = { ...(dicts[ns] || {}), ...dictionaries }; localeRevision += 1; return () => {}; },
		bind(ns) { return (key, params) => lookup(ns, key, params); },
		subscribe(listener) { localeListeners.add(listener); return () => localeListeners.delete(listener); },
		getSnapshot() { return { active: activeLocale, revision: localeRevision }; }
	};
	const previousFocus = { isConnected: true, focus() { document.activeElement = this; } };
	const React = {
		useState(value) {
			const index = stateIndex++;
			if (!(index in states)) states[index] = typeof value === "function" ? value() : value;
			return [states[index], (next) => {
				const value = typeof next === "function" ? next(states[index]) : next;
				if (!Object.is(value, states[index])) { states[index] = value; dirty = true; }
			}];
		},
		useRef(value) { const index = refIndex++; return refs[index] ||= { current: value }; },
		useEffect(fn, deps) { effects.push({ fn, deps }); },
		createElement(type, props, ...children) {
			return { type, props, children };
		}
	};
	const events = (surface) => ({
		addEventListener(event, fn) {
			const key = `${surface}:${event}`;
			if (!listeners.has(key)) listeners.set(key, []);
			listeners.get(key).push(fn);
		},
		removeEventListener(event, fn) {
			const key = `${surface}:${event}`;
			const registered = listeners.get(key);
			if (!registered) return;
			const index = registered.indexOf(fn);
			if (index >= 0) registered.splice(index, 1);
			if (registered.length === 0) listeners.delete(key);
		}
	});
	const document = { ...events("document"), activeElement: previousFocus, visibilityState: "visible", body: { innerText: "fixture" }, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, createElement: () => ({ dataset: {}, remove() {} }), head: { appendChild() {} } };
	const windowObject = {
		...events("window"),
		location: { port: "3080", reload() { reloads += 1; } },
		open(url, target, features) { opened.push({ url, target, features }); },
		localStorage: { getItem(key) { return localStorage.get(key) ?? null; }, setItem(key, value) { localStorage.set(key, value); } },
		innerWidth: 1280, innerHeight: 800,
		__ModuleLoader__: { load({ factory }) { plugin = factory(() => React); } }
	};
	const slotTable = {
		inject(name, fn) {
			if (options.noIconSlot && name === "settings.section.icon") throw new Error("slot not declared");
			return fn();
		},
		register(spec, view) {
			components.set(`${spec.name}:${spec.id}`, view);
			if (spec.name === "settings.section" && spec.id === "about") component = view;
			if (spec.name === "settings.section.icon" && spec.id === "about") components.set("icon", view);
			if (spec.name === "plugins.bundle.settings" && spec.id === "dsh-about-cleanup") cleanUpComponent = view;
			return () => {};
		}
	};
	const context = vm.createContext({
		window: windowObject,
		location: windowObject.location,
		navigator: { platform: options.browserPlatform || "Win32", clipboard: options.clipboard },
		document, Date: class extends Date { static now() { return now; } },
		URL, AbortController: globalThis.AbortController, AbortSignal: globalThis.AbortSignal,
		sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
		fetch: async (url, init) => {
			fetched.push(String(url));
			requests.push({ url: String(url), init: init ?? null });
			if (typeof options.handleFetch === "function") {
				const custom = await options.handleFetch(String(url), init ?? {});
				if (custom !== undefined) return custom;
			}
			if (url.endsWith("/describe")) return okResponse(options.describe || { ok: true, platform: options.platform, version: "1.0.0", nonce: "old-nonce" });
			if (url.includes("/ready")) {
				const ready = typeof options.ready === "function" ? await options.ready(String(url)) : options.ready;
				if (ready === "missing") return okResponse({ ok: false, error: "not found" }, { ok: false, status: 404 });
				if (ready !== undefined) return okResponse(ready);
			}
			if (url.endsWith("/failure-history")) return okResponse(options.failureHistory || { ok: true, failures: [] });
			// 新增的可按 URL 指定响应的端点（桌面端只读 / Node 兼容性 / 插件自更新回归用）。
			if (options.releases && url.includes("/releases")) return okResponse(options.releases);
			if (options.check && url.endsWith("/check")) return okResponse(options.check);
			if (options.versions && url.endsWith("/versions")) return okResponse(options.versions);
			if (options.pluginInfo && (url.endsWith("/plugin") || url.includes("/plugin?force=1"))) return okResponse(options.pluginInfo);
			if (options.updateResponse !== undefined && url.endsWith("/update")) return okResponse(options.updateResponse);
			if (options.source !== undefined && url.endsWith("/source")) return okResponse(options.source);
			if (options.compatibility !== undefined && url.endsWith("/compatibility")) return okResponse(options.compatibility);
			calls++; return okResponse(data);
		},
		setInterval(fn, ms) { const id = ++timerId; intervals.set(id, { fn, ms }); return id; },
		clearInterval(id) { intervals.delete(id); },
		setTimeout(fn, ms) { const id = ++timerId; timeouts.set(id, { fn, ms }); return id; },
		clearTimeout(id) { timeouts.delete(id); }
	});
	vm.runInContext(fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8"), context);
	plugin.apply({
		effect(fn) { const cleanup = fn(); if (typeof cleanup === "function") pluginCleanups.push(cleanup); return cleanup; },
		get(name) {
			if (name === "profileContext") return options.profileContext;
			if (name === "pluginNavigation") return pluginNavigation;
			return undefined;
		},
		locale, slots: slotTable
	});
	if (options.rootCleanup && cleanUpComponent !== null) component = cleanUpComponent;
	const render = () => {
		stateIndex = refIndex = 0;
		effects.length = 0;
		if (!component) throw new Error("fixture component is not registered");
		return component(options.rootCleanup
			? { subject: options.subject || { kind: "bundle", pkg: { name: "dsh-about", version: "2.1.0", enabled: true, official: false, owned: false, availability: "installed", rows: [] } } }
			: { close: () => { settingsCloseCalls += 1; } });
	};
	const commitEffects = () => {
		for (const [index, effect] of effects.entries()) {
			const source = effect.fn.toString();
			// 组件现在等 /describe 落地后才决定 npm/桌面分支；测试默认也挂载 describe，
			// 避免在「未知态」下断言更新区（真实页面同样会先拿 describe）。
			const selected = source.includes('ENDPOINT + "/describe"') || source.includes('"/update-status"') || (options.mountAuth && source.includes('ENDPOINT + "/auth"')) || ((options.mountCleanup || options.rootCleanup) && (source.includes('ENDPOINT + "/cleanup"') || source.includes("isOurBundle"))) || source.includes("loadFailureHistory()") || source.includes("historyMenuOpen") || source.includes("locale.subscribe") || source.includes('"/auth-device/poll"') || source.includes("pluginUpdateStore.set(pluginHasUpdate)") || source.includes("subscribeRestartWatch") || (options.mountReleases && source.includes('"/releases"')) || (options.mountPlugin && source.includes("loadPluginInfo(false)")) || (options.mountSource && source.includes('"/source"')) || (options.mountCompatibility && source.includes('"/compatibility"'));
			if (!selected) continue;
			const previous = mountedEffects.get(index);
			if (previous && effect.deps?.every((value, i) => Object.is(value, previous.deps?.[i]))) continue;
			previous?.cleanup?.();
			mountedEffects.set(index, { deps: effect.deps, cleanup: effect.fn() });
		}
	};
	const cleanup = () => { for (const effect of mountedEffects.values()) effect.cleanup?.(); mountedEffects.clear(); };
	render(); commitEffects();
	const tick = async () => { for (const timer of [...intervals.values()]) if (timer.ms === 1500) await timer.fn(); };
	const runIntervals = async (ms, rounds = 1) => {
		for (let round = 0; round < rounds; round++) {
			for (const timer of [...intervals.values()]) if (timer.ms === ms) await timer.fn();
		}
	};
	const runTimeouts = async (ms) => {
		for (const [id, timer] of [...timeouts.entries()]) {
			if (timer.ms !== ms) continue;
			timeouts.delete(id);
			await timer.fn();
		}
	};
	const setLocale = (next) => {
		activeLocale = next;
		localeRevision += 1;
		for (const listener of [...localeListeners]) listener();
	};
	return {
		set(next) { data = next; }, advance(ms) { now += ms; }, tick, runIntervals, runTimeouts, setLocale, render, cleanup, storage,
		locale,
		localStorage,
		get focusRestored() { return document.activeElement === previousFocus; },
		key(event) { for (const fn of [...(listeners.get("document:keydown") ?? [])]) fn(event); },
		remount() { cleanup(); states.length = refs.length = 0; render(); commitEffects(); },
		dispose() { for (const fn of pluginCleanups.splice(0)) fn(); },
		renderIcon(props = {}) { const icon = components.get("icon"); return icon ? icon(props) : null; },
		get iconComponent() { return components.get("icon") || null; },
		get calls() { return calls; },
		get fetched() { return fetched; },
		get requests() { return requests; },
		get reloads() { return reloads; },
		get settingsCloseCalls() { return settingsCloseCalls; },
		get opened() { return opened; },
		get openedBundles() { return openedBundles; },
		get cleanUpRegistered() { return cleanUpComponent !== null; },
		setBodyText(text) { document.body.innerText = text; },
		get timeouts() { return [...timeouts.values()].map((timer) => timer.ms); },
		get intervalMs() { return [...intervals.values()].map((timer) => timer.ms); },
		async focus() { for (const fn of [...(listeners.get("window:focus") ?? [])]) fn(); await new Promise(resolve => setImmediate(resolve)); },
		async visible() { for (const fn of [...(listeners.get("document:visibilitychange") ?? [])]) fn(); await new Promise(resolve => setImmediate(resolve)); },
		async flush() {
			// 组件现在要等 /describe 落地后才启动更新状态轮询；轮询本身是异步的，
			// 因此 flush 要跨多个 macrotask，直到连续两轮没有新状态再返回。
			let idle = 0;
			for (let round = 0; round < 50 && idle < 2; round++) {
				await new Promise(resolve => setImmediate(resolve));
				for (let n = 0; dirty; n++) {
					assert(n < 20, "effects must settle");
					dirty = false; render(); commitEffects();
				}
				idle = dirty ? 0 : idle + 1;
			}
		}
	};
}

test("an idle page discovers another tab's update and resumes fast polling", async () => {
	const page = mountStatus(); await page.flush(); assert.equal(page.calls, 1);
	page.set({ ok: true, id: "external-job", kind: "dsh", target: "2.0.0", inProgress: true, stage: "installing" });
	page.advance(1500); await page.tick(); assert.equal(page.calls, 1, "idle polling should be throttled");
	page.advance(15000); await page.tick();
	assert.equal(page.storage.has("dsh-about-update-job"), false, "非发起标签页只观察进度，不写任务标记、不接管刷新");
	page.advance(1500); await page.tick(); assert.equal(page.calls, 3, "active updates should poll every tick");
	page.set({ ok: true, id: "external-job", kind: "dsh", target: "2.0.0", inProgress: false, result: { ok: false, error: "fixture rollback", out: "restored" } });
	await page.tick(); assert(!page.storage.has("dsh-about-update-job"));
	assert.match(JSON.stringify(page.render()), /fixture rollback/);
	page.cleanup();
});

test("focus and visibility refresh immediately and unsubscribe on unmount", async () => {
	const page = mountStatus(); await page.flush();
	await page.focus(); assert.equal(page.calls, 2);
	await page.visible(); assert.equal(page.calls, 3);
	page.cleanup(); await page.focus(); await page.visible(); await page.tick();
	assert.equal(page.calls, 3);
});

test("compatibility warnings refresh on focus and clear after plugins are fixed", async () => {
	let warningActive = true;
	const page = mountStatus(undefined, {
		mountCompatibility: true,
		handleFetch: async (url) => {
			if (!url.endsWith("/compatibility")) return undefined;
			return {
				ok: true, status: 200,
				json: async () => ({
					ok: true,
					warnings: warningActive
						? [{ profile: "web", plugin: "dsh-joi-channel-theme", version: "0.2.4", mismatches: ["@deepseek-ai/dsh-settings: needs ^0.1.7-rc.1, has 0.4.0-alpha.1"] }]
						: []
				})
			};
		}
	});
	await page.flush();
	assert.match(JSON.stringify(page.render()), /已安装插件存在兼容性提示/);
	warningActive = false;
	await page.focus();
	await page.flush();
	assert.doesNotMatch(JSON.stringify(page.render()), /已安装插件存在兼容性提示/);
	assert.equal(page.fetched.filter((url) => url.endsWith("/compatibility")).length, 2);
	page.cleanup();
});

test("legacy plugin update status records are ignored by the About page", async () => {
	const page = mountStatus({ ok: true, id: "plugin-job", kind: "plugin", target: "1.8.3", inProgress: false, needsRecovery: true, result: { ok: false, error: "fixture plugin recovery", out: "" } });
	await page.flush();
	const tree = JSON.stringify(page.render());
	assert.doesNotMatch(tree, /fixture plugin recovery/, "插件自更新已移到官方插件页面，本页不再展示其失败弹窗");
	assert.doesNotMatch(tree, /dsh-about-plugin-dialog/);
	page.cleanup();
});

function findNode(tree, predicate) {
	if (Array.isArray(tree)) {
		for (const child of tree) { const found = findNode(child, predicate); if (found) return found; }
	} else if (tree && typeof tree === "object") {
		if (predicate(tree)) return tree;
		return findNode(tree.children, predicate);
	}
	return null;
}
const buttonByText = (tree, text) => findNode(tree, (node) => node.type === "button" && node.children?.includes(text));
const textOfTree = (node) => typeof node === "string" ? node : Array.isArray(node) ? node.map(textOfTree).join("") : node && typeof node === "object" ? textOfTree(node.children) : "";
const buttonWithText = (tree, text) => findNode(tree, (node) => node.type === "button" && textOfTree(node.children).includes(text));
const authStatusButtonOf = (tree) => findNode(tree, (node) => node.type === "button" && node.props?.className?.includes("dsh-about-auth-status-btn"));
const jsonResponse = (body) => ({ ok: true, status: 200, json: async () => body });
async function openPickerAndInstall(page) {
	const checkButton = buttonByText(page.render(), "检查更新");
	assert(checkButton, "检查更新按钮存在");
	await checkButton.props.onClick();
	await page.flush();
	await page.flush();
	const installButton = buttonByText(page.render(), "安装所选版本");
	assert(installButton, "选版弹窗已加载可安装版本");
	await installButton.props.onClick();
	await page.flush();
}

test("last failure is available after reload and copies separate npm and CLI outcomes", async () => {
	const copied = [];
	const page = mountStatus({
		ok: true, stage: "installed", inProgress: false,
		lastFailure: {
			id: "old", kind: "dsh", target: "2.0.0", stage: "verifying", summary: "缺少 EntryValidationError",
			rolledBack: true, installedVersion: "1.0.0", checks: [
				{ phase: "install", ok: true, code: 0 },
				{ phase: "cli", ok: false, code: 1, dependency: { name: "fixture-loader", version: "1.1.0" } }
			]
		}
	}, { clipboard: { async writeText(text) { copied.push(text); } } });
	await page.flush();
	page.remount(); await page.flush();
	const report = findNode(page.render(), node => node.type === "details" && JSON.stringify(node).includes("上次更新失败"));
	assert(report);
	const button = findNode(report, node => node.type === "button" && node.children.includes("复制诊断"));
	await button.props.onClick();
	assert.match(copied[0], /正式 npm 安装：通过（退出码 0）/);
	assert.match(copied[0], /正式 CLI 校验：失败（退出码 1）/);
	assert.match(copied[0], /fixture-loader@1\.1\.0/);
	assert.match(copied[0], /已恢复到 1\.0\.0/);
	assert.match(JSON.stringify(page.render()), /诊断已复制/);
	page.cleanup();
});

test("failure dialog can be opened from failure card and shows detailed diagnostics", async () => {
	const copied = [];
	const page = mountStatus({
		ok: true, stage: "installed", inProgress: false,
		lastFailure: {
			id: "diag-test", kind: "dsh", target: "0.2.3-alpha.1", stage: "verifying",
			summary: "SyntaxError: missing EntryValidationError",
			rolledBack: true, installedVersion: "0.2.2-rc.5", checks: [
				{ phase: "install", ok: true, code: 0 },
				{ phase: "cli", ok: false, code: 1, dependency: { name: "@deepseek-ai/cordis-plugin-loader", version: "1.1.0" } }
			],
			hint: "请在隔离环境复现并核对实际解析到的依赖版本。"
		}
	}, { clipboard: { async writeText(text) { copied.push(text); } } });
	await page.flush();

	const card = findNode(page.render(), node => node.type === "details" && JSON.stringify(node).includes("上次更新失败"));
	assert(card);
	const viewDialogBtn = findNode(card, node => node.type === "button" && node.children.includes("查看详细诊断"));
	assert(viewDialogBtn);

	await viewDialogBtn.props.onClick();
	const dialog = findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-failure-title");
	assert(dialog);
	assert.match(JSON.stringify(dialog), /更新失败诊断 · DSH v0\.2\.3-alpha\.1/);
	assert.match(JSON.stringify(dialog), /已安全回退到 0\.2\.2-rc\.5/);

	const copyBtn = findNode(dialog, node => node.type === "button" && node.children.includes("复制诊断"));
	assert(copyBtn);
	await copyBtn.props.onClick();
	assert.match(copied[0], /【DSH 更新失败诊断报告与修复请求】/);
	assert.match(copied[0], /@deepseek-ai\/cordis-plugin-loader@1\.1\.0/);

	const closeBtn = findNode(dialog, node => node.type === "button" && node.children.includes("关闭"));
	assert(closeBtn);
	await closeBtn.props.onClick();
	assert.equal(findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-failure-title"), null);
	page.cleanup();
});

test("a failure for the version that is already running is not shown again", async () => {
	const page = mountStatus({
		ok: true, stage: "installed", inProgress: false,
		lastFailure: {
			id: "stale-preflight", kind: "dsh", target: "0.2.3-alpha.2", stage: "preflight",
			summary: "npm 安装超时", finishedAt: 1, checks: [{ phase: "preflight-install", ok: false, timedOut: true, code: null }]
		}
	}, { mountDescribe: true, describe: { ok: true, version: "0.2.3-alpha.2" } });
	await page.flush();
	await page.flush();
	assert.equal(findNode(page.render(), node => node.type === "details" && JSON.stringify(node).includes("上次更新失败")), null);
	assert.equal(findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-failure-title"), null);
	page.cleanup();
});

test("the same failure still renders while its target is not installed", async () => {
	const page = mountStatus({
		ok: true, stage: "installed", inProgress: false,
		lastFailure: {
			id: "current-preflight", kind: "dsh", target: "0.2.4", stage: "preflight",
			summary: "npm 安装超时", finishedAt: 1, checks: []
		}
	}, { mountDescribe: true, describe: { ok: true, version: "0.2.3-alpha.2" } });
	await page.flush();
	await page.flush();
	assert(findNode(page.render(), node => node.type === "details" && JSON.stringify(node).includes("上次更新失败")));
	page.cleanup();
});

test("covered failures stay out of the surface list but remain in the history menu", async () => {
	const page = mountStatus({
		ok: true, stage: "installed", inProgress: false, lastFailure: null
	}, {
		failureHistory: { ok: true, failures: [
			{
				id: "archived", kind: "dsh", target: "0.2.3-alpha.1", stage: "preflight", summary: "旧版本的 npm 安装超时",
				finishedAt: 1000, superseded: true, checks: [{ phase: "preflight-install", ok: false, timedOut: true, code: null }],
				hint: "请切换更新源后重试"
			}
		] }
	});
	await page.flush();
	await page.flush();
	// 表面（常驻列表）不展示已覆盖的旧记录
	assert.equal(findNode(page.render(), node => node.props?.className?.includes("dsh-about-history-panel")), null);
	assert.equal(findNode(page.render(), node => node.props?.className?.includes("dsh-about-history-item")), null);
	// 感叹号入口仍指向完整历史，并且能在悬停内容里看到旧记录
	const trigger = findNode(page.render(), node => node.props?.["aria-haspopup"] === "dialog");
	assert(trigger, "检查更新行末尾仍保留感叹号入口");
	assert.match(trigger.props["aria-label"], /报错历史（1 条）/);
	assert.match(trigger.props.className, /dsh-about-bang-btn-idle/, "全部记录都已覆盖时感叹号退成中性色");
	const bang = findNode(page.render(), node => node.props?.className === "dsh-about-bang");
	assert(bang);
	assert.match(JSON.stringify(bang), /旧版本的 npm 安装超时/, "悬停预览应包含全部历史");
	assert.match(JSON.stringify(bang), /均已覆盖/);
	// 二级菜单同样展示全部历史，并标注已覆盖
	await trigger.props.onClick();
	await page.flush();
	const dialog = findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-history-title");
	assert(dialog);
	assert.match(dialog.props.className, /dsh-about-dialog-morph/, "历史弹窗从悬停预览的位置展开");
	assert.match(findNode(page.render(), node => node.props?.className?.includes("dsh-about-overlay-morph")).props.className, /dsh-about-overlay-morph/);
	assert.match(findNode(page.render(), node => node.props?.className?.includes("dsh-about-bang-modal-open")).props.className, /dsh-about-bang-modal-open/, "打开二级菜单时收起悬停预览");
	assert.match(JSON.stringify(dialog), /旧版本的 npm 安装超时/);
	assert.match(JSON.stringify(dialog), /已被新版本覆盖/);
	assert.match(JSON.stringify(dialog), /共 1 条，均已覆盖/);
	const oldRow = findNode(dialog, node => node.props?.className?.includes("dsh-about-history-item-old"));
	assert(oldRow, "已覆盖记录在菜单里发灰显示");
	page.cleanup();
});

test("current error history is displayed and opens its diagnostics", async () => {
	const copied = [];
	const page = mountStatus({
		ok: true, stage: "installed", inProgress: false, lastFailure: null
	}, {
		clipboard: { async writeText(text) { copied.push(text); } },
		failureHistory: { ok: true, failures: [
			{
				id: "current", kind: "dsh", target: "0.2.3-alpha.3", stage: "preflight", summary: "npm 安装超时",
				finishedAt: 1000, superseded: false, checks: [{ phase: "preflight-install", ok: false, timedOut: true, code: null }],
				hint: "请切换更新源后重试"
			}
		] }
	});
	await page.flush();
	await page.flush();
	const tree = JSON.stringify(page.render());
	assert.match(tree, /npm 安装超时/);
	assert.doesNotMatch(tree, /已被新版本覆盖/);
	const trigger = findNode(page.render(), node => node.props?.["aria-haspopup"] === "dialog");
	assert(trigger);
	assert.match(trigger.props["aria-label"], /报错历史（1 条）/);
	assert.doesNotMatch(trigger.props.className, /dsh-about-bang-btn-idle/);
	const bang = findNode(page.render(), node => node.props?.className === "dsh-about-bang");
	assert(bang);
	assert.match(JSON.stringify(bang), /点击感叹号查看报错历史/, "悬停预览内容随触发器一起渲染");
	const panel = findNode(page.render(), node => node.props?.className?.includes("dsh-about-history-panel"));
	assert(panel, "报错历史列表常驻在检查更新与版本更新记录之间");
	const detail = findNode(page.render(), node => node.type === "button" && node.children?.includes("详情"));
	assert(detail);
	await detail.props.onClick();
	const dialog = findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-failure-title");
	assert(dialog);
	assert.match(JSON.stringify(dialog), /0\.2\.3-alpha\.3/);
	assert.match(JSON.stringify(dialog), /请切换更新源后重试/);
	const copy = findNode(dialog, node => node.type === "button" && node.children?.includes("复制诊断"));
	await copy.props.onClick();
	assert.match(copied[0], /【DSH 更新失败诊断报告与修复请求】/);
	page.cleanup();
});

test("surface keeps only the newest pending failure while history keeps older pending and covered records", async () => {
	const page = mountStatus({
		ok: true, stage: "installed", inProgress: false, lastFailure: null
	}, {
		failureHistory: { ok: true, failures: [
			{ id: "latest", kind: "dsh", target: "0.2.3-alpha.4", stage: "preflight", summary: "最新待处理", finishedAt: 3000, superseded: false, checks: [] },
			{ id: "older-pending", kind: "dsh", target: "0.2.3-alpha.4", stage: "preflight", summary: "较早待处理", finishedAt: 2000, superseded: false, checks: [] },
			{ id: "covered", kind: "dsh", target: "0.2.3-alpha.2", stage: "preflight", summary: "已覆盖旧记录", finishedAt: 1000, superseded: true, checks: [] }
		] }
	});
	await page.flush();
	await page.flush();
	const panel = findNode(page.render(), node => node.props?.className?.includes("dsh-about-history-panel"));
	assert(panel, "表面保留一个最新待处理记录");
	assert.match(JSON.stringify(panel), /最新待处理/);
	assert.doesNotMatch(JSON.stringify(panel), /较早待处理/);
	assert.doesNotMatch(JSON.stringify(panel), /已覆盖旧记录/);
	const trigger = findNode(page.render(), node => node.props?.["aria-haspopup"] === "dialog");
	await trigger.props.onClick();
	await page.flush();
	const dialog = findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-history-title");
	assert(dialog);
	const list = findNode(dialog, node => node.props?.className?.includes("dsh-about-history-dialog-list"));
	assert(list);
	assert.equal((JSON.stringify(list).match(/className":"dsh-about-history-item/g) || []).length, 3);
	const olderPending = findNode(list, node => node.props?.className?.includes("dsh-about-history-item") && JSON.stringify(node).includes("较早待处理"));
	assert(olderPending);
	assert.doesNotMatch(olderPending.props.className, /dsh-about-history-item-old/, "未处理的较早记录仍保持亮色");
	const covered = findNode(list, node => node.props?.className?.includes("dsh-about-history-item") && JSON.stringify(node).includes("已覆盖旧记录"));
	assert(covered);
	assert.match(covered.props.className, /dsh-about-history-item-old/, "已处理记录在历史中发灰");
	page.cleanup();
});

test("a visible failure card does not duplicate the pending list on the surface", async () => {
	const failure = {
		id: "visible", kind: "dsh", target: "0.2.3-alpha.4", stage: "preflight", summary: "当前失败",
		finishedAt: 3000, superseded: false, checks: []
	};
	const page = mountStatus({
		ok: true, stage: "installed", inProgress: false, lastFailure: failure
	}, {
		failureHistory: { ok: true, failures: [
			failure,
			{ id: "older-pending", kind: "dsh", target: "0.2.3-alpha.4", stage: "preflight", summary: "较早待处理", finishedAt: 2000, superseded: false, checks: [] }
		] }
	});
	await page.flush();
	await page.flush();
	assert.equal(findNode(page.render(), node => node.props?.className?.includes("dsh-about-history-panel")), null, "不重复渲染待处理列表");
	assert(findNode(page.render(), node => node.props?.className?.includes("dsh-about-failure-card")), "仅保留一个最新失败卡片");
	const trigger = findNode(page.render(), node => node.props?.["aria-haspopup"] === "dialog");
	await trigger.props.onClick();
	await page.flush();
	const dialog = findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-history-title");
	assert.match(JSON.stringify(dialog), /较早待处理/, "较早的待处理记录仍在报错历史中");
	page.cleanup();
});

test("copy diagnostic keeps action buttons in place and shows feedback above them", async () => {
	const copied = [];
	const page = mountStatus({
		ok: true, stage: "installed", inProgress: false,
		lastFailure: {
			id: "copy-layout", kind: "dsh", target: "0.2.3-alpha.4", stage: "preflight", summary: "npm 安装失败",
			finishedAt: 2000, superseded: false, checks: []
		}
	}, { clipboard: { async writeText(text) { copied.push(text); } } });
	await page.flush();
	await page.flush();
	const view = findNode(page.render(), node => node.type === "button" && node.children?.includes("查看详细诊断"));
	assert(view);
	await view.props.onClick();
	await page.flush();
	const dialog = findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-failure-title");
	assert(dialog);
	const copy = findNode(dialog, node => node.type === "button" && node.children?.includes("复制诊断"));
	await copy.props.onClick();
	await page.flush();
	const updatedDialog = findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-failure-title");
	const actions = findNode(updatedDialog, node => node.props?.className === "dsh-about-dialog-actions");
	assert(actions);
	assert(actions.children.filter(Boolean).every((child) => child.type === "button"), "复制状态不应插入按钮行");
	const status = findNode(updatedDialog, node => node.props?.className === "dsh-about-copy-status");
	assert(status);
	assert.equal(status.children[0], "诊断已复制");
	assert.match(copied[0], /【DSH 更新失败诊断报告与修复请求】/);
	page.cleanup();
});

test("the surface lists only pending errors while the history menu lists all", async () => {
	const page = mountStatus({
		ok: true, stage: "installed", inProgress: false, lastFailure: null
	}, {
		failureHistory: { ok: true, failures: [
			{ id: "newer", kind: "dsh", target: "0.2.3-alpha.2", stage: "verifying", summary: "第二条报错", finishedAt: 2000, superseded: false, checks: [] },
			{ id: "older", kind: "plugin", target: "1.8.4", stage: "preflight", summary: "第一条报错", finishedAt: 1000, superseded: true, checks: [] }
		] }
	});
	await page.flush();
	await page.flush();
	const trigger = findNode(page.render(), node => node.props?.["aria-haspopup"] === "dialog");
	assert(trigger);
	assert.match(trigger.props["aria-label"], /报错历史（2 条）/, "入口计数按全部历史计算");
	assert.doesNotMatch(trigger.props.className, /dsh-about-bang-btn-idle/, "有历史记录时感叹号保持琥珀色");
	const panel = findNode(page.render(), node => node.props?.className?.includes("dsh-about-history-panel"));
	assert(panel, "表面列表仍展示待处理记录");
	assert.match(JSON.stringify(panel), /第二条报错/);
	assert.doesNotMatch(JSON.stringify(panel), /第一条报错/, "已覆盖的记录不进入表面列表");
	await trigger.props.onClick();
	await page.flush();
	const dialog = findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-history-title");
	assert(dialog);
	assert.match(JSON.stringify(dialog), /共 2 条/);
	const list = findNode(dialog, node => node.props?.className?.includes("dsh-about-history-dialog-list"));
	assert(list, "二级菜单使用可滚动列表");
	assert.equal((JSON.stringify(list).match(/className":"dsh-about-history-item/g) || []).length, 2);
	assert.match(JSON.stringify(list), /第二条报错/);
	assert.match(JSON.stringify(list), /第一条报错/, "二级菜单展示全部历史");
	assert.match(JSON.stringify(list), /已被新版本覆盖/);
	assert.match(JSON.stringify(dialog), /其中 1 条仍需处理/);
	// Escape 关闭二级菜单
	page.key({ key: "Escape" });
	await page.flush();
	assert.equal(findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-history-title"), null);
	// 重新打开后可用「关闭」按钮退出
	const reopen = findNode(page.render(), node => node.props?.["aria-haspopup"] === "dialog");
	await reopen.props.onClick();
	await page.flush();
	const reopened = findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-history-title");
	assert(reopened);
	const close = findNode(reopened, node => node.type === "button" && node.children?.includes("关闭"));
	assert(close);
	await close.props.onClick();
	await page.flush();
	assert.equal(findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-history-title"), null);
	page.cleanup();
});

test("no platform support notice is rendered on any host platform", async () => {
	// Windows/macOS 已完整适配，v2.0.4 起不再显示「即将停止支持」的一次性提示。
	for (const platform of ["win32 x64", "darwin arm64", "linux x64"]) {
		const page = mountStatus(undefined, { mountDescribe: true, platform });
		await page.flush();
		assert.equal(findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-platform-notice-title"), null, `${platform}: 不应再渲染平台支持提示`);
		assert.equal(page.localStorage.size, 0, `${platform}: 不应再写提示已读标记`);
		page.cleanup();
	}
});

test("about page keeps only 平台 / 当前版本 / 插件版本 rows and moves author beside the GitHub icon", async () => {
	const page = mountStatus(undefined, {
		mountDescribe: true,
		mountPlugin: true,
		describe: { ok: true, platform: "linux x64", version: "0.3.0-rc.3", webVersion: "0.3.0-rc.3", node: "v24.24.0", nonce: "fixture" },
		pluginInfo: { ok: true, version: "2.0.7", latest: "2.0.7", newest: "2.0.7", updateAvailable: false, installMode: "npm", profile: "web", source: "npm" }
	});
	await page.flush();
	await page.flush();
	await page.flush();
	const textOf = (node) => typeof node === "string" ? node : Array.isArray(node) ? node.map(textOf).join("") : node && typeof node === "object" ? textOf(node.children) : "";
	const collectRows = (node, rows = []) => {
		if (Array.isArray(node)) { node.forEach((child) => collectRows(child, rows)); return rows; }
		if (!node || typeof node !== "object") return rows;
		if (node.props?.className === "dsh-about-row") rows.push(textOf(findNode(node, (child) => child.type === "dt")));
		collectRows(node.children, rows);
		return rows;
	};
	const tree = page.render();
	assert.deepEqual(collectRows(tree), ["平台", "当前版本", "插件版本"], "只保留平台 / 当前版本 / 插件版本三行");
	const rowsNode = findNode(tree, (node) => node.props?.className === "dsh-about-rows");
	assert.equal(findNode(rowsNode, (node) => node.type === "a" && node.props?.href === "https://github.com/YannZhou"), null, "作者不再是版本信息行里的一行");

	const actions = findNode(tree, (node) => node.props?.className === "dsh-about-hero-actions");
	assert(actions, "右上角存在作者 + GitHub 图标的容器");
	const hero = findNode(tree, (node) => node.props?.className === "dsh-about-hero");
	assert.equal(hero.children[hero.children.length - 1], actions, "作者 + GitHub 图标位于 hero 右上角");
	assert.equal(actions.children.length, 2, "右上角只有作者署名与 GitHub 图标两个入口");
	const [authorLink, githubLink] = actions.children;
	assert.equal(authorLink.type, "a");
	assert.equal(authorLink.props.className, "dsh-about-author");
	assert.equal(authorLink.props.href, "https://github.com/YannZhou");
	assert.equal(authorLink.props.target, "_blank");
	assert.equal(authorLink.props.rel, "noreferrer");
	assert.match(textOf(authorLink), /^@YannZhou$/);
	assert.equal(authorLink.props.title, "作者 @YannZhou · 在 GitHub 打开主页");
	assert.equal(authorLink.props["aria-label"], "作者 @YannZhou · 在 GitHub 打开主页");
	assert.equal(githubLink.props.className, "dsh-about-gh");
	assert.equal(githubLink.props.href, "https://github.com/YannZhou/dsh-about");
	assert.equal(githubLink.props.target, "_blank");
	assert.equal(githubLink.props.rel, "noreferrer");
	assert.equal(githubLink.props.title, "GitHub · dsh-about 项目主页");
	assert.equal(githubLink.props["aria-label"], "在 GitHub 打开项目主页");

	// 作者与 GitHub 图标的文案走 i18n；英文下三行标签与作者提示同步切换。
	page.setLocale("en");
	await page.flush();
	const englishTree = page.render();
	assert.deepEqual(collectRows(englishTree), ["Platform", "Current version", "Plugin version"]);
	const englishActions = findNode(englishTree, (node) => node.props?.className === "dsh-about-hero-actions");
	const [englishAuthor, englishGithub] = englishActions.children;
	assert.equal(englishAuthor.props["aria-label"], "Author @YannZhou · Open GitHub profile");
	assert.equal(englishAuthor.props.title, "Author @YannZhou · Open GitHub profile");
	assert.equal(englishGithub.props.title, "GitHub · dsh-about project page");
	assert.equal(englishGithub.props["aria-label"], "Open the project page on GitHub");
	page.cleanup();
});

/* ───────────── 官方打包桌面端：只读「关于」页（desktop.managed=true） ───────────── */

const desktopDescribe = {
	ok: true, platform: "win32 x64", version: "0.2.2-rc.5", webVersion: "0.2.2-rc.5", nonce: "fixture",
	desktop: {
		managed: true, profile: "desktop", appVersion: "0.2.2-rc.5",
		installRoot: "C:\\Users\\fixture\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh"
	}
};

test("desktop managed: no check/install affordance, one-line management note only", async () => {
	const page = mountStatus(undefined, { mountDescribe: true, platform: "win32 x64", describe: desktopDescribe });
	await page.flush();
	await page.flush();
	const tree = page.render();
	const text = JSON.stringify(tree);
	assert.equal(findNode(tree, node => node.type === "button" && node.children?.includes("检查更新")), null, "桌面端不渲染检查更新按钮");
	assert.equal(findNode(tree, node => node.type === "button" && node.children?.includes("选择版本安装")), null, "桌面端不渲染选择版本安装按钮");
	assert.equal(findNode(tree, node => node.props?.className?.includes("dsh-about-update-line") && JSON.stringify(node).includes("点「检查更新」")), null);
	assert.match(text, /检测到当前环境为桌面应用，更新由桌面应用管理/, "版本信息行下方只有一行说明（与上面各行同款分隔线单开一行）");
	assert(findNode(tree, node => node.props?.className?.includes("dsh-about-desktop-note")), "桌面端说明行独立成行");
	assert.match(text, /（随桌面应用更新）/, "版本行仍标注随桌面应用更新");
	// v2.0.5：整块「桌面应用管理」卡片、页底小字、更新源与历史失败诊断都不再出现。
	assert.equal(findNode(tree, node => node.props?.className?.includes("dsh-about-desktop-managed")), null, "不再渲染桌面应用管理卡片");
	assert.doesNotMatch(text, /本页仅展示版本信息与版本更新记录，不提供 DSH 安装操作/);
	assert.doesNotMatch(text, /请使用主界面左侧栏右下角的更新提示升级；也可以从官网下载安装包覆盖安装。/);
	assert.equal(findNode(tree, node => node.props?.className?.includes("dsh-about-source")), null, "桌面端不渲染更新源分区");
	assert.doesNotMatch(text, /"更新源"/);
	assert.equal(findNode(tree, node => node.props?.className?.includes("dsh-about-bang")), null, "桌面端不渲染报错历史入口");
	assert.equal(findNode(tree, node => node.props?.className?.includes("dsh-about-update")), null, "桌面端不渲染整块更新区");
	page.cleanup();
});

test("desktop managed: alpha release rows are marked as not installable from the desktop", async () => {
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		mountReleases: true,
		describe: desktopDescribe,
		releases: {
			ok: true, fresh: false,
			releases: [
				{ version: "0.2.3-alpha.3", kind: "alpha", prerelease: true, publishedAt: "2026-11-28", body: "" },
				{ version: "0.2.2-rc.5", kind: "rc", prerelease: true, publishedAt: "2026-11-18", body: "" }
			]
		}
	});
	await page.flush();
	await page.flush();
	await page.flush();
	const text = JSON.stringify(page.render());
	assert.match(text, /开发者预览版（桌面端不安装）/);
	assert.doesNotMatch(text, /"开发者预览版"/, "alpha 行的角标文案应带桌面端不安装说明");
	assert.match(text, /"v0\.2\.2-rc\.5"/);
	page.cleanup();
});

test("release notes header keeps the short bracket after the title and aligns refresh to the right", async () => {
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		mountReleases: true,
		releases: {
			ok: true, fresh: false,
			releases: [
				{ version: "2.0.8", kind: "latest", prerelease: false, publishedAt: "2026-12-25", body: "" }
			]
		}
	});
	await page.flush();
	await page.flush();
	await page.flush();
	const head = findNode(page.render(), (node) => node.props?.className === "dsh-about-releases-head");
	assert(head, "版本更新记录标题行存在");
	assert.equal(head.children[0].children[0], "版本更新记录");
	assert.equal(head.children[0].props.className, "dsh-about-releases-title");
	assert.equal(head.children[1].children[0], "（官方GitHub最多拉取10个版本）", "括号内的短说明紧跟在标题后");
	assert.equal(head.children[2], null, "未失败时不渲染拉取失败角标");
	assert.equal(head.children[3].type, "button", "刷新按钮在标题行最右侧");
	assert.deepEqual(head.children[3].children, ["刷新"]);
	assert.equal(head.children[3].props.className, "dsh-about-btn dsh-about-refresh");
	assert.doesNotMatch(JSON.stringify(head), /每日首次打开|刷新同时检查插件版本|官方 GitHub ·/, "旧的括号说明行已删除");
	const source = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
	assert.match(source, /\.dsh-about-refresh \{[^}]*margin-left: auto/, "刷新按钮需要靠右对齐");
	page.cleanup();
});

test("npm mode still renders the check-update button and no desktop banner (regression)", async () => {
	const page = mountStatus(undefined, { mountDescribe: true, describe: { ok: true, platform: "linux x64", version: "0.2.2-rc.5" } });
	await page.flush();
	await page.flush();
	const tree = page.render();
	assert(findNode(tree, node => node.type === "button" && node.children?.includes("检查更新")), "普通 npm 安装保持原有一键更新入口");
	assert(findNode(tree, node => node.props?.className?.includes("dsh-about-source")), "普通 npm 安装仍保留更新源分区");
	assert.doesNotMatch(JSON.stringify(tree), /桌面应用管理/);
	assert.doesNotMatch(JSON.stringify(tree), /随桌面应用更新/);
	page.cleanup();
});

test("unknown describe state renders neither npm update UI nor desktop note", async () => {
	const page = mountStatus(undefined, { describe: desktopDescribe });
	const before = JSON.stringify(page.render());
	assert.doesNotMatch(before, /检查更新/);
	assert.doesNotMatch(before, /dsh-about-source/);
	assert.doesNotMatch(before, /dsh-about-desktop-note/);
	page.cleanup();
});

test("desktop managed: no npm-only requests and no sourceHint pointing at removed source", async () => {
	const page = mountStatus(undefined, {
		mountDescribe: true,
		mountPlugin: true,
		describe: desktopDescribe,
		pluginInfo: { ok: false, error: "fetch failed", version: "2.0.5", sourceHint: "当前更新源不可达，可在上方「更新源」处切换后重试" }
	});
	await page.flush();
	const requested = page.fetched.filter((url) => url.startsWith("/dsh-about/"));
	assert.equal(requested.filter((url) => url.endsWith("/failure-history")).length, 0, "桌面端不拉报错历史");
	assert.equal(requested.filter((url) => url.endsWith("/source")).length, 0, "桌面端不拉更新源");
	assert.equal(requested.filter((url) => url.endsWith("/compatibility")).length, 0, "桌面端不拉兼容性扫描");
	assert.equal(requested.filter((url) => url.endsWith("/update-status")).length, 0, "桌面端不轮询更新任务");
	const tree = JSON.stringify(page.render());
	assert.doesNotMatch(tree, /更新源/);
	assert.doesNotMatch(tree, /dsh-about-source/);
	page.cleanup();
});

test("clicking the plugin version opens the official plugin page instead of self-updating", async () => {
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		mountPlugin: true,
		describe: desktopDescribe,
		pluginInfo: { ok: true, version: "2.0.1", latest: "2.0.2", newest: "2.0.2", updateAvailable: true, installMode: "npm", profile: "desktop", source: "npm" }
	});
	await page.flush();
	await page.flush();
	const authButton = authStatusButtonOf(page.render());
	assert(authButton, "认证状态按钮存在");
	await authButton.props.onClick();
	await page.flush();
	assert(findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-auth-dialog-title"), "认证二级窗口已打开");
	const versionLink = findNode(page.render(), node => node.type === "button" && node.props?.className?.includes("dsh-about-ver-link"));
	assert(versionLink, "插件版本行可点击");
	assert.equal(versionLink.props.title, "点击前往官方插件页面更新到 v2.0.2");
	await versionLink.props.onClick();
	await page.flush();
	assert.equal(findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-auth-dialog-title"), null, "跳转官方插件页面前认证二级窗口自动关闭");
	assert.equal(page.settingsCloseCalls, 1, "跳转官方插件页面时调用宿主下发的 close() 关闭设置界面");
	assert.deepEqual(page.openedBundles, ["dsh-about"], "点击版本号应跳转到官方插件页面（Plugins → dsh-about）");
	assert.equal(page.requests.some((entry) => entry.url.endsWith("/plugin-update")), false, "客户端不应再调用本插件自更新端点");
	const text = JSON.stringify(page.render());
	assert.doesNotMatch(text, /dsh-about-plugin-dialog-title/, "不再出现本插件的自更新弹窗");
	assert.doesNotMatch(text, /更新 dsh-about 插件/, "不再出现本插件的自更新弹窗");
	page.cleanup();
});

test("plugin version click falls back to the project page when official navigation is unavailable", async () => {
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		mountPlugin: true,
		pluginNavigation: null,
		pluginInfo: { ok: true, version: "2.0.7", latest: "2.0.7", newest: "2.0.7", updateAvailable: false, installMode: "npm", profile: "web", source: "npm" }
	});
	await page.flush();
	await page.flush();
	const versionLink = findNode(page.render(), node => node.type === "button" && node.props?.className?.includes("dsh-about-ver-link"));
	assert(versionLink, "插件版本行可点击");
	assert.equal(versionLink.props.title, "点击前往官方插件页面");
	await versionLink.props.onClick();
	assert.equal(page.opened.length, 1, "旧宿主没有官方插件页导航时打开项目主页");
	assert.equal(page.opened[0].url, "https://github.com/YannZhou/dsh-about");
	assert.equal(page.openedBundles.length, 0);
	assert.equal(page.settingsCloseCalls, 1, "旧宿主退回项目页时同样关闭设置界面");
	page.cleanup();
});

test("npm mode picker disables versions whose Node range excludes the current Node", async () => {
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "win32 x64", version: "0.2.2-rc.5" },
		check: {
			ok: true, current: "0.2.2-rc.5", latest: "0.2.2-rc.5", next: "0.2.2-rc.5",
			newest: "0.2.4", newestKind: "alpha", updateAvailable: true,
			newestNodeRange: "^24.22.3 || >=26.13.1", newestNodeCompatible: false,
			desktopManaged: false, github: null
		},
		versions: {
			ok: true, current: "0.2.2-rc.5", latest: "0.2.2-rc.5", next: "0.2.2-rc.5", newest: "0.2.4",
			versions: [
				{ version: "0.2.4", kind: "alpha", onNpm: true, tags: ["alpha"], nodeRange: "^24.22.3 || >=26.13.1", nodeCompatible: false },
				{ version: "0.2.3", kind: "rc", onNpm: true, tags: [], nodeRange: ">=24.9.0", nodeCompatible: true }
			]
		}
	});
	await page.flush();
	await page.flush();
	const checkButton = findNode(page.render(), node => node.type === "button" && node.children?.includes("检查更新"));
	assert(checkButton);
	await checkButton.props.onClick();
	await page.flush();
	assert.match(JSON.stringify(page.render()), /最新版本 v0\.2\.4 要求 Node \^24\.22\.3 \|\| >=26\.13\.1，当前 Node 不满足/);
	const incompatibleRow = findNode(page.render(), node => node.props?.role === "radio" && JSON.stringify(node).includes("v0.2.4"));
	assert(incompatibleRow, "Node 不满足的版本行仍在列表中（带说明）");
	assert.match(incompatibleRow.props.className, /dsh-about-version-disabled/);
	assert.equal(incompatibleRow.props["aria-disabled"], true);
	assert.match(JSON.stringify(incompatibleRow), /当前 Node 不满足 v0\.2\.4 的要求（要求 \^24\.22\.3 \|\| >=26\.13\.1）/);
	await incompatibleRow.props.onClick();
	assert.equal(findNode(page.render(), node => node.props?.role === "radio" && node.props?.["aria-checked"] === true && JSON.stringify(node).includes("v0.2.4")), null, "点击灰项不会选中它");
	const compatibleSelected = findNode(page.render(), node => node.props?.role === "radio" && node.props?.["aria-checked"] === true && JSON.stringify(node).includes("v0.2.3"));
	assert(compatibleSelected, "默认优先选中当前 Node 可安装的版本");
	const installButton = findNode(page.render(), node => node.type === "button" && node.children?.includes("安装所选版本"));
	assert(installButton);
	assert.equal(Boolean(installButton.props.disabled), false, "选中兼容版本时安装按钮可用");
	page.cleanup();
});

test("检查更新请求带 JSON content-type（Windows npm 宿主同样适用；v2.0.5 的 415 回归）", async () => {
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		// 浏览器半体与 window.navigator.platform / describe.platform 都无关：
		// Windows 上以 npm/Node 方式运行 dsh（desktop.managed=false）走的是同一条
		// npmMode 分支、同一份 fetch，所以这里用 win32 口径把 Windows 场景一并钉住。
		browserPlatform: "Win32",
		describe: { ok: true, platform: "win32 x64", version: "2.0.5" },
		check: {
			ok: true, current: "2.0.5", latest: "2.0.5", next: null, newest: "2.0.5",
			newestKind: "latest", updateAvailable: false, desktopManaged: false, github: null
		}
	});
	await page.flush();
	const checkButton = findNode(page.render(), node => node.type === "button" && node.children?.includes("检查更新"));
	assert(checkButton, "npm 安装应渲染检查更新按钮");
	await checkButton.props.onClick();
	await page.flush();
	const request = page.requests.find(entry => entry.url.endsWith("/check"));
	assert(request, "点击检查更新应发出 POST /dsh-about/check");
	assert.equal(request.init?.method, "POST");
	const headers = request.init?.headers || {};
	const contentType = String(headers["Content-Type"] ?? headers["content-type"] ?? "");
	// 宿主与 /update 同级用 startsWith("application/json") 判定；缺头会被 415
	// 「仅接受 application/json 请求」直接拒绝（v2.0.5 加了防护却漏改客户端）。
	assert.match(contentType.toLowerCase(), /^application\/json/);
	assert.doesNotThrow(() => JSON.parse(request.init.body), "JSON 头必须配 JSON 请求体");
	page.cleanup();
});

test("desktop managed: historical failure diagnostics are not rendered at all", async () => {
	// v2.0.5：桌面端「关于」页只承担版本展示，报错历史（含历史失败诊断）整块移除。
	const page = mountStatus({
		ok: true, stage: "installed", inProgress: false,
		lastFailure: {
			id: "desktop-history", kind: "dsh", target: "0.2.3-alpha.1", stage: "preflight",
			summary: "fixture desktop history", rolledBack: false, checks: []
		}
	}, {
		mountDescribe: true,
		describe: desktopDescribe,
		failureHistory: {
			ok: true,
			failures: [{ id: "history-entry", kind: "dsh", target: "0.2.3-alpha.1", stage: "preflight", summary: "fixture history entry", checks: [] }]
		}
	});
	await page.flush();
	await page.flush();
	const tree = page.render();
	assert.equal(findNode(tree, node => node.type === "details" && JSON.stringify(node).includes("上次更新失败")), null, "桌面端不渲染最近一次失败卡片");
	assert.doesNotMatch(JSON.stringify(tree), /fixture desktop history/);
	assert.doesNotMatch(JSON.stringify(tree), /fixture history entry/);
	assert.equal(findNode(tree, node => node.props?.className?.includes("dsh-about-history")), null);
	assert.equal(findNode(tree, node => node.type === "button" && node.children?.includes("检查更新")), null);
	page.cleanup();
});

/* ───────────── 升级期白屏自救守卫 ───────────── */

test("restart watchdog reloads a healthy page only after the host confirms the new version is live", async () => {
	// 回归：旧实现只在页面**崩成空白**时才刷新，页面健康时反而收摊 —— 于是
	// 「更新装好、服务已重启，但界面不刷新」成为最常见的那条路径。
	const describe = { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce", startedAt: 5000 };
	let readyReply = { ok: true, ready: false, reason: "old-process", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000 };
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe,
		ready: () => readyReply,
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		handleFetch: async (url) => {
			if (url.endsWith("/update")) return new Promise(() => {});
			return undefined;
		}
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	const stored = page.storage.get("dsh-about-reload-watch");
	assert(stored, "布防状态写入 sessionStorage（按标签页隔离）");
	assert.match(stored, /"targetVersion":"2\.0\.0"/);
	assert.match(stored, /"fromNonce":"old-nonce"/);
	// 页面保持健康（非空白）：新逻辑同样必须刷新（旧实现只在空白页才刷）。
	page.advance(10000); // 本页已打开 10s，而宿主进程只运行了 5s → 页面由旧进程发出
	await page.runIntervals(1000, 2);
	await page.flush();
	assert.equal(page.reloads, 0, "宿主尚未确认就绪时不得刷新");

	// 旧进程仍在应答（nonce 未变）→ 不刷新
	readyReply = { ok: true, ready: false, reason: "old-process", version: "2.0.0", nonce: "old-nonce", uptimeMs: 5000 };
	await page.runIntervals(1000, 2);
	await page.flush();
	assert.equal(page.reloads, 0, "nonce 未变（旧进程仍在应答）不得刷新");

	// 版本已落盘但账本未结账 → 不刷新
	readyReply = { ok: true, ready: false, reason: "not-finalized", version: "2.0.0", nonce: "new-nonce", uptimeMs: 5000 };
	await page.runIntervals(1000, 2);
	await page.flush();
	assert.equal(page.reloads, 0, "账本未结账时不得刷新");

	// 三条件齐备 → 刷新，且只刷一次
	readyReply = { ok: true, ready: true, reason: "ok", version: "2.0.0", nonce: "new-nonce", uptimeMs: 5000 };
	await page.runIntervals(1000, 1);
	await page.flush();
	assert.equal(page.reloads, 1, "确认新进程后就绪即刷新");
	const afterReload = JSON.parse(page.storage.get("dsh-about-reload-watch"));
	assert.equal(afterReload.reloadedForNonce, "new-nonce", "刷新前记录目标进程，供新页面收尾");
	assert.equal(afterReload.reloads, 1);
	await page.runIntervals(1000, 5);
	await page.flush();
	assert.equal(page.reloads, 1, "刷新后不得再次刷新（无循环）");
	page.dispose();
	assert.equal(page.storage.has("dsh-about-reload-watch"), false, "插件卸载时解除布防并清理持久化状态");
	page.cleanup();
});

test("restart watchdog never re-reloads a page that was already served by the new process", async () => {
	// 回归：手动刷新后打开「关于」又弹“正在重启”、等一会儿再刷一次。
	// 判据：本页加载时刻晚于新进程启动时刻 ⇒ 这个页面本身就是新版 bundle，只收摊不刷新。
	// 模拟「上一次更新布防过、随后手动刷新」留下的记录：必须在 apply() 之前就存在，
	// 因为 restoreWhiteScreenGuard() 是在插件加载时读取的。
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "2.0.0", nonce: "new-nonce", uptimeMs: 5000 },
		ready: { ok: true, ready: true, reason: "ok", version: "2.0.0", nonce: "new-nonce", uptimeMs: 5000 },
		check: { ok: true, updateAvailable: false, current: "2.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		sessionStorage: new Map([["dsh-about-reload-watch", JSON.stringify({
			kind: "dsh", targetVersion: "2.0.0", fromNonce: "old-nonce",
			armedAt: Date.now() - 5000, reloads: 0, reloadedForNonce: null
		})]])
	});
	await page.flush();
	await page.flush();
	await page.runIntervals(1000, 3);
	await page.flush();
	assert.equal(page.reloads, 0, "页面已由新进程提供时不得再刷新一次");
	assert.equal(page.storage.has("dsh-about-reload-watch"), false, "确认无需刷新后清理布防记录");
	page.cleanup();
});

test("restart watchdog falls back to /describe on hosts without /ready", async () => {
	// 升级后的第一次更新：新客户端 + 旧宿主（没有 /ready），必须回退旧口径而不是永远等。
	const describe = { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000 };
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe,
		ready: "missing",
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		handleFetch: async (url) => {
			if (url.endsWith("/update")) return new Promise(() => {});
			return undefined;
		}
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	page.advance(10000);
	await page.runIntervals(1000, 2);
	await page.flush();
	assert.equal(page.reloads, 0, "旧宿主仍在应答时不得刷新");
	describe.version = "2.0.0";
	describe.nonce = "new-nonce";
	await page.runIntervals(1000, 2);
	await page.flush();
	assert.equal(page.reloads, 1, "回退口径下同样要能确认新进程并刷新");
	page.cleanup();
});

test("restart watchdog judges page freshness by duration, not by comparing two clocks", async () => {
	// 浏览器与宿主时钟存在漂移时，直接比较 timeOrigin 与 startedAt 会误判；
	// 这里只比较「页面年龄」与「进程运行时长」两个纯时长。
	// 场景：页面已打开 60s，新进程只运行 5s ⇒ 页面来自旧进程 ⇒ 必须刷新。
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000 },
		ready: () => ({ ok: true, ready: true, reason: "ok", version: "2.0.0", nonce: "new-nonce", uptimeMs: 5000 }),
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		handleFetch: async (url) => {
			if (url.endsWith("/update")) return new Promise(() => {});
			return undefined;
		}
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	page.advance(60000);
	await page.runIntervals(1000, 1);
	await page.flush();
	assert.equal(page.reloads, 1, "页面比进程老 ⇒ 必须刷新");

	// 反向：页面刚打开（0s），进程已运行 5s ⇒ 页面由新进程发出 ⇒ 不得再刷
	const fresh = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "2.0.0", nonce: "new-nonce", uptimeMs: 5000 },
		ready: { ok: true, ready: true, reason: "ok", version: "2.0.0", nonce: "new-nonce", uptimeMs: 5000 },
		check: { ok: true, updateAvailable: false, current: "2.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		sessionStorage: new Map([["dsh-about-reload-watch", JSON.stringify({
			kind: "dsh", targetVersion: "2.0.0", fromNonce: "old-nonce",
			armedAt: Date.now() - 1000, reloads: 0, reloadedForNonce: null
		})]])
	});
	await fresh.flush();
	await fresh.flush();
	await fresh.runIntervals(1000, 2);
	await fresh.flush();
	assert.equal(fresh.reloads, 0, "页面比进程新 ⇒ 不得刷新");
	fresh.cleanup();
	page.cleanup();
});

test("restart watchdog stops with a manual hint when the host reports the restart was never armed", async () => {
	const describe = {
		ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000,
		restartArmed: false, lastRestartError: "看护脚本不存在"
	};
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe,
		ready: "missing",
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		handleFetch: async (url) => {
			if (url.endsWith("/update")) return new Promise(() => {});
			return undefined;
		}
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	await page.runIntervals(1000, 2);
	await page.flush();
	await page.flush();
	const tree = JSON.stringify(page.render());
	assert.match(tree, /安装成功，需要手动重启/);
	assert.match(tree, /看护脚本不存在/);
	assert.equal(page.reloads, 0, "看护未布防时绝不刷新");
	assert.equal(page.storage.has("dsh-about-reload-watch"), false, "终止性失败必须解除布防");
	page.cleanup();
});

test("/update-status failures reset a stuck update dialog after the grace period", async () => {
	let readyReply = { ok: true, ready: false, reason: "old-process", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000 };
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce" },
		ready: () => readyReply,
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		updateResponse: { accepted: true, id: "job-timeout", hostNonce: "old-nonce", version: "2.0.0" },
		handleFetch: async (url) => {
			if (url.endsWith("/update-status")) throw new Error("offline");
			return undefined;
		}
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	assert(page.storage.get("dsh-about-reload-watch"));
	for (let i = 0; i < 100; i++) {
		page.advance(1500);
		await page.tick();
	}
	await page.flush();
	const tree = JSON.stringify(page.render());
	assert.match(tree, /无法连接后台更新任务，请刷新页面后重试/);
	assert.doesNotMatch(tree, /正在更新到 v/);
	assert.equal(page.storage.has("dsh-about-reload-watch"), true, "重启期间的断连不能解除 10 分钟看门狗");
	readyReply = { ok: true, ready: true, reason: "ok", version: "2.0.0", nonce: "new-nonce", uptimeMs: 1000 };
	page.advance(1000);
	await page.runIntervals(1000, 2);
	await page.flush();
	assert.equal(page.reloads, 1, "新宿主恢复后仍应自动刷新");
	page.cleanup();
});

test("background in-progress update resets stale manual-restart and success flags", async () => {
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce" },
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		updateResponse: { ok: true, version: "2.0.0", restarting: false }
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	await page.flush();
	assert.match(JSON.stringify(page.render()), /安装成功，需要手动重启/);
	page.set({ ok: true, id: "bg-job", kind: "dsh", target: "2.0.0", inProgress: true, stage: "preflight", hostNonce: "old-nonce" });
	page.advance(16000);
	await page.tick();
	await page.flush();
	const tree = JSON.stringify(page.render());
	assert.doesNotMatch(tree, /安装成功，需要手动重启/);
	assert.match(tree, /正在隔离预检 v2\.0\.0/);
	page.cleanup();
});

test("reselecting a version after a background failure loads /versions when it was never loaded", async () => {
	const seededSession = new Map([["dsh-about-update-job", JSON.stringify({ id: "bg-fail", version: "2.0.0" })]]);
	const page = mountStatus({
		ok: true, id: "bg-fail", kind: "dsh", target: "2.0.0", inProgress: false,
		result: { ok: false, error: "background failure", out: "", checks: [] }
	}, {
		mountDescribe: true,
		sessionStorage: seededSession,
		describe: { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] }
	});
	await page.flush();
	await page.flush();
	const reselect = buttonByText(page.render(), "重选版本");
	assert(reselect, "后台失败进入错误视图");
	await reselect.props.onClick();
	await page.flush();
	assert(page.requests.some((entry) => entry.url.endsWith("/versions")), "重选版本前补拉 /versions");
	assert.match(JSON.stringify(page.render()), /v2\.0\.0/);
	page.cleanup();
});

/* ───────────── 设备码授权 ───────────── */

test("GitHub auth status button is compact, colored by state, and opens a tutorial dialog", async () => {
	const page = mountStatus(undefined, { mountDescribe: true, mountAuth: true });
	await page.flush();
	await page.flush();
	const tree = page.render();
	const authButton = authStatusButtonOf(tree);
	assert(authButton, "认证行有认证状态按钮");
	assert.match(authButton.props.className, /dsh-about-auth-status-btn-unauth/, "未认证按钮为红色状态样式");
	assert.equal(textOfTree(authButton.children), "未认证");
	assert.equal(authButton.props.title, "未认证，点击认证");
	assert.equal(buttonWithText(tree, "在线认证"), null, "在线认证不是行内常驻按钮");
	assert.equal(buttonWithText(tree, "令牌认证"), null, "令牌认证不是行内常驻按钮");
	assert.equal(buttonByText(tree, "自定义"), null, "不再保留「自定义」按钮");
	await authButton.props.onClick();
	await page.flush();
	const dialog = findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-auth-dialog-title");
	assert(dialog, "点击认证状态按钮后弹出二级窗口");
	assert.match(dialog.props.className, /dsh-about-auth-dialog dsh-about-dialog-morph/, "认证窗口从状态按钮放大");
	assert(authButton.props.ref, "已认证/未认证按钮保留共享过渡锚点");
	assert(findNode(page.render(), node => node.props?.className?.includes("dsh-about-overlay-morph")), "弹窗遮罩与按钮共享进场时序");
	assert.equal(dialog.props.role, "dialog");
	assert.equal(dialog.props["aria-modal"], "true");
	assert.match(textOfTree(dialog), /推荐使用在线认证/);
	assert.match(textOfTree(dialog), /使用教程/);
	const onlineOption = buttonWithText(dialog, "在线认证");
	const tokenOption = buttonWithText(dialog, "令牌认证");
	assert(onlineOption, "二级窗口包含「在线认证」选项");
	assert(tokenOption, "二级窗口包含「令牌认证」选项");
	await tokenOption.props.onClick();
	await page.flush();
	const tokenDetail = findNode(page.render(), node => node.props?.className === "dsh-about-auth-detail");
	assert(tokenDetail, "选择令牌认证后下方显示教程与面板");
	assert.match(textOfTree(tokenDetail), /令牌认证 · 使用教程/);
	assert.match(textOfTree(tokenDetail), /Personal access tokens/);
	assert.match(textOfTree(tokenDetail), /复制生成的令牌/);
	assert(findNode(page.render(), node => node.props?.className === "dsh-about-auth-input"), "选择令牌认证后显示 token 输入框");
	const onlineAgain = buttonWithText(page.render(), "在线认证");
	assert(onlineAgain, "窗口内仍保留两个选项可切换");
	await onlineAgain.props.onClick();
	await page.flush();
	const deviceDetail = findNode(page.render(), node => node.props?.className === "dsh-about-auth-detail");
	assert.match(textOfTree(deviceDetail), /在线认证 · 使用教程/);
	assert.match(textOfTree(deviceDetail), /把本窗口显示的授权码输入到 GitHub 授权页/);
	assert(buttonWithText(page.render(), "开始认证"), "选择「在线认证」后显示在线认证流程");
	const close = findNode(page.render(), node => node.type === "button" && node.children?.includes("关闭"));
	assert(close, "二级窗口有「关闭」按钮");
	assert.equal(close.props.ref, undefined, "认证弹窗关闭时不再使用关闭按钮作为动画中间锚点");
	await close.props.onClick();
	await page.flush();
	assert.equal(findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-auth-dialog-title"), null, "关闭二级窗口");
	page.cleanup();
});

test("GitHub auth status button turns green and says 已认证 once authenticated", async () => {
	const page = mountStatus(undefined, {
		mountDescribe: true,
		mountAuth: true,
		handleFetch: async (url) => {
			if (url.endsWith("/auth")) return jsonResponse({
				ok: true, configured: true, fromEnv: false, masked: "ghp_…abcd", deviceAvailable: true
			});
			return undefined;
		}
	});
	await page.flush();
	await page.flush();
	const tree = page.render();
	const authButton = authStatusButtonOf(tree);
	assert(authButton, "认证状态按钮存在");
	assert.equal(textOfTree(authButton.children), "已认证");
	assert.match(authButton.props.className, /dsh-about-auth-status-btn-auth/, "已认证按钮为绿色状态样式");
	assert.equal(authButton.props.title, "已认证，点击管理认证");
	assert.doesNotMatch(JSON.stringify(tree), /未认证出口IP限60次每小时/, "认证后不再显示未认证提醒");
	await authButton.props.onClick();
	await page.flush();
	const dialog = findNode(page.render(), node => node.props?.["aria-labelledby"] === "dsh-about-auth-dialog-title");
	assert.match(textOfTree(dialog), /当前已认证：ghp_…abcd/);
	assert.match(dialog.props.className, /dsh-about-auth-dialog dsh-about-dialog-morph/, "已认证状态同样从按钮放大");
	page.cleanup();
});

test("device authorization stops waiting when the host reports an idle session", async () => {
	const page = mountStatus(undefined, {
		handleFetch: async (url) => {
			if (url.endsWith("/auth-device/start")) return jsonResponse({
				ok: true, userCode: "ABCD-EFGH", verificationUri: "https://github.com/login/device",
				expiresIn: 900, intervalMs: 5000
			});
			if (url.endsWith("/auth-device/poll")) return jsonResponse({ ok: true, state: "idle" });
			return undefined;
		}
	});
	await page.flush();
	const authButton = authStatusButtonOf(page.render());
	assert(authButton, "认证按钮存在");
	await authButton.props.onClick();
	await page.flush();
	const online = buttonWithText(page.render(), "在线认证");
	assert(online, "认证二级窗口包含在线认证选项");
	await online.props.onClick();
	await page.flush();
	const start = buttonByText(page.render(), "开始认证");
	assert(start);
	await start.props.onClick();
	await page.flush();
	await page.flush();
	assert.match(JSON.stringify(page.render()), /等待授权…/);
	assert(page.intervalMs.includes(3000), "device poll interval mounted: " + JSON.stringify(page.intervalMs));
	await page.runIntervals(3000);
	await page.flush();
	const tree = JSON.stringify(page.render());
	assert.match(tree, /授权会话已失效，请重新开始认证/);
	assert.doesNotMatch(tree, /等待授权/);
	page.cleanup();
});

/* ───────────── 更新源下拉键盘 / 导航图标槽 / 国际化 ───────────── */

test("source picker labels the combobox and latency buttons do not switch the source on Enter/Space", async () => {
	const page = mountStatus(undefined, {
		mountDescribe: true,
		mountSource: true,
		source: {
			ok: true, current: "official", resolvedHost: "https://registry.npmjs.org/",
			sources: [
				{ id: "official", label: "官方源", host: "https://registry.npmjs.org/" },
				{ id: "npmmirror", label: "镜像源", host: "https://registry.npmmirror.com/" }
			]
		}
	});
	await page.flush();
	await page.flush();
	const tree = page.render();
	const combobox = findNode(tree, node => node.props?.role === "combobox");
	assert(combobox, "更新源下拉触发器存在");
	assert.equal(combobox.props["aria-labelledby"], "dsh-about-source-label");
	assert(findNode(tree, node => node.props?.id === "dsh-about-source-label"), "combobox 的可见标签存在");
	await combobox.props.onClick();
	await page.flush();
	const openedTree = page.render();
	const drop = findNode(openedTree, node => node.props?.className?.includes("dsh-about-source-drop-open"));
	assert(drop, "菜单展开时挂载高度展开过渡");
	assert(findNode(drop, node => node.props?.className === "dsh-about-source-drop-inner"), "更新源展开区域带动后续内容下移");
	const option = findNode(openedTree, node => node.props?.role === "option" && JSON.stringify(node).includes("镜像源"));
	assert(option);
	assert.equal(findNode(openedTree, node => node.props?.role === "option" && JSON.stringify(node).includes("官方源")).props.style.animationDelay, "0ms");
	assert.equal(option.props.style.animationDelay, "14ms", "更新源选项按从上到下的顺序显现");
	const latencyButton = findNode(option, node => node.type === "button");
	assert(latencyButton);
	let prevented = false;
	option.props.onKeyDown({
		key: "Enter",
		target: latencyButton,
		currentTarget: option,
		preventDefault() { prevented = true; }
	});
	await page.flush();
	assert.equal(prevented, false, "内部检测按钮的键盘事件不应被选项行拦截");
	assert.equal(page.requests.filter(entry => entry.url.endsWith("/source") && entry.init?.method === "POST").length, 0, "不应对非当前源误触发切换");
	const closeCombobox = findNode(page.render(), node => node.props?.role === "combobox");
	await closeCombobox.props.onClick();
	await page.flush();
	const closingDrop = findNode(page.render(), node => node.props?.className?.includes("dsh-about-source-drop-closing"));
	assert(closingDrop, "收起时保留菜单，由容器裁切内容");
	assert.equal(closingDrop.props["aria-hidden"], true);
	for (const name of ["官方源", "镜像源"]) {
		const row = findNode(closingDrop, node => node.props?.role === "option" && JSON.stringify(node).includes(name));
		assert(row);
		assert.equal(row.props.style?.animationDelay, undefined, "收起时不逐行提前淡出");
	}
	page.cleanup();
});

test("the source picker and check action wait for each other and discard the previous result", async () => {
	let finishSwitch, finishCheck;
	const page = mountStatus(undefined, {
		mountSource: true,
		source: {
			ok: true, current: "official", resolvedHost: "https://registry.npmjs.org/",
			sources: [{ id: "official", label: "官方源", host: "https://registry.npmjs.org/" },
				{ id: "npmmirror", label: "镜像源", host: "https://registry.npmmirror.com/" }]
		},
		handleFetch: async (url, init) => {
			if (url.endsWith("/source") && init.method === "POST") return new Promise(resolve => { finishSwitch = resolve; });
			if (url.endsWith("/check")) return new Promise(resolve => { finishCheck = resolve; });
		}
	});
	await page.flush();
	await page.flush();
	findNode(page.render(), node => node.props?.role === "combobox").props.onClick();
	await page.flush();
	const mirror = () => findNode(page.render(), node => node.props?.role === "option" && textOfTree(node).includes("镜像源"));
	buttonByText(page.render(), "检查更新").props.onClick();
	await page.flush();
	assert.equal(mirror().props["aria-disabled"], true);
	mirror().props.onClick();
	assert.equal(finishSwitch, undefined);
	finishCheck(jsonResponse({ ok: false, error: "old source failed" }));
	await page.flush();
	assert.match(textOfTree(page.render()), /old source failed/);
	mirror().props.onClick();
	await page.flush();
	assert.equal(buttonByText(page.render(), "检查更新").props.disabled, true);
	finishSwitch(jsonResponse({ ok: true, current: "npmmirror", resolvedHost: "https://registry.npmmirror.com/" }));
	await page.flush();
	assert.equal(mirror().props["aria-selected"], true);
	assert.equal(buttonByText(page.render(), "检查更新").props.disabled, false);
	assert.doesNotMatch(textOfTree(page.render()), /old source failed/);
	page.cleanup();
});

test("source latency tests run in parallel across all three sources", async () => {
	const resolvers = {};
	const page = mountStatus(undefined, {
		mountDescribe: true,
		mountSource: true,
		source: {
			ok: true, current: "official", resolvedHost: "https://registry.npmjs.org/",
			sources: [
				{ id: "official", label: "官方源", host: "https://registry.npmjs.org/" },
				{ id: "npmmirror", label: "镜像源", host: "https://registry.npmmirror.com/" },
				{ id: "local", label: "本地配置", host: "https://registry.npmjs.org/" }
			]
		},
		handleFetch: async (url, init) => {
			if (!url.endsWith("/ping")) return undefined;
			const body = JSON.parse(init.body);
			const reply = await new Promise((resolve) => { resolvers[body.source] = resolve; });
			return jsonResponse({ ok: true, source: body.source, ...reply });
		}
	});
	await page.flush();
	await page.flush();
	const combobox = findNode(page.render(), node => node.props?.role === "combobox");
	assert(combobox, "更新源下拉触发器存在");
	await combobox.props.onClick();
	await page.flush();
	const optionOf = (label) => findNode(page.render(), node => node.props?.role === "option" && textOfTree(node).includes(label));
	const pingButtonOf = (label) => findNode(optionOf(label), node => node.type === "button");
	await pingButtonOf("官方源").props.onClick();
	await pingButtonOf("镜像源").props.onClick();
	await pingButtonOf("本地配置").props.onClick();
	await page.flush();
	assert.equal(page.requests.filter(entry => entry.url.endsWith("/ping")).length, 3, "三个源应能同时发起延迟检测");
	assert.match(JSON.stringify(optionOf("官方源")), /检测中…/);
	assert.match(JSON.stringify(optionOf("镜像源")), /检测中…/);
	assert.match(JSON.stringify(optionOf("本地配置")), /检测中…/);
	resolvers.official({ ok: true, ms: 12 });
	resolvers.npmmirror({ ok: true, ms: 34 });
	await page.flush();
	assert.match(JSON.stringify(optionOf("官方源")), /12 ms/);
	assert.match(JSON.stringify(optionOf("镜像源")), /34 ms/);
	assert.match(JSON.stringify(optionOf("本地配置")), /检测中…/, "先返回的源不应把还在测的另一个源标记清掉");
	resolvers.local({ ok: false, error: "fixture timeout" });
	await page.flush();
	assert.match(JSON.stringify(optionOf("本地配置")), /不可达/);
	assert.doesNotMatch(JSON.stringify(optionOf("官方源")), /检测中…/);
	page.cleanup();
});

test("plugin settings page offers retention choices, diagnostics, and snapshots with version and creation time", async () => {
	const cleanupData = {
		ok: true,
		settings: { diagnosticRetention: "7d", backupKeep: 1 },
		backups: [
			{ name: "dsh-0.4.0-alpha.1-1798349814593-11707", version: "0.4.0-alpha.1", createdAt: 1798349814593, kept: true },
			{ name: "dsh-0.3.0-rc.3-1797000000000-1234", version: "0.3.0-rc.3", createdAt: 1797000000000, kept: false }
		],
		failures: [
			{ id: "f1", target: "0.4.0-rc.1", finishedAt: 1798349814593, stage: "preflight", summary: "npm error code E404", superseded: false },
			{ id: "f2", target: "0.3.0-rc.3", finishedAt: 1797000000000, stage: "verifying", summary: "old failure", superseded: true }
		],
		now: 1798349814593
	};
	let savedBody = null;
	const page = mountStatus(undefined, {
		rootCleanup: true,
		mountCleanup: true,
		handleFetch: async (url, init) => {
			if (!url.endsWith("/cleanup")) return undefined;
			if (init && init.method === "POST") {
				savedBody = JSON.parse(init.body);
				const next = { ...cleanupData, settings: { ...cleanupData.settings, ...savedBody } };
				if (savedBody.diagnosticRetention === "today") next.failures = cleanupData.failures.slice(0, 1);
				if (savedBody.backupKeep === 2) next.backups = cleanupData.backups.map((snapshot) => ({ ...snapshot, kept: true }));
				return jsonResponse(next);
			}
			return jsonResponse(cleanupData);
		}
	});
	await page.flush();
	await page.flush();
	const tree = page.render();
	const text = textOfTree(tree);
	assert.match(text, /自动清理设置/);
	assert.match(text, /诊断历史保留时长/);
	assert.match(text, /当天/);
	assert.match(text, /7 天/);
	assert.match(text, /30 天/);
	assert.match(text, /永久/);
	assert.match(text, /诊断历史/);
	assert.match(text, /npm error code E404/);
	assert.match(text, /old failure/);
	assert.match(text, /旧版完整快照保留份数/);
	assert.match(text, /v0\.4\.0-alpha\.1/);
	assert.match(text, /v0\.3\.0-rc\.3/);
	assert.match(text, /创建于/);
	const keepOne = buttonWithText(tree, "最近 1 份");
	const keepTwo = buttonWithText(tree, "最近 2 份");
	assert.equal(keepOne.props["aria-pressed"], true);
	assert.equal(keepTwo.props["aria-pressed"], false);
	assert.equal(buttonWithText(tree, "7 天").props["aria-pressed"], true);
	assert.equal(text.split("v0.4.0-alpha.1").length - 1, 1, "快照版本只在明细中出现一次");
	assert(text.indexOf("最近 2 份") < text.indexOf("npm error"), "两个设置都在历史明细之前");
	assert.match(text, /保留中/);
	assert.match(text, /待清理/);
	const dayOption = buttonWithText(tree, "当天");
	await dayOption.props.onClick();
	await page.flush();
	assert.deepEqual(savedBody, { diagnosticRetention: "today" });
	assert.match(textOfTree(page.render()), /已保存并自动清理/);
	const keepTwoAgain = buttonWithText(page.render(), "最近 2 份");
	await keepTwoAgain.props.onClick();
	await page.flush();
	assert.deepEqual(savedBody, { backupKeep: 2 });
	assert.equal(buttonWithText(page.render(), "最近 2 份").props["aria-pressed"], true);
	savedBody = null;
	buttonWithText(page.render(), "最近 1 份").props.onClick();
	await page.flush();
	assert.match(textOfTree(page.render()), /将删除 1 份较早的快照/);
	buttonWithText(page.render(), "取消").props.onClick();
	await page.flush();
	assert.equal(savedBody, null);
	buttonWithText(page.render(), "最近 1 份").props.onClick();
	await page.flush();
	buttonWithText(page.render(), "确认清理").props.onClick();
	await page.flush();
	assert.deepEqual(savedBody, { backupKeep: 1 });
	page.cleanup();
});

test("cleanup settings offer a read retry and distinguish deferred cleanup, partial failures and save errors", async () => {
	let reads = 0;
	const page = mountStatus(undefined, {
		rootCleanup: true,
		handleFetch: async (url, init) => {
			if (!url.endsWith("/cleanup")) return undefined;
			if (init?.method !== "POST") {
				if (++reads === 1) throw new Error("offline");
				return jsonResponse({ ok: true, settings: { diagnosticRetention: "30d", backupKeep: 1 } });
			}
			const patch = JSON.parse(init.body);
			if (patch.diagnosticRetention === "today") return jsonResponse({ ok: false, error: "disk full" });
			return jsonResponse({ ok: true, settings: { backupKeep: 1, ...patch }, cleanup: {
				skipped: patch.diagnosticRetention === "7d", failed: patch.diagnosticRetention === "never"
			} });
		}
	});
	await page.flush();
	buttonWithText(page.render(), "重新加载").props.onClick();
	await page.flush();
	assert.match(textOfTree(page.render()), /暂无快照.*暂无诊断记录/);
	for (const [label, expected] of [["7 天", /已保存，更新或恢复任务结束后再清理/], ["永久", /部分文件未能清理/], ["当天", /保存失败.*disk full/]]) {
		buttonWithText(page.render(), label).props.onClick();
		await page.flush();
		assert.match(textOfTree(page.render()), expected);
		assert.doesNotMatch(textOfTree(page.render()), /已保存并自动清理/);
	}
	assert.equal(buttonWithText(page.render(), "永久").props["aria-pressed"], true);
	page.cleanup();
});

test("plugin settings cleanup panel renders nothing for other bundles", async () => {
	const page = mountStatus(undefined, {
		rootCleanup: true,
		subject: { kind: "bundle", pkg: { name: "some-other-plugin", enabled: true, rows: [] } }
	});
	assert.equal(page.render(), null);
	page.cleanup();
});

test("settings.section.icon replaces DOM nav dots and hosts without the icon slot still work", async () => {
	const source = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
	assert.doesNotMatch(source, /createNavDot|navDotCtl|dsh-about-navdot/);
	const page = mountStatus(undefined, { mountDescribe: true });
	await page.flush();
	await page.flush();
	assert.equal(typeof page.iconComponent, "function", "settings.section.icon 槽已注册");
	assert(buttonByText(page.render(), "检查更新"));
	const oldHost = mountStatus(undefined, { mountDescribe: true, noIconSlot: true });
	await oldHost.flush();
	await oldHost.flush();
	assert.equal(oldHost.iconComponent, null);
	assert(buttonByText(oldHost.render(), "检查更新"), "旧宿主缺少 icon 槽时主面板仍正常渲染");
	page.cleanup();
	oldHost.cleanup();
});

test("client locale dictionaries drive visible UI and language switches re-render the panel", async () => {
	const page = mountStatus(undefined, { mountDescribe: true });
	await page.flush();
	await page.flush();
	assert.match(JSON.stringify(page.render()), /检查更新/);
	page.setLocale("en");
	await page.flush();
	const english = JSON.stringify(page.render());
	assert.match(english, /Check for updates/);
	assert.doesNotMatch(english, /检查更新/);
	assert.match(english, /Platform/);
	page.setLocale("zh");
	await page.flush();
	assert.match(JSON.stringify(page.render()), /检查更新/);
	page.cleanup();
});

test("window.open falls back to the fixed GitHub device page for non-GitHub verification URIs", async () => {
	const page = mountStatus(undefined, {
		handleFetch: async (url) => {
			if (url.endsWith("/auth-device/start")) return jsonResponse({
				ok: true, userCode: "ABCD-EFGH", verificationUri: "javascript:alert(1)", expiresIn: 900, intervalMs: 5000
			});
			return undefined;
		}
	});
	await page.flush();
	const authButton = authStatusButtonOf(page.render());
	assert(authButton);
	await authButton.props.onClick();
	await page.flush();
	const online = buttonWithText(page.render(), "在线认证");
	assert(online, "认证二级窗口包含在线认证选项");
	await online.props.onClick();
	await page.flush();
	const start = buttonByText(page.render(), "开始认证");
	await start.props.onClick();
	await page.flush();
	await page.flush();
	const openButton = buttonByText(page.render(), "打开授权页");
	assert(openButton);
	await openButton.props.onClick();
	assert.equal(page.opened.length, 1);
	assert.equal(page.opened[0].url, "https://github.com/login/device");
	page.cleanup();
});

test("/update request failures immediately reset the install state and disarm the guard", async () => {
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce" },
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		handleFetch: async (url) => {
			if (url.endsWith("/update")) throw new Error("connection lost");
			return undefined;
		}
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	await page.flush();
	const tree = JSON.stringify(page.render());
	assert.match(tree, /更新请求失败：connection lost/);
	assert.doesNotMatch(tree, /正在更新到 v/);
	assert.equal(page.storage.has("dsh-about-reload-watch"), false);
	page.cleanup();
});

test("an unconfirmed /update request times out after 90 seconds and releases the dialog", async () => {
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce" },
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		handleFetch: async (url) => {
			if (url.endsWith("/update")) return new Promise(() => {});
			return undefined;
		}
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	assert(page.storage.get("dsh-about-reload-watch"));
	await page.runTimeouts(90000);
	await page.flush();
	const tree = JSON.stringify(page.render());
	assert.match(tree, /未能确认后台更新任务，请重试/);
	assert.doesNotMatch(tree, /正在更新到 v/);
	assert.equal(page.storage.has("dsh-about-reload-watch"), false);
	page.cleanup();
});

test("device authorization expiry is enforced on the client even without a host response", async () => {
	const page = mountStatus(undefined, {
		handleFetch: async (url) => {
			if (url.endsWith("/auth-device/start")) return jsonResponse({
				ok: true, userCode: "ABCD-EFGH", verificationUri: "https://github.com/login/device",
				expiresIn: 1, intervalMs: 5000
			});
			if (url.endsWith("/auth-device/poll")) return jsonResponse({ ok: true, state: "authorization_pending" });
			return undefined;
		}
	});
	await page.flush();
	const authButton = authStatusButtonOf(page.render());
	assert(authButton);
	await authButton.props.onClick();
	await page.flush();
	const online = buttonWithText(page.render(), "在线认证");
	assert(online, "认证二级窗口包含在线认证选项");
	await online.props.onClick();
	await page.flush();
	const start = buttonByText(page.render(), "开始认证");
	await start.props.onClick();
	await page.flush();
	await page.flush();
	page.advance(2000);
	await page.runIntervals(3000);
	await page.flush();
	assert.match(JSON.stringify(page.render()), /授权码已过期（有效期 15 分钟），请重新认证/);
	assert.doesNotMatch(JSON.stringify(page.render()), /等待授权/);
	page.cleanup();
});

/* ───────────── 重启/刷新链路回归（attempt、看门狗、旧账本、多标签页） ───────────── */

test("a finalized restart with a leftover job marker is treated as complete, not manual restart", async () => {
	const page = mountStatus({
		ok: true, id: "job-done", kind: "dsh", target: "2.0.0", inProgress: false, stage: "installed",
		nonce: "new-nonce", uptimeMs: 5000, attempt: "attempt-done",
		result: { ok: true, restarting: false, hostNonce: "old-nonce", restartCompletedNonce: "new-nonce", out: "" }
	}, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "2.0.0", nonce: "new-nonce", uptimeMs: 5000 },
		ready: { ok: true, ready: true, reason: "ok", version: "2.0.0", nonce: "new-nonce", uptimeMs: 5000 },
		sessionStorage: new Map([["dsh-about-update-job", JSON.stringify({ id: "job-done", version: "2.0.0", attempt: "attempt-done" })]])
	});
	await page.flush();
	await page.flush();
	const text = JSON.stringify(page.render());
	assert.doesNotMatch(text, /安装成功，需要手动重启/, "账本已结账的完成态不得被误报成自动重启失败");
	assert.doesNotMatch(text, /正在自动重启/, "已经刷到新宿主后不得 replay 正在重启");
	assert.equal(page.storage.has("dsh-about-update-job"), false, "完成态应消费掉任务标记");
	assert.equal(page.reloads, 0);
	page.cleanup();
});

test("reopening About during handoff keeps the watchdog and still refreshes the old page", async () => {
	const describe = { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000, desktop: { managed: false } };
	let readyReply = { ok: true, ready: false, reason: "old-process", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000 };
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe,
		ready: () => readyReply,
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		updateResponse: { accepted: true, id: "job-remount", hostNonce: "old-nonce", version: "2.0.0" }
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	const watch = JSON.parse(page.storage.get("dsh-about-reload-watch"));
	assert(watch && watch.attempt, "安装时应写入带 attempt 的布防记录");
	assert.match(page.requests.find((entry) => entry.url.endsWith("/update")).init.body, /"attempt"/);
	// 关闭设置面板（组件卸载），模块级看门狗继续。
	page.cleanup();
	describe.version = "2.0.0";
	describe.nonce = "new-nonce";
	describe.uptimeMs = 1000;
	readyReply = { ok: true, ready: true, reason: "ok", version: "2.0.0", nonce: "new-nonce", uptimeMs: 1000 };
	page.set({
		ok: true, id: "job-remount", kind: "dsh", target: "2.0.0", inProgress: false, nonce: "new-nonce", uptimeMs: 5000,
		attempt: watch.attempt,
		result: { ok: true, restarting: false, hostNonce: "old-nonce", restartCompletedNonce: "new-nonce", out: "" }
	});
	page.advance(10000);
	// 重开「关于」：结果已经完成，但当前页面仍是旧宿主加载的，不能撤掉看门狗。
	page.remount();
	await page.flush();
	await page.flush();
	assert.equal(page.storage.has("dsh-about-reload-watch"), true, "重开关于页不得解除仍在等待刷新旧页面的看门狗");
	assert.doesNotMatch(JSON.stringify(page.render()), /安装成功，需要手动重启/);
	page.advance(1000);
	await page.runIntervals(1000, 2);
	await page.flush();
	assert.equal(page.reloads, 1, "旧页面最终应被看门狗刷新到新宿主");
	assert(page.requests.some((entry) => entry.url.includes("/ready") && entry.url.includes("attempt=")), "attempt 必须随 /ready 请求发送");
	page.cleanup();
});

test("idle /update-status polling after a DSH restart result does not disarm the watchdog", async () => {
	let readyReply = { ok: true, ready: false, reason: "old-process", version: "2.0.0", nonce: "old-nonce", uptimeMs: 5000 };
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000 },
		ready: () => readyReply,
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		updateResponse: { accepted: true, id: "job-idle", hostNonce: "old-nonce", version: "2.0.0" }
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	await page.flush();
	page.set({
		ok: true, id: "job-idle", kind: "dsh", target: "2.0.0", inProgress: false, stage: "installed",
		hostNonce: "old-nonce", nonce: "old-nonce",
		result: { ok: true, restarting: true, hostNonce: "old-nonce", out: "" }
	});
	await page.tick();
	await page.flush();
	assert.match(JSON.stringify(page.render()), /正在以新版本重新启动/);
	page.advance(16000);
	await page.tick();
	await page.flush();
	assert.equal(page.storage.has("dsh-about-reload-watch"), true, "空闲轮询不得解除重启看门狗");
	readyReply = { ok: true, ready: true, reason: "ok", version: "2.0.0", nonce: "new-nonce", uptimeMs: 1000 };
	page.advance(1000);
	await page.runIntervals(1000, 2);
	await page.flush();
	assert.equal(page.reloads, 1);
	page.cleanup();
});

test("a long install (>10min) with settings closed still survives and refreshes", async () => {
	let readyReply = { ok: true, ready: false, reason: "old-process", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000 };
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000 },
		ready: () => readyReply,
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		updateResponse: { accepted: true, id: "job-long", hostNonce: "old-nonce", version: "2.0.0" }
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	await page.flush();
	page.set({ ok: true, id: "job-long", kind: "dsh", target: "2.0.0", inProgress: true, stage: "installing", hostNonce: "old-nonce" });
	// 用户关闭设置面板，update-status 轮询停止，只剩模块级看门狗。
	page.cleanup();
	page.advance(10 * 60 * 1000 + 1000);
	await page.runIntervals(1000, 1);
	await page.flush();
	assert.equal(page.storage.has("dsh-about-reload-watch"), true, "安装阶段不能用 10 分钟重启预算提前超时");
	readyReply = { ok: true, ready: true, reason: "ok", version: "2.0.0", nonce: "new-nonce", uptimeMs: 1000 };
	page.advance(1000);
	await page.runIntervals(1000, 2);
	await page.flush();
	assert.equal(page.reloads, 1, "安装耗时超过 10 分钟但最终重启成功时仍应刷新");
	page.cleanup();
});

test("a live new process with the wrong version is reported instead of waiting 10 minutes", async () => {
	const readyReply = { ok: true, ready: false, reason: "version-mismatch", version: "1.0.0", nonce: "new-nonce", uptimeMs: 5000 };
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000 },
		ready: readyReply,
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		updateResponse: { accepted: true, id: "job-mismatch", hostNonce: "old-nonce", version: "2.0.0" }
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	await page.flush();
	page.set({
		ok: true, id: "job-mismatch", kind: "dsh", target: "2.0.0", inProgress: false, stage: "installed",
		hostNonce: "old-nonce", nonce: "old-nonce",
		result: { ok: true, restarting: true, hostNonce: "old-nonce", out: "" }
	});
	await page.tick();
	await page.flush();
	for (let index = 0; index < 6; index += 1) {
		page.advance(1000);
		await page.runIntervals(1000, 1);
		await page.flush();
	}
	const tree = JSON.stringify(page.render());
	assert.match(tree, /需要手动重启|自动重启未完成/, "版本明确不对时应转为失败提示");
	assert.match(tree, /不是目标版本|1\.0\.0|2\.0\.0/, "提示应带上实际/目标版本");
	assert.equal(page.reloads, 0);
	page.cleanup();
});

test("a stale restart-failed ledger for an older target is ignored by the client", async () => {
	let readyCalls = 0;
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000 },
		ready: () => {
			readyCalls += 1;
			if (readyCalls === 1) {
				return {
					ok: true, ready: false, reason: "restart-failed", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000,
					restart: { kind: "dsh", target: "1.9.9", attempt: "old-attempt", fromNonce: "old-nonce", phase: "failed", error: "old" },
					lastRestartError: "old"
				};
			}
			return { ok: true, ready: true, reason: "ok", version: "2.0.0", nonce: "new-nonce", uptimeMs: 1000 };
		},
		check: { ok: true, updateAvailable: true, current: "1.0.0", newest: "2.0.0", newestKind: "latest", source: "latest" },
		versions: { ok: true, versions: [{ version: "2.0.0", kind: "latest", onNpm: true, tags: ["latest"] }] },
		updateResponse: { accepted: true, id: "job-stale", hostNonce: "old-nonce", version: "2.0.0" }
	});
	await page.flush();
	await page.flush();
	await openPickerAndInstall(page);
	await page.flush();
	page.advance(2000);
	await page.runIntervals(1000, 1);
	await page.flush();
	assert.equal(page.reloads, 0, "旧目标账本不应终止本次尝试");
	assert.equal(page.storage.has("dsh-about-reload-watch"), true);
	page.advance(1000);
	await page.runIntervals(1000, 1);
	await page.flush();
	assert.equal(page.reloads, 1, "真正的本次就绪响应随后应触发刷新");
	page.cleanup();
});

test("an About tab that only observes another tab's update never arms or auto-refreshes", async () => {
	const page = mountStatus({ ok: true, inProgress: false, stage: "idle" }, {
		mountDescribe: true,
		describe: { ok: true, platform: "linux x64", version: "1.0.0", nonce: "old-nonce", uptimeMs: 5000 },
		ready: { ok: true, ready: true, reason: "ok", version: "2.0.0", nonce: "new-nonce", uptimeMs: 1000 }
	});
	await page.flush();
	await page.flush();
	page.set({ ok: true, id: "external-job", kind: "dsh", target: "2.0.0", inProgress: true, stage: "installing", hostNonce: "old-nonce" });
	page.advance(15000);
	await page.tick();
	await page.flush();
	assert.equal(page.storage.has("dsh-about-reload-watch"), false, "非发起标签页不得布防/自动刷新");
	assert.equal(page.storage.has("dsh-about-update-job"), false, "非发起标签页不得写任务标记");
	page.set({
		ok: true, id: "external-job", kind: "dsh", target: "2.0.0", inProgress: false, stage: "installed",
		nonce: "new-nonce", uptimeMs: 5000,
		result: { ok: true, restarting: false, hostNonce: "old-nonce", restartCompletedNonce: "new-nonce", out: "" }
	});
	page.advance(1500);
	await page.tick();
	await page.flush();
	assert.equal(page.reloads, 0);
	assert.match(JSON.stringify(page.render()), /重启完成/);
	assert.match(JSON.stringify(page.render()), /立即刷新/);
	assert.doesNotMatch(JSON.stringify(page.render()), /安装成功，需要手动重启/);
	page.cleanup();
});
