// dsh-about — 设置中心「关于」分区的浏览器半体。
//
// 注册一个 settings.section 分区（id: "about"，导航标签「关于」），
// 页面内容：DeepSeek 官方图标、产品名（页面右上角为作者署名与 GitHub 项目主页图标）、平台 / 当前版本 / 插件版本，
// 「检查更新」（npm latest+next 取新）+「一键更新」（npm install -g），
// 以及底部「版本更新记录」（官方 GitHub Releases，最多 10 个版本）：
// 每日首次打开自动拉取一次（内容与日期标记由宿主落盘到本地电脑），其余时间仅点「刷新」才拉取。
// 点插件版本号跳转到官方插件页面（Plugins → dsh-about）更新，不在本插件内自行安装。
// 版本与更新数据来自宿主半体的 /dsh-about 路由（见 ./index.js）。
window.__ModuleLoader__.load({
	id: "dsh-about",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");
		const { useState, useEffect, useRef } = React;
		const useLayoutEffect = React.useLayoutEffect || useEffect;
		/** 绑定到 Client locale 的翻译函数；apply() 中赋值为 ctx.locale.bind(NS)。
		 *  键使用中文源文案（可以带 {占位符}），英文等语言通过字典替换。 */
		let translate = (key) => key;
		let runtimeCtx = null;
		function L(key, params) { return translate(key, params); }
		const TRANSLATED_PROPS = ["title", "aria-label", "placeholder", "alt"];
		/** 所有 UI 都经这层 h()：静态子节点与常见可访问性属性自动过字典；
		 *  含动态值的文案由调用方显式使用 L(key, params)，避免拼接后无法命中字典。 */
		function translateChild(child) {
			if (typeof child === "string") return translate(child);
			if (Array.isArray(child)) return child.map(translateChild);
			return child;
		}
		const h = (type, props, ...children) => {
			let nextProps = props;
			if (props && typeof props === "object") {
				let copy = null;
				for (const name of TRANSLATED_PROPS) {
					if (typeof props[name] === "string") {
						const translated = translate(props[name]);
						if (translated !== props[name]) {
							if (copy === null) copy = { ...props };
							copy[name] = translated;
						}
					}
				}
				if (copy !== null) nextProps = copy;
			}
			if (children.length === 0) return React.createElement(type, nextProps);
			return React.createElement(type, nextProps, ...children.map(translateChild));
		};

		/** 极简订阅 store：图标槽在设置导航常驻，需要独立于 AboutSection 的生命周期更新红点。 */
		function createFlatStore(initial) {
			let value = initial;
			const listeners = new Set();
			return {
				getSnapshot: () => value,
				subscribe(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				set(next) {
					if (Object.is(next, value)) return;
					value = next;
					for (const listener of [...listeners]) {
						try { listener(); } catch { /* 单个订阅者异常不影响其它 */ }
					}
				}
			};
		}
		function useStoreValue(store) {
			const [value, setValue] = useState(() => store.getSnapshot());
			useEffect(() => {
				const update = () => setValue(store.getSnapshot());
				const unsubscribe = store.subscribe(update);
				update();
				return unsubscribe;
			}, [store]);
			return value;
		}
		function useLocaleRevision() {
			const [, setRevision] = useState(0);
			useEffect(() => {
				const locale = runtimeCtx && runtimeCtx.locale;
				if (!locale || typeof locale.subscribe !== "function") return undefined;
				return locale.subscribe(() => setRevision((value) => value + 1));
			}, []);
		}

		const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
		/** 带超时、res.ok 与 JSON 校验的请求入口。用于更新链路及新增/改动的请求。 */
		async function fetchJson(url, options = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
			const controller = typeof AbortController === "function" ? new AbortController() : null;
			const timer = controller !== null ? setTimeout(() => controller.abort(), timeoutMs) : null;
			try {
				const request = controller !== null ? { ...options, signal: controller.signal } : options;
				const response = await fetch(url, request);
				if (!response || response.ok !== true) {
					const error = new Error("HTTP " + (response && response.status !== undefined ? response.status : "error"));
					error.status = response ? response.status : undefined;
					throw error;
				}
				try {
					return await response.json();
				} catch {
					throw new Error("invalid JSON response");
				}
			} finally {
				if (timer !== null) clearTimeout(timer);
			}
		}
		function requestErrorMessage(error) {
			if (error && error.name === "AbortError") return L("请求超时，请重试");
			return String(error && error.message ? error.message : error);
		}

		/** 通用弹窗焦点圈定：打开后把焦点放进弹窗，Tab 只在弹窗内循环，关闭时把焦点
		 *  还给触发元素。Escape 关闭仍由各弹窗自己的处理器负责（需要感知 busy 状态）。 */
		function useFocusTrap(ref, open) {
			useEffect(() => {
				if (!open) return undefined;
				const dialog = ref.current;
				if (!dialog || typeof dialog.querySelectorAll !== "function") return undefined;
				const previous = document.activeElement;
				dialog.focus();
				const focusable = () => [...dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
					.filter((el) => !el.disabled && el.getClientRects().length > 0);
				const onKey = (e) => {
					if (e.key !== "Tab") return;
					const items = focusable();
					if (items.length === 0) {
						e.preventDefault();
						dialog.focus();
						return;
					}
					const first = items[0];
					const last = items[items.length - 1];
					if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
						e.preventDefault();
						last.focus();
					} else if (!e.shiftKey && document.activeElement === last) {
						e.preventDefault();
						first.focus();
					}
				};
				document.addEventListener("keydown", onKey);
				return () => {
					document.removeEventListener("keydown", onKey);
					if (previous?.isConnected) previous.focus();
				};
			}, [open]);
		}

		function elementRect(element) {
			try {
				if (!element || typeof element.getBoundingClientRect !== "function") return null;
				const rect = element.getBoundingClientRect();
				if (!rect || rect.width <= 0 || rect.height <= 0) return null;
				return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
			} catch {
				return null;
			}
		}

		function motionReduced() {
			try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; }
			catch { return false; }
		}

		function runWebAnimation(element, frames, options, animationRef) {
			if (!element || typeof element.animate !== "function" || motionReduced()) return Promise.resolve(false);
			try {
				animationRef.current?.cancel();
				const animation = element.animate(frames, options);
				animationRef.current = animation;
				return animation.finished
					.then(() => true)
					.catch(() => false)
					.finally(() => {
						if (animationRef.current === animation) animationRef.current = null;
					});
			} catch {
				return Promise.resolve(false);
			}
		}

		function rectTransform(rect, base) {
			const width = Math.max(1, base.width);
			const height = Math.max(1, base.height);
			return `translate(${rect.left - base.left}px, ${rect.top - base.top}px) scale(${rect.width / width}, ${rect.height / height})`;
		}

		function animateModalMorph(overlay, dialog, fromRect, opening, animations) {
			if (motionReduced()) return Promise.resolve(false);
			const base = elementRect(dialog);
			if (!overlay || !base || !fromRect) return Promise.resolve(false);
			const startRect = opening ? fromRect : base;
			const endRect = opening ? base : fromRect;
			const dialogMotion = runWebAnimation(dialog, [
				{ transformOrigin: "top left", transform: rectTransform(startRect, base), opacity: opening ? 0.55 : 1 },
				{ transformOrigin: "top left", transform: rectTransform(endRect, base), opacity: opening ? 1 : 0.3 }
			], { duration: opening ? 320 : 270, easing: "cubic-bezier(0.2, 0.75, 0.25, 1)", fill: "both" }, animations.dialog);
			const overlayMotion = runWebAnimation(overlay, [
				{ opacity: opening ? 0 : 1 },
				{ opacity: opening ? 1 : 0 }
			], { duration: opening ? 220 : 240, easing: "ease-out", fill: "both" }, animations.overlay);
			return Promise.all([dialogMotion, overlayMotion]);
		}

		/** 认证弹窗从窗口整体直接缩回认证状态标牌。 */
		function animateAuthDialogClose(overlay, dialog, statusButton, animations) {
			return animateModalMorph(overlay, dialog, elementRect(statusButton), false, animations);
		}

		const PLUGIN_ID = "dsh-about";
		const NS = "ui-about";
		const ENDPOINT = "/dsh-about";
		/** 宿主 /failure-history 的默认返回上限；界面需如实提示，不能说“全部”。 */
		const HISTORY_DISPLAY_LIMIT = 20;
		const RELEASE_PX_PER_MS = 3;
		/** 安装过程发生自动修复（npm 12 脚本拦截）时的提示文案。 */
		const SELF_HEALED_NOTE = "注：安装时自动修复了 npm 12 拦截原生依赖安装脚本的问题（已带官方 allow-scripts 白名单重装一次）。";
		/** 给用户看的「手动安装」命令里的 allow-scripts 白名单。
		 *  与宿主侧 lib/index.js 的 allowScriptsNames() 同口径（静态表部分）：
		 *  npm ≥ 12 需放行这些原生依赖的安装脚本，否则会被拦截、装完 dsh 打不开。
		 *  用官方机制而不是即将被移除的 --dangerously-allow-all-scripts。
		 *  ⚠️ 与 lib/index.js 的 DSHA_KNOWN_NATIVE_DEPS 保持同步。 */
		/** 本插件自身的版本查询接口（宿主半体：已装版本 / 安装形态 / npm 最新版本）。 */
		const PLUGIN_ENDPOINT = ENDPOINT + "/plugin";
		/** 本插件在 npm / GitHub 上的对外包名与仓库（自更新走的是这个包名）。 */
		const PLUGIN_PKG = "dsh-about";
		const PLUGIN_REPO = "https://github.com/YannZhou/dsh-about";
		/** 作者署名：与页面右上角的 GitHub 项目主页图标并排，装上本插件的人打开「关于」即可看到出处。 */
		const AUTHOR = "YannZhou";
		const AUTHOR_URL = "https://github.com/YannZhou";

		/* ───────────── 重启看门狗（客户端侧 · 模块作用域） ─────────────
		 *
		 * 两个实机 bug 的根因都在这里：
		 *  1) 更新装好后页面不自动刷新。原先「等新进程就绪 → location.reload()」的轮询
		 *     挂在 AboutSection 里（pollTimerRef），组件一卸载（关掉设置面板、切到别的
		 *     分区）就再没人刷新；唯一模块级的白屏守卫又只在页面**崩成空白**时才刷新，
		 *     页面健康时反而直接收摊 —— 于是最正常的场景永远不刷新。
		 *  2) 手动刷新后打开「关于」又弹“正在重启”，等几十秒再刷一次。因为「重启完成」
		 *     这个事实只存在浏览器 sessionStorage 里，服务端账本永远写着“正在重启”，
		 *     新页面会把整段流程 replay 一遍。
		 *
		 * 现在的分工：
		 *  · 宿主侧重启账本（lib/update-state.mjs）负责“结账”，是唯一真相；
		 *  · 本看门狗挂在模块作用域，**不依赖任何组件**：安装窗口内每 1s 问一次
		 *    /dsh-about/ready，确认「新版本已落盘 + 进程 nonce 已换 + 账本已结账」后
		 *    刷新当前页面，并立刻解除布防（只刷一次，绝不循环）。
		 *  · 刷新粒度就是**当前标签页**：location.reload() 只作用于本文档，本插件从不
		 *    使用 BroadcastChannel / storage 事件 / Service Worker，因此不会波及其它页面。
		 *  · 布防记录写在 sessionStorage（按标签页隔离）：只有发起更新的那个标签页会
		 *    自动刷新，其它标签页各管各的。
		 *  · 后台标签页的定时器会被浏览器节流，故额外监听 visibilitychange / focus，
		 *    切回前台立刻补探一次。
		 *  · 「本页已经是新进程发出来的 bundle」时只收摊、不再刷新：这是手动刷新后
		 *    不被重复刷新一次的关键判据（比较「页面年龄」与「进程运行时长」）。
		 */
		let restartWatch = null;
		/** 最近一次布防的结局（ready / failed）。解除布防后仍保留给 UI 读取，
		 *  否则「失败提示」会被紧随其后的收摊动作立刻抹掉。 */
		let watchOutcome = null;
		const watchListeners = new Set();
		/** 重启阶段（已确认新版本落盘/进入重启）的最长等待。 */
		const RESTART_WATCH_MS = 10 * 60 * 1000;
		/** 安装/预检阶段可能远长于 10 分钟（宿主任务支持 30 分钟以上）；
		 *  总预算只作为悬空布防的最终兜底，避免把长安装误判成重启超时。 */
		const INSTALL_WATCH_MS = 60 * 60 * 1000;
		const RESTART_WATCH_PROBE_MS = 1000;
		const RESTART_WATCH_STORAGE = "dsh-about-reload-watch";
		const RESTART_WATCH_MAX_RELOADS = 2;
		/** 一次更新尝试的客户端标识，用于把 /ready 的账本/失败结果绑定到本次尝试。 */
		function newAttemptId() {
			try {
				if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
			} catch { /* 非安全上下文可能没有 randomUUID */ }
			return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
		}
		/** 本页面的加载时刻。只用于算「本页已打开多久」这个**时长**，再和宿主下发的
		 *  uptimeMs（进程单调运行时长）比较。优先用 performance.now() 的单调时钟，
		 *  系统墙钟回拨/休眠唤醒不会让旧页面看起来“足够新”。
		 *    · 页面年龄 > 进程年龄  ⇒ 页面比进程还老，说明它由重启前的旧进程发出，需要刷新；
		 *    · 页面年龄 < 进程年龄  ⇒ 页面由新进程发出（用户已手动刷新，或我们刚刷过），不再刷。
		 *  这样只比时长、不比较两端的绝对时钟，浏览器与宿主时钟有漂移也不会误判。 */
		const PAGE_LOADED_PERF = typeof performance !== "undefined" && typeof performance.now === "function" && Number.isFinite(performance.now())
			? performance.now()
			: null;
		const PAGE_LOADED_AT = Date.now();
		function pageAgeMs() {
			return PAGE_LOADED_PERF !== null ? performance.now() - PAGE_LOADED_PERF : Date.now() - PAGE_LOADED_AT;
		}
		/** 判定「本页已经足够新」的容差：吸收一次请求的往返与几毫秒的计时误差。 */
		const FRESH_PAGE_TOLERANCE_MS = 500;
		function pageIsAlreadyFresh(uptimeMs) {
			if (typeof uptimeMs !== "number" || !Number.isFinite(uptimeMs) || uptimeMs < 0) return false;
			return pageAgeMs() <= uptimeMs + FRESH_PAGE_TOLERANCE_MS;
		}
		function pageIsBlank() {
			try {
				return typeof document !== "undefined" && document.body !== null
					&& document.body !== undefined && String(document.body.innerText ?? "").trim() === "";
			} catch {
				return false;
			}
		}

		function readStoredWatch() {
			try {
				if (typeof sessionStorage === "undefined") return null;
				const raw = sessionStorage.getItem(RESTART_WATCH_STORAGE);
				if (!raw) return null;
				const parsed = JSON.parse(raw);
				if (!parsed || typeof parsed !== "object") return null;
				if (typeof parsed.targetVersion !== "string" || parsed.targetVersion === "") return null;
				if (typeof parsed.armedAt !== "number") return null;
				const restartAt = typeof parsed.restartAt === "number" && Number.isFinite(parsed.restartAt) ? parsed.restartAt : null;
				const ageLimit = restartAt !== null ? RESTART_WATCH_MS : INSTALL_WATCH_MS;
				const ageBase = restartAt !== null ? restartAt : parsed.armedAt;
				if (Date.now() - ageBase > ageLimit) return null;
				return {
					kind: parsed.kind === "plugin" ? "plugin" : "dsh",
					targetVersion: parsed.targetVersion,
					fromNonce: typeof parsed.fromNonce === "string" && parsed.fromNonce !== "" ? parsed.fromNonce : null,
					attempt: typeof parsed.attempt === "string" && parsed.attempt !== "" ? parsed.attempt : null,
					armedAt: parsed.armedAt,
					restartAt,
					reloads: Number.isInteger(parsed.reloads) && parsed.reloads >= 0 ? parsed.reloads : 0,
					reloadedForNonce: typeof parsed.reloadedForNonce === "string" && parsed.reloadedForNonce !== "" ? parsed.reloadedForNonce : null
				};
			} catch {
				return null;
			}
		}
		function writeStoredWatch(meta) {
			try {
				if (typeof sessionStorage === "undefined") return;
				sessionStorage.setItem(RESTART_WATCH_STORAGE, JSON.stringify({
					kind: meta.kind, targetVersion: meta.targetVersion, fromNonce: meta.fromNonce,
					attempt: meta.attempt ?? null, armedAt: meta.armedAt, restartAt: meta.restartAt ?? null,
					reloads: meta.reloads, reloadedForNonce: meta.reloadedForNonce ?? null
				}));
			} catch {
				/* sessionStorage 不可用时仍可在当前页面内自救 */
			}
		}
		function clearStoredWatch() {
			try {
				if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(RESTART_WATCH_STORAGE);
			} catch { /* 忽略 */ }
		}
		function watchSnapshot() {
			// 结局优先：confirmRestart / failRestart 都是「先记结局再收摊」，
			// 若先读 restartWatch（此刻还活着、state 仍是 watching），UI 永远收不到结果。
			if (watchOutcome !== null) {
				return { state: watchOutcome.state, reason: watchOutcome.reason ?? null, detail: watchOutcome.detail, meta: watchOutcome.meta === null ? null : { ...watchOutcome.meta } };
			}
			if (restartWatch !== null) {
				return { state: restartWatch.state, reason: null, detail: restartWatch.detail, meta: { ...restartWatch.meta } };
			}
			return { state: "idle", reason: null, detail: null, meta: null };
		}
		function notifyWatch() {
			const snapshot = watchSnapshot();
			for (const listener of [...watchListeners]) {
				try { listener(snapshot); } catch { /* 订阅方异常不能影响看门狗 */ }
			}
		}
		/** UI 订阅看门狗状态：弹窗只负责显示，卸载时只取消订阅（看门狗继续跑）。 */
		function subscribeRestartWatch(listener) {
			if (typeof listener !== "function") return () => {};
			watchListeners.add(listener);
			try { listener(watchSnapshot()); } catch { /* 忽略 */ }
			return () => { watchListeners.delete(listener); };
		}
		function setWatchOutcome(state, detail, meta, reason) {
			watchOutcome = { state, reason: reason ?? null, detail: detail ?? null, meta: meta ? { ...meta } : null };
			notifyWatch();
		}
		function stopWatchRuntime() {
			if (restartWatch === null) return;
			const { timer, onError, onWake } = restartWatch;
			clearInterval(timer);
			if (typeof window !== "undefined") {
				window.removeEventListener("error", onError);
				window.removeEventListener("unhandledrejection", onError);
				window.removeEventListener("focus", onWake);
			}
			if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onWake);
			restartWatch = null;
		}
		/** 解除布防并删除持久化状态：任务成功/失败结束、插件卸载等确定性收尾。 */
		function disarmWhiteScreenGuard() {
			stopWatchRuntime();
			clearStoredWatch();
			watchOutcome = null;
			notifyWatch();
		}
		/** reload 前只停止当前页面的计时器，保留 sessionStorage：新页面据此收尾。 */
		function holdWhiteScreenGuardForReload() {
			stopWatchRuntime();
		}
		function guardProbeUrl(kind) {
			return kind === "plugin" ? PLUGIN_ENDPOINT : ENDPOINT + "/describe";
		}
		/** 旧宿主没有 /ready（升级后第一次更新就是这种情况）时的回退判定。 */
		function legacyConfirmed(info, meta) {
			if (!info || info.ok !== true) return false;
			const restarted = typeof info.nonce === "string" && info.nonce !== meta.fromNonce;
			return info.version === meta.targetVersion && restarted;
		}
		function legacyFailed(info) {
			return Boolean(info) && info.restartArmed === false
				&& typeof info.lastRestartError === "string" && info.lastRestartError !== "";
		}
		function confirmRestart(nonce, uptimeMs) {
			const watch = restartWatch;
			if (watch === null || watch.done || watch.reloading) return;
			const blank = pageIsBlank();
			const confirmedBlank = blank && watch.crashed;
			// 本页已经是新进程发出来的 bundle：用户可能刚手动刷新过，或我们上一轮已经刷过。
			// 页面有内容时只收摊、不再刷新；连续空白时继续走恢复流程，避免把白屏误判为新页面。
			if (pageIsAlreadyFresh(uptimeMs)) {
				if (blank && !confirmedBlank) return;
				if (!confirmedBlank) {
					disarmWhiteScreenGuard();
					return;
				}
			}
			// 拿不到 startedAt（旧宿主/异常响应）时退回「同一进程只刷一次」的兜底。
			if (!confirmedBlank && typeof nonce === "string" && nonce !== "" && watch.meta.reloadedForNonce === nonce) {
				if (blank) return;
				disarmWhiteScreenGuard();
				return;
			}
			if (watch.meta.reloads >= RESTART_WATCH_MAX_RELOADS) {
				const meta = { ...watch.meta };
				setWatchOutcome("failed", null, meta, "reload-limit");
				stopWatchRuntime();
				clearStoredWatch();
				return;
			}
			watch.meta.reloads += 1;
			watch.meta.reloadedForNonce = typeof nonce === "string" && nonce !== "" ? nonce : null;
			watch.reloading = true;
			watch.done = true;
			writeStoredWatch(watch.meta);
			setWatchOutcome("ready", null, watch.meta, "ready");
			holdWhiteScreenGuardForReload();
			if (typeof location !== "undefined" && typeof location.reload === "function") location.reload();
		}
		function failRestart(error) {
			const watch = restartWatch;
			if (watch === null || watch.done) return;
			watch.done = true;
			const meta = { ...watch.meta };
			setWatchOutcome("failed", typeof error === "string" && error !== "" ? error : null, meta, "restart-failed");
			stopWatchRuntime();
			clearStoredWatch();
		}
		/** 一旦观察到目标版本已落盘（旧进程仍可能在应答），当前尝试就进入重启阶段；
		 *  超时预算从此处起算，而不是从点“安装”起算。 */
		function markRestartPhase(watch) {
			if (watch === null || watch.done || watch.meta.restartAt !== null) return;
			watch.meta.restartAt = Date.now();
			writeStoredWatch(watch.meta);
		}
		/** 官方/兼容服务端返回的失败账本是否属于本次尝试；旧尝试的失败不能终止新一次重试。 */
		function failedLedgerBelongsToAttempt(data, meta) {
			const ledger = data && data.restart;
			if (!ledger || typeof ledger !== "object") return true;
			if (typeof ledger.kind === "string" && ledger.kind !== meta.kind) return false;
			if (typeof ledger.target === "string" && ledger.target !== meta.targetVersion) return false;
			if (meta.attempt !== null && typeof ledger.attempt === "string" && ledger.attempt !== meta.attempt) return false;
			return true;
		}
		/** 判断一条更新结果是否已经完成重启（而不是“装好了但没布防重启”）。
		 *  账本结账会把 result.restarting 归一为 false，因此不能只看这个布尔值。 */
		function restartCompletedFromPayload(data) {
			const result = data && data.result;
			if (!result || typeof result !== "object" || data.ok !== true) return false;
			const nonce = typeof data.nonce === "string" && data.nonce !== "" ? data.nonce : null;
			if (nonce !== null && typeof result.restartCompletedNonce === "string" && result.restartCompletedNonce === nonce) return true;
			if (nonce !== null && data.restart && typeof data.restart === "object"
				&& data.restart.phase === "done" && data.restart.bootNonce === nonce) return true;
			// 旧账本未结账但进程 nonce 已换：重启事实上已完成，按完成态收尾。
			if (result.restarting === true && typeof result.hostNonce === "string" && nonce !== null && result.hostNonce !== nonce) return true;
			return false;
		}
		async function probeRestartWatch() {
			const watch = restartWatch;
			if (watch === null || watch.done || watch.reloading || watch.probing) return;
			const meta = watch.meta;
			// 没有旧 nonce 就无法区分“旧宿主还在答”和“新进程已就绪”，绝不自动刷新。
			if (meta.fromNonce === null || meta.targetVersion === "") return;
			watch.probing = true;
			try {
				let data = null;
				let legacy = false;
				try {
					let readyUrl = ENDPOINT + "/ready?kind=" + encodeURIComponent(meta.kind)
						+ "&target=" + encodeURIComponent(meta.targetVersion)
						+ "&from=" + encodeURIComponent(meta.fromNonce);
					if (meta.attempt !== null) readyUrl += "&attempt=" + encodeURIComponent(meta.attempt);
					data = await fetchJson(
						readyUrl + "&_=" + Date.now(),
						{ cache: "no-store" }, 2500);
				} catch (error) {
					// 404 → 旧宿主没有 /ready，回退旧口径；其它错误（连接被拒）→ 宿主正在重启，继续等。
					if (error && error.status === 404) legacy = true;
					else return;
				}
				if (restartWatch !== watch || watch.done || watch.reloading) return;
				if (legacy) {
					let info = null;
					try { info = await fetchJson(guardProbeUrl(meta.kind), { cache: "no-store" }, 2500); }
					catch { return; }
					if (restartWatch !== watch || watch.done || watch.reloading) return;
					if (info && info.version === meta.targetVersion) markRestartPhase(watch);
					if (legacyConfirmed(info, meta)) { markRestartPhase(watch); confirmRestart(info.nonce, info.uptimeMs); return; }
					if (legacyFailed(info)) failRestart(info.lastRestartError);
					return;
				}
				if (!data || data.ok !== true) return;
				const observed = meta.kind === "plugin" ? data.pluginVersion : data.version;
				if (observed === meta.targetVersion) markRestartPhase(watch);
				if (data.ready === true) {
					markRestartPhase(watch);
					confirmRestart(data.nonce, data.uptimeMs);
					return;
				}
				if (data.reason === "restart-failed") {
					// 旧尝试的失败账本不应终止新一次重试。
					if (!failedLedgerBelongsToAttempt(data, meta)) return;
					failRestart(data.lastRestartError || (data.restart && data.restart.error) || null);
					return;
				}
				if (data.reason === "version-mismatch") {
					watch.versionMismatchStreak += 1;
					watch.notFinalizedStreak = 0;
					if (watch.versionMismatchStreak >= 5) {
						const label = meta.kind === "plugin" ? "插件版本" : "DSH 版本";
						failRestart(`新进程的${label}是 ${observed ?? "未知"}，不是目标版本 ${meta.targetVersion}`);
					}
					return;
				}
				if (data.reason === "not-finalized") {
					watch.versionMismatchStreak = 0;
					watch.notFinalizedStreak += 1;
					if (watch.notFinalizedStreak >= 30) {
						failRestart("新进程已启动，但重启账本未能结账；请手动重启 dsh 或刷新页面。");
					}
					return;
				}
				watch.versionMismatchStreak = 0;
				watch.notFinalizedStreak = 0;
			} finally {
				watch.probing = false;
			}
		}
		function startWatchRuntime(meta, restored) {
			const watch = {
				meta, state: "watching", detail: null,
				done: false, reloading: false, probing: false,
				versionMismatchStreak: 0, notFinalizedStreak: 0,
				crashed: false, suspect: false, emptyStreak: 0,
				timer: null, onError: null, onWake: null
			};
			const onError = () => { watch.suspect = true; };
			watch.onError = onError;
			// 后台标签页定时器会被节流（Chrome 隐藏 5 分钟后约 1 次/分钟），
			// 切回前台/窗口获得焦点时立刻补探一次，把“后台也尽量刷”落到实处。
			const onWake = () => {
				if (watch.done || watch.reloading || watch.probing) return;
				if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
				void probeRestartWatch();
			};
			watch.onWake = onWake;
			if (typeof window !== "undefined") {
				window.addEventListener("error", onError);
				window.addEventListener("unhandledrejection", onError);
				window.addEventListener("focus", onWake);
			}
			if (typeof document !== "undefined") document.addEventListener("visibilitychange", onWake);
			watch.timer = setInterval(() => {
				if (watch.done || watch.reloading) return;
				// 空白检测：保留原白屏自救能力（页面被就地替换的 bundle 打崩时仍能恢复）。
				if (typeof document !== "undefined" && document.body) {
					if (document.body.innerText.trim().length === 0) {
						watch.emptyStreak += 1;
						if (watch.emptyStreak >= 2 || (watch.suspect && watch.emptyStreak >= 1)) watch.crashed = true;
					} else {
						watch.emptyStreak = 0;
						watch.crashed = false;
						watch.suspect = false;
					}
				}
				const expired = watch.meta.restartAt !== null
					? Date.now() - watch.meta.restartAt > RESTART_WATCH_MS
					: Date.now() - watch.meta.armedAt > INSTALL_WATCH_MS;
				if (expired) {
					const metaCopy = { ...watch.meta };
					setWatchOutcome("failed", null, metaCopy, "timeout");
					stopWatchRuntime();
					clearStoredWatch();
					return;
				}
				void probeRestartWatch();
			}, RESTART_WATCH_PROBE_MS);
			restartWatch = watch;
			if (!restored) writeStoredWatch(meta);
			notifyWatch();
		}
		/** 在更新/插件自更新开始时布防。targetVersion 与 fromNonce 齐备才自动刷新。 */
		function armWhiteScreenGuard(options = {}) {
			if (typeof window === "undefined") return;
			const targetVersion = typeof options.targetVersion === "string" ? options.targetVersion : "";
			const fromNonce = typeof options.fromNonce === "string" && options.fromNonce !== "" ? options.fromNonce : null;
			const kind = options.kind === "plugin" ? "plugin" : "dsh";
			const attempt = typeof options.attempt === "string" && options.attempt !== "" ? options.attempt : null;
			const restarting = options.restarting === true;
			if (restartWatch !== null) {
				const meta = restartWatch.meta;
				const attemptConflict = attempt !== null && meta.attempt !== null && meta.attempt !== attempt;
				if ((targetVersion !== "" && targetVersion !== meta.targetVersion) || attemptConflict || kind !== meta.kind) {
					disarmWhiteScreenGuard();
				} else {
					if (targetVersion !== "") meta.targetVersion = targetVersion;
					if (fromNonce !== null) meta.fromNonce = fromNonce;
					if (attempt !== null) meta.attempt = attempt;
					meta.kind = kind;
					if (restarting && (meta.restartAt === null || meta.restartAt === undefined)) meta.restartAt = Date.now();
					writeStoredWatch(meta);
					return;
				}
			}
			// 已有持久化状态（例如刚 reload 后的新页面）且参数一致时沿用，不重置 armedAt/reloads。
			const stored = readStoredWatch();
			if (stored !== null && stored.targetVersion === targetVersion && stored.kind === kind
				&& (attempt === null || stored.attempt === null || stored.attempt === attempt)
				&& (fromNonce === null || stored.fromNonce === fromNonce)) {
				if (fromNonce !== null) stored.fromNonce = fromNonce;
				if (attempt !== null) stored.attempt = attempt;
				if (restarting && stored.restartAt === null) stored.restartAt = Date.now();
				writeStoredWatch(stored);
				watchOutcome = null;
				startWatchRuntime(stored, true);
				return;
			}
			if (targetVersion === "") return;
			watchOutcome = null;
			startWatchRuntime({
				kind, targetVersion, fromNonce, attempt, armedAt: Date.now(),
				restartAt: restarting ? Date.now() : null, reloads: 0, reloadedForNonce: null
			}, false);
		}
		function restoreWhiteScreenGuard() {
			if (restartWatch !== null) return;
			const meta = readStoredWatch();
			if (meta === null) return;
			startWatchRuntime(meta, true);
		}
		/** 版本记录的内容缓存与「当日已尝试」标记不再存浏览器 localStorage，
		 * 而是由宿主半体落到本地磁盘（$DSH_HOME/dsh-about/releases-cache.json）。
		 * 浏览器侧只负责请求 /dsh-about/releases 并渲染结果。 */

		/* ───────────── 官方 DeepSeek 标识（与前端 favicon.svg 同款路径） ───────────── */
		const LOGO_PATH =
			"M48.8354 10.0479C48.3232 9.79199 48.1025 10.2798 47.8032 10.5278C47.7007 10.6079 47.6143 10.7119 47.5273 10.8076C46.7793 11.624 45.9048 12.1597 44.7622 12.0957C43.0923 12 41.666 12.5356 40.4058 13.8398C40.1377 12.2319 39.2476 11.272 37.8926 10.6558C37.1836 10.3359 36.4668 10.0156 35.9702 9.31982C35.6235 8.82373 35.5293 8.27197 35.356 7.72754C35.2456 7.3999 35.1353 7.06396 34.7651 7.00781C34.3633 6.94385 34.2056 7.2876 34.0479 7.57568C33.418 8.75195 33.1733 10.0479 33.1973 11.3599C33.2524 14.312 34.4736 16.6641 36.8999 18.3359C37.1758 18.5278 37.2466 18.7197 37.1597 19C36.9946 19.5757 36.7974 20.1357 36.624 20.7119C36.5137 21.0801 36.3486 21.1597 35.9624 21C34.6309 20.4321 33.481 19.5918 32.4644 18.5757C30.7393 16.8721 29.1792 14.9917 27.2334 13.52C26.7764 13.1758 26.3193 12.856 25.8467 12.5518C23.8618 10.584 26.1069 8.96777 26.627 8.77588C27.1704 8.57568 26.8159 7.8877 25.0591 7.896C23.3022 7.90381 21.6953 8.50391 19.647 9.30371C19.3477 9.42383 19.0322 9.51172 18.7095 9.58398C16.8501 9.22363 14.9199 9.14355 12.9033 9.37598C9.10596 9.80762 6.07275 11.6396 3.84326 14.7681C1.16455 18.5278 0.53418 22.7998 1.30664 27.2559C2.11768 31.9521 4.46582 35.8398 8.07373 38.8799C11.8159 42.0322 16.1255 43.5762 21.041 43.2803C24.0269 43.104 27.3516 42.6963 31.1016 39.4561C32.0469 39.936 33.0396 40.1279 34.686 40.272C35.9546 40.3921 37.1758 40.208 38.1211 40.0078C39.6021 39.688 39.4995 38.2881 38.9639 38.0322C34.623 35.9678 35.5762 36.8081 34.71 36.1279C36.9155 33.4639 40.2402 30.6958 41.54 21.728C41.6426 21.0161 41.5557 20.5679 41.54 19.9917C41.5322 19.6396 41.6108 19.5039 42.0049 19.4639C43.0923 19.3359 44.1479 19.0317 45.1167 18.4878C47.9292 16.9199 49.064 14.3438 49.3315 11.2559C49.3711 10.7837 49.3237 10.2959 48.8354 10.0479ZM24.3262 37.8398C20.1196 34.4639 18.0791 33.3521 17.2358 33.3999C16.4482 33.4482 16.5898 34.3682 16.7632 34.9678C16.9443 35.5601 17.1812 35.9683 17.5117 36.4878C17.7402 36.832 17.8979 37.3442 17.2832 37.728C15.9282 38.584 13.5728 37.4399 13.4624 37.3838C10.7207 35.7358 8.42822 33.5601 6.81348 30.584C5.25342 27.7197 4.34766 24.6479 4.19775 21.3677C4.1582 20.5757 4.38672 20.2959 5.15869 20.1519C6.17529 19.96 7.22314 19.9199 8.23926 20.0718C12.5327 20.7119 16.1885 22.6719 19.2529 25.7759C21.002 27.5439 22.3252 29.6558 23.6885 31.7202C25.1377 33.9121 26.6978 36 28.6831 37.7119C29.3843 38.312 29.9434 38.7681 30.479 39.104C28.8643 39.2881 26.1699 39.3281 24.3262 37.8398ZM26.3433 24.6001C26.3433 24.248 26.6191 23.9678 26.9658 23.9678C27.0444 23.9678 27.1152 23.9839 27.1782 24.0078C27.2651 24.04 27.3438 24.0879 27.4067 24.1602C27.5171 24.272 27.5801 24.4321 27.5801 24.6001C27.5801 24.9521 27.3042 25.2319 26.9575 25.2319C26.6108 25.2319 26.3433 24.9521 26.3433 24.6001ZM32.6064 27.8799C32.2046 28.0479 31.8027 28.1919 31.4165 28.208C30.8179 28.2397 30.1641 27.9922 29.8096 27.688C29.2583 27.2158 28.8643 26.9521 28.6987 26.1279C28.6279 25.7759 28.6675 25.2319 28.7305 24.9199C28.8721 24.248 28.7144 23.8159 28.2495 23.4238C27.8716 23.104 27.3911 23.0161 26.8633 23.0161C26.666 23.0161 26.4849 22.9277 26.3511 22.856C26.1304 22.7441 25.9492 22.4639 26.1226 22.1201C26.1777 22.0078 26.4458 21.7358 26.5088 21.688C27.2256 21.272 28.0527 21.4077 28.8169 21.7197C29.5259 22.0161 30.0615 22.5601 30.834 23.3281C31.6216 24.2559 31.7632 24.5117 32.2124 25.208C32.5669 25.752 32.8901 26.312 33.1104 26.9521C33.2446 27.3521 33.0713 27.6802 32.6064 27.8799Z";

		/* GitHub 官方 mark（simple-icons，24×24，fill 用 currentColor）：页面右上角的项目主页入口。 */
		const GITHUB_PATH = "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12";

		/* ───────────── 样式（主题中立，跟随宿主主题规则） ───────────── */
		const CSS = `
.dsh-about { --dsh-about-gap: 10px; display: flex; flex-direction: column; gap: var(--dsh-about-gap); padding: 2px 2px 12px; font-family: inherit; color: var(--dsw-alias-label-primary, #1f1f1f); }
.dsh-about * { box-sizing: border-box; }
.dsh-about-hero { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; }
.dsh-about-hero-main { display: flex; align-items: center; gap: 14px; min-width: 0; }
.dsh-about-hero-actions { flex: none; display: flex; align-items: center; gap: 10px; }
.dsh-about-author { font-size: 13px; line-height: 20px; white-space: nowrap; color: var(--dsw-alias-label-secondary, #57606a); text-decoration: none; transition: color 0.15s ease; }
.dsh-about-author:hover { color: var(--dsw-alias-label-primary, #1f1f1f); text-decoration: underline; }
.dsh-about-author:focus-visible { outline: 2px solid var(--dsw-static-blue-400, #0a66c2); outline-offset: 2px; border-radius: 4px; }
.dsh-about-gh { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border-radius: 8px; border: 1px solid rgba(128, 128, 128, 0.3); background: rgba(128, 128, 128, 0.06); color: var(--dsw-alias-label-secondary, #57606a); text-decoration: none; transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease; }
.dsh-about-gh:hover { background: rgba(128, 128, 128, 0.16); border-color: rgba(128, 128, 128, 0.45); color: var(--dsw-alias-label-primary, #1f1f1f); }
.dsh-about-gh:focus-visible { outline: 2px solid var(--dsw-static-blue-400, #0a66c2); outline-offset: 2px; }
.dsh-about-gh-icon { display: block; width: 17px; height: 17px; fill: currentColor; }
.dsh-about-logo { width: 52px; height: 52px; flex: none; color: currentColor; }
.dsh-about-logo path { fill: currentColor; }
.dsh-about-name { font-size: 18px; font-weight: 700; line-height: 1.3; }
.dsh-about-sub { font-size: 13px; color: var(--dsw-alias-label-tertiary, #7a7a7a); margin-top: 3px; }
.dsh-about-rows { margin: 0; display: flex; flex-direction: column; }
.dsh-about-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 7px 0; border-bottom: 1px solid rgba(128, 128, 128, 0.22); font-size: 13.5px; }
.dsh-about-row:last-child { border-bottom: none; }
.dsh-about-row dt { color: var(--dsw-alias-label-tertiary, #7a7a7a); }
.dsh-about-row dd { margin: 0; font-variant-numeric: tabular-nums; text-align: right; overflow-wrap: anywhere; }
.dsh-about-row a { color: var(--dsw-static-blue-400, #0a66c2); text-decoration: none; }
/* 版本信息最后一行与「更新源」分区相邻时抵扣容器的 10px 间距：
 * 否则两段之间的空档会比上方行距大出一截。 */
.dsh-about-rows + .dsh-about-source { margin-top: calc(-1 * var(--dsh-about-gap)); }
.dsh-about-update { display: flex; flex-direction: column; gap: 8px; padding-top: 0; }
.dsh-about-update-line { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
/* 报错历史：标题并入「检查更新」行末的感叹号，记录直接平铺在该行下方供选择 */
.dsh-about-history { display: flex; flex-direction: column; gap: 6px; }
.dsh-about-history-panel { display: flex; flex-direction: column; gap: 6px; max-height: 280px; overflow: auto; overscroll-behavior: contain; border: 1px solid rgba(128, 128, 128, 0.24); border-radius: 8px; padding: 6px; background: rgba(128, 128, 128, 0.04); }
.dsh-about-history-item { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 7px 9px; border-radius: 6px; background: rgba(128, 128, 128, 0.06); }
/* 已覆盖的旧记录只出现在悬停预览/二级菜单里，发灰提示它们在磁盘保留但无需再处理 */
.dsh-about-history-item-old { opacity: 0.7; }

.dsh-about-history-main { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.dsh-about-history-title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12.5px; font-weight: 600; }
.dsh-about-history-badge { font-size: 11px; padding: 0 6px; border-radius: 999px; background: rgba(207, 34, 46, 0.12); color: var(--dsw-alias-state-error-primary, #cf222e); font-weight: 600; }
.dsh-about-history-summary { font-size: 12px; line-height: 1.45; color: var(--dsw-alias-label-secondary, #57606a); word-break: break-all; }
.dsh-about-history-meta { font-size: 11px; color: var(--dsw-alias-label-tertiary, #7a7a7a); }
.dsh-about-history-actions { display: inline-flex; gap: 6px; flex: none; }
.dsh-about-history-actions .dsh-about-btn { padding: 3px 9px; font-size: 12px; }
/* 「检查更新」右侧的感叹号：悬停预览全部报错，点击打开可滚动的报错历史二级菜单 */
.dsh-about-bang { position: relative; display: inline-flex; align-items: center; flex: none; }
.dsh-about-bang-btn { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border-radius: 50%; border: 1px solid rgba(154, 103, 0, 0.45); background: rgba(154, 103, 0, 0.14); color: var(--dsw-alias-state-warn-primary, #9a6700); font: inherit; font-size: 14px; font-weight: 700; line-height: 1; cursor: pointer; transition: background 0.15s ease, border-color 0.15s ease; }
.dsh-about-bang-btn:hover { background: rgba(154, 103, 0, 0.26); border-color: var(--dsw-alias-state-warn-primary, #9a6700); }
.dsh-about-bang-btn:focus-visible { background: rgba(154, 103, 0, 0.26); border-color: var(--dsw-alias-state-warn-primary, #9a6700); outline: 2px solid var(--dsw-static-blue-400, #0a66c2); outline-offset: 2px; }
/* 没有待处理报错时仍保留入口，但退成中性色；历史记录依旧可查 */
.dsh-about-bang-btn-idle { border-color: rgba(128, 128, 128, 0.34); background: rgba(128, 128, 128, 0.08); color: var(--dsw-alias-label-tertiary, #7a7a7a); }
/* 宽度按视口留出左侧内容区，避免在窄屏/移动布局下被设置面板右边缘裁掉 */
.dsh-about-bang-menu { display: none; position: absolute; top: calc(100% + 8px); left: 0; z-index: 1000; flex-direction: column; gap: 6px; width: min(380px, calc(100vw - 140px)); max-height: 300px; padding: 8px; border: 1px solid rgba(128, 128, 128, 0.28); border-radius: 8px; background: var(--dsw-alias-bg-layer-3, Canvas); color: var(--dsw-alias-label-primary, CanvasText); box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18); animation: dsh-about-bang-in 0.14s ease-out; }
/* 悬停预览只跟随鼠标；键盘用户走点击打开的二级菜单，避免关闭弹窗后焦点回落又自动弹开预览 */
.dsh-about-bang:hover .dsh-about-bang-menu { display: flex; }
/* 菜单与感叹号之间留 8px，用透明伪元素搭桥，鼠标移进菜单时不会中途收起 */
.dsh-about-bang-menu::before { content: ""; position: absolute; left: 0; right: 0; top: -8px; height: 8px; }
/* 向上翻转时桥接在菜单下沿，仍然覆盖菜单与感叹号之间的缝隙 */
.dsh-about-bang-menu-up::before { top: auto; bottom: -8px; }
@keyframes dsh-about-bang-in { from { opacity: 0; transform: translateY(-3px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .dsh-about-bang-menu { animation: none; } }
.dsh-about-bang-modal-open .dsh-about-bang-menu { display: none !important; }
.dsh-about-bang-head { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
.dsh-about-bang-title { font-size: 12.5px; font-weight: 700; }
.dsh-about-bang-list { display: flex; flex-direction: column; gap: 4px; max-height: 220px; overflow: auto; overscroll-behavior: contain; }
.dsh-about-bang-item { display: flex; flex-direction: column; gap: 2px; width: 100%; padding: 6px 8px; border: none; border-radius: 6px; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.dsh-about-bang-item:hover { background: rgba(128, 128, 128, 0.1); }
.dsh-about-bang-item-old { opacity: 0.7; }
.dsh-about-bang-item-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12.5px; font-weight: 600; }
.dsh-about-bang-item-time { font-size: 11px; font-weight: 400; color: var(--dsw-alias-label-tertiary, #7a7a7a); }
.dsh-about-bang-item-summary { overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1; font-size: 12px; line-height: 1.4; color: var(--dsw-alias-label-secondary, #57606a); word-break: break-all; }
.dsh-about-bang-empty { padding: 8px; font-size: 12px; color: var(--dsw-alias-label-tertiary, #7a7a7a); }
.dsh-about-history-dialog-list { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 6px; max-height: 54vh; overflow: auto; overscroll-behavior: contain; padding-right: 2px; }
.dsh-about-btn { font-family: inherit; font-size: 13.5px; padding: 7px 14px; border-radius: 6px; cursor: pointer; border: 1px solid rgba(128, 128, 128, 0.4); background: var(--dsw-alias-bg-layer-2, #f5f5f5); color: var(--dsw-alias-label-primary, #1f1f1f); }
.dsh-about-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-3, #ffffff); }
.dsh-about-btn:disabled { opacity: 0.55; cursor: default; }
.dsh-about-btn-primary { background: var(--dsw-static-blue-400, #0a66c2); color: #ffffff; border-color: transparent; }
.dsh-about-btn-primary:hover:not(:disabled) { background: #0958b0; }
.dsh-about-status { font-size: 13px; display: inline-flex; align-items: center; gap: 6px; }
.dsh-about-status-ok { color: var(--dsw-alias-state-success-primary, #1a7f37); }
.dsh-about-status-warn { color: var(--dsw-alias-state-warn-primary, #9a6700); }
.dsh-about-compat-line { display: flex; flex-direction: column; gap: 8px; width: 100%; margin-top: 2px; }
.dsh-about-compat-summary { position: relative; display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-about-compat-toggle { background: none; border: none; padding: 0; color: var(--dsw-static-blue-400, #0a66c2); cursor: pointer; text-decoration: underline; font-size: 13px; font-family: inherit; }
.dsh-about-compat-toggle:hover { opacity: 0.85; }
.dsh-about-compat-icon-wrap { display: inline-flex; align-items: center; justify-content: center; cursor: help; }
.dsh-about-compat-icon-wrap:focus-visible { outline: 2px solid var(--dsw-static-blue-400, #0a66c2); outline-offset: 3px; border-radius: 50%; }
.dsh-about-compat-icon { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-state-warn-primary, #9a6700); color: #ffffff; font-size: 11px; font-weight: 700; line-height: 1; user-select: none; }
.dsh-about-compat-menu { display: none; position: absolute; left: 0; bottom: calc(100% + 8px); width: max-content; max-width: min(320px, 100%); padding: 8px 12px; background: var(--dsw-alias-bg-layer-3, #ffffff); color: var(--dsw-alias-label-primary, #1f1f1f); border: 1px solid rgba(128, 128, 128, 0.28); border-radius: 8px; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.16); font-size: 12px; font-weight: normal; line-height: 1.5; z-index: 1000; pointer-events: none; white-space: normal; }
.dsh-about-compat-icon-wrap:hover .dsh-about-compat-menu,
.dsh-about-compat-icon-wrap:focus-within .dsh-about-compat-menu { display: block; }
.dsh-about-compat-details { padding: 10px 14px; background: rgba(154, 103, 0, 0.06); border: 1px solid rgba(154, 103, 0, 0.22); border-radius: 8px; font-size: 12.5px; line-height: 1.6; color: var(--dsw-alias-label-primary, #1f1f1f); }
.dsh-about-compat-list { margin: 0; padding-left: 18px; }
.dsh-about-compat-item { margin: 4px 0; word-break: break-all; }
.dsh-about-compat-item strong { color: var(--dsw-alias-state-warn-primary, #9a6700); }
.dsh-about-status-err { color: var(--dsw-alias-state-error-primary, #cf222e); }
.dsh-about-muted { color: var(--dsw-alias-label-tertiary, #7a7a7a); font-size: 12.5px; line-height: 1.6; }
.dsh-about-tail { margin: 0; max-height: 140px; overflow: auto; white-space: pre-wrap; word-break: break-all; font-size: 11.5px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: rgba(128, 128, 128, 0.1); border-radius: 6px; padding: 8px 10px; color: var(--dsw-alias-label-primary, #1f1f1f); }
.dsh-about-releases { margin-top: 0; border-top: 1px solid rgba(128, 128, 128, 0.22); padding-top: 8px; }
.dsh-about-releases-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
.dsh-about-releases-title { font-size: 14.5px; font-weight: 700; }
.dsh-about-refresh { margin-left: auto; padding: 3px 12px; font-size: 12px; border-radius: 6px; }
.dsh-about-release { border: 1px solid rgba(128, 128, 128, 0.24); border-radius: 8px; padding: 10px 12px 8px; margin-bottom: 10px; }
.dsh-about-release-head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.dsh-about-release-ver { font-weight: 700; font-size: 14px; }
.dsh-about-release-badge { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: rgba(10, 102, 194, 0.1); color: var(--dsw-static-blue-400, #0a66c2); }
.dsh-about-release-hot { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: rgba(26, 127, 55, 0.12); color: var(--dsw-alias-state-success-primary, #1a7f37); font-weight: 600; }
.dsh-about-release-badge-unsynced { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: rgba(154, 103, 0, 0.14); color: var(--dsw-alias-state-warn-primary, #9a6700); }
.dsh-about-badge-alpha { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: rgba(207, 34, 46, 0.12); color: #cf222e; font-weight: 600; }
.dsh-about-badge-beta { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: rgba(154, 103, 0, 0.14); color: var(--dsw-alias-state-warn-primary, #9a6700); font-weight: 600; }
.dsh-about-prerelease-warn { font-size: 12.5px; line-height: 1.6; display: flex; gap: 6px; padding: 7px 10px; border-radius: 6px; background: rgba(207, 34, 46, 0.08); border: 1px solid rgba(207, 34, 46, 0.28); color: #cf222e; }
.dsh-about-prerelease-warn-beta { background: rgba(154, 103, 0, 0.08); border-color: rgba(154, 103, 0, 0.32); color: var(--dsw-alias-state-warn-primary, #9a6700); }
.dsh-about-release-h { font-size: 13px; margin: 8px 0 4px; }
.dsh-about-release ul { margin: 4px 0; padding-left: 18px; }
.dsh-about-release li, .dsh-about-release p { font-size: 12.5px; line-height: 1.6; margin: 3px 0; }
.dsh-about-release-head { cursor: pointer; user-select: none; -webkit-user-select: none; }
.dsh-about-release-head:hover { opacity: 0.85; }
.dsh-about-release-toggle { margin-left: auto; flex: none; width: 24px; height: 24px; display: inline-flex; align-items: center; justify-content: center; border-radius: 50%; background: rgba(10, 102, 194, 0.1); color: var(--dsw-static-blue-400, #0a66c2); transition: background 0.15s ease; }
.dsh-about-release-toggle:hover { background: rgba(10, 102, 194, 0.22); }
.dsh-about-release-arrow { display: inline-block; width: 0; height: 0; border-left: 6px solid transparent; border-right: 6px solid transparent; border-top: 8px solid currentColor; transition: transform 0.18s ease; }
.dsh-about-release-arrow-open { transform: rotate(180deg); }
.dsh-about-release-body { height: 0; overflow: hidden; }
@media (prefers-reduced-motion: reduce) {
	.dsh-about-release-body { transition: none; }
}
.dsh-about-overlay { position: fixed; inset: 0; z-index: 99998; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, 0.35); padding: 24px; animation: dsh-about-overlay-in 0.16s ease-out both; }
.dsh-about-overlay-morph { animation: none; }
.dsh-about-dialog { width: min(480px, 94vw); max-height: 84vh; overflow: auto; overscroll-behavior: contain; display: flex; flex-direction: column; gap: 14px; background: var(--dsw-alias-bg-layer-3, Canvas); color: var(--dsw-alias-label-primary, CanvasText); border: 1px solid rgba(128, 128, 128, 0.35); border-radius: 12px; padding: 20px 22px; box-shadow: 0 12px 40px rgba(0, 0, 0, 0.25); animation: dsh-about-dialog-in 0.2s cubic-bezier(0.2, 0.75, 0.25, 1) both; }
.dsh-about-dialog-morph { animation: none; transform-origin: top left; }
.dsh-about-dialog-morph > * { animation: dsh-about-dialog-content-in 0.2s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-about-dialog-morph > :nth-child(2) { animation-delay: 24ms; }
.dsh-about-dialog-morph > :nth-child(3) { animation-delay: 48ms; }
.dsh-about-dialog-morph > :nth-child(4) { animation-delay: 72ms; }
.dsh-about-dialog-morph > :nth-child(5) { animation-delay: 96ms; }
.dsh-about-dialog-morph > :nth-child(6) { animation-delay: 120ms; }
.dsh-about-dialog-closing > * { animation: dsh-about-dialog-content-out 0.12s ease-in both; animation-delay: 0ms; }
@keyframes dsh-about-dialog-content-in { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: translateY(0); } }
@keyframes dsh-about-dialog-content-out { from { opacity: 1; transform: translateY(0); } to { opacity: 0; transform: translateY(-3px); } }
@media (prefers-reduced-motion: reduce) { .dsh-about-dialog-morph > *, .dsh-about-dialog-closing > * { animation: none; } }
.dsh-about-auth-dialog { background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2, Canvas)); }
@keyframes dsh-about-overlay-in { from { background: rgba(0, 0, 0, 0); } to { background: rgba(0, 0, 0, 0.35); } }
@keyframes dsh-about-dialog-in { from { opacity: 0; transform: translateY(8px) scale(0.985); } to { opacity: 1; transform: translateY(0) scale(1); } }
@media (prefers-reduced-motion: reduce) {
	.dsh-about-overlay, .dsh-about-dialog { animation: none; }
}
.dsh-about-dialog-title { font-size: 15.5px; font-weight: 700; line-height: 1.35; margin: 0; }
.dsh-about-dialog-hints { display: flex; flex-direction: column; gap: 6px; }
.dsh-about-versions { display: flex; flex-direction: column; gap: 8px; overflow: auto; padding: 2px 0 4px; }
.dsh-about-version { display: flex; align-items: center; gap: 10px; padding: 11px 14px; border: 1px solid rgba(128, 128, 128, 0.28); border-radius: 8px; cursor: pointer; font-size: 13.5px; line-height: 1.4; flex-wrap: wrap; }
/* 版本号与角标不参与压缩：否则「当前 Node 不满足」的长提示会把版本号挤成两行、
 * 角标压成竖排（实机 480px 弹窗下复现）。提示改为独占一行，长文本自然换行。 */
/* 版本号与角标不参与压缩；Node 兼容提示除外（它必须独占一行，见
 * .dsh-about-node-warn。这里若写成 .dsh-about-version > span 会因特异性
 * 高于该类名而覆盖 flex: 1 1 100%，2.0.5 的实测修复就曾被它悄悄吃掉）。 */
.dsh-about-version > span:not(.dsh-about-node-warn) { flex: none; }
.dsh-about-version:hover { border-color: var(--dsw-static-blue-400, #0a66c2); }
.dsh-about-version-sel { border-color: var(--dsw-static-blue-400, #0a66c2); background: rgba(10, 102, 194, 0.06); }
.dsh-about-version:focus-visible { outline: 2px solid var(--dsw-static-blue-400, #0a66c2); outline-offset: 1px; }
.dsh-about-version-radio { width: 14px; flex: none; font-size: 11px; color: var(--dsw-static-blue-400, #0a66c2); text-align: center; }
.dsh-about-version-no { font-variant-numeric: tabular-nums; }
.dsh-about-dialog-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 4px; padding-top: 12px; border-top: 1px solid rgba(128, 128, 128, 0.18); }
.dsh-about-fail-badge { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 600; color: #cf222e; background: rgba(207, 34, 46, 0.1); padding: 1px 8px; border-radius: 999px; }
.dsh-about-fail-icon { width: 13px; height: 13px; flex: none; fill: #cf222e; }
.dsh-about-failure-card { border: 1px solid rgba(207, 34, 46, 0.28); background: rgba(207, 34, 46, 0.04); border-radius: 8px; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; width: 100%; margin-top: 4px; box-sizing: border-box; }
.dsh-about-failure-summary { display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; font-size: 13.5px; font-weight: 600; color: var(--dsw-alias-state-error-primary, #cf222e); list-style: none; user-select: none; }
.dsh-about-failure-summary::-webkit-details-marker { display: none; }
.dsh-about-failure-summary-title { display: inline-flex; align-items: center; gap: 7px; min-width: 0; }
.dsh-about-failure-body { display: flex; flex-direction: column; gap: 9px; padding-top: 4px; }
.dsh-about-failure-callout { padding: 9px 12px; background: rgba(207, 34, 46, 0.07); border: 1px solid rgba(207, 34, 46, 0.22); border-radius: 6px; font-size: 12.5px; line-height: 1.5; color: var(--dsw-alias-label-primary, #1f1f1f); word-break: break-all; }
.dsh-about-failure-rollback { font-size: 12px; color: var(--dsw-alias-state-success-primary, #1a7f37); margin-top: 4px; font-weight: 500; }
.dsh-about-failure-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 2px; }
.dsh-about-copy-status { align-self: flex-end; font-size: 12.5px; line-height: 1.6; color: var(--dsw-alias-label-tertiary, #7a7a7a); }
.dsh-about-dialog-wide { width: min(580px, 94vw); }
.dsh-about-fail-view { display: flex; flex-direction: column; gap: 12px; }
.dsh-about-fail-callout { padding: 10px 14px; background: rgba(207, 34, 46, 0.07); border: 1px solid rgba(207, 34, 46, 0.24); border-radius: 8px; display: flex; flex-direction: column; gap: 6px; }
.dsh-about-fail-header-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.dsh-about-update .joi-face, .dsh-about-dialog .joi-face, .dsh-about-overlay .joi-face, .dsh-about-failure-card .joi-face, .dsh-about-fail-callout .joi-face, .dsh-about-failure-callout .joi-face { display: none !important; }
.dsh-about-status-ok-badge { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: rgba(26, 127, 55, 0.12); color: var(--dsw-alias-state-success-primary, #1a7f37); }
.dsh-about-fail-summary-text { font-size: 12.5px; line-height: 1.5; color: var(--dsw-alias-label-primary, #1f1f1f); word-break: break-all; }
.dsh-about-fail-steps { display: flex; flex-direction: column; gap: 6px; }
.dsh-about-fail-section-header { font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-secondary, #57606a); }
.dsh-about-fail-steps-list { display: flex; flex-direction: column; gap: 5px; }
.dsh-about-fail-step-item { display: flex; align-items: center; gap: 8px; font-size: 12px; flex-wrap: wrap; padding: 5px 10px; background: rgba(128, 128, 128, 0.06); border-radius: 6px; }
.dsh-about-step-tag { font-size: 11px; padding: 1px 7px; border-radius: 4px; font-weight: 600; }
.dsh-about-step-pass { background: rgba(26, 127, 55, 0.14); color: var(--dsw-alias-state-success-primary, #1a7f37); }
.dsh-about-step-fail { background: rgba(207, 34, 46, 0.14); color: #cf222e; }
.dsh-about-step-name { font-weight: 600; }
.dsh-about-step-dep { color: var(--dsw-alias-label-tertiary, #7a7a7a); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.dsh-about-fail-details-wrap { display: flex; flex-direction: column; gap: 6px; }
.dsh-about-tail-dialog { max-height: 200px; }
.dsh-about-fail-hint { font-size: 12px; line-height: 1.5; padding: 8px 12px; border-radius: 6px; background: rgba(10, 102, 194, 0.06); border: 1px solid rgba(10, 102, 194, 0.2); color: var(--dsw-alias-label-primary, #1f1f1f); }
.dsh-about-success-overlay { position: fixed; inset: 0; z-index: 99999; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, 0.25); pointer-events: none; }
.dsh-about-success-card { display: flex; flex-direction: column; align-items: center; gap: 14px; background: var(--dsw-alias-bg-layer-3, #ffffff); color: var(--dsw-alias-label-primary, #1f1f1f); border-radius: 16px; padding: 26px 44px; box-shadow: 0 12px 40px rgba(0, 0, 0, 0.22); animation: dsh-about-success-pop 0.3s ease-out; }
.dsh-about-success-icon { width: 56px; height: 56px; }
.dsh-about-success-circle { fill: none; stroke: #34c759; stroke-width: 2.5; }
.dsh-about-success-check { fill: none; stroke: #34c759; stroke-width: 5; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: 64; stroke-dashoffset: 64; animation: dsh-about-success-draw 0.45s ease-out 0.15s forwards; }
.dsh-about-success-text { font-size: 16px; font-weight: 600; }
@media (prefers-reduced-motion: reduce) {
	.dsh-about-success-card { animation: none; }
	.dsh-about-success-check { animation: none; stroke-dashoffset: 0; }
}
.dsh-about-source { margin-top: 0; border-top: 1px solid rgba(128, 128, 128, 0.22); padding-top: 8px; }
.dsh-about-source-head { display: flex; align-items: center; gap: 8px; margin-bottom: 0; flex-wrap: wrap; }
.dsh-about-source-title { font-size: 14.5px; font-weight: 700; }
.dsh-about-source-hint { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, #7a7a7a); margin-bottom: 6px; }
/* GitHub 认证：与「更新源」同款分隔线 + 一行输入框（password，绝不回显明文） */
.dsh-about-auth { margin-top: 0; border-top: 1px solid rgba(128, 128, 128, 0.22); padding-top: 8px; }
.dsh-about-auth-head { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; flex-wrap: wrap; }
.dsh-about-auth-title { font-size: 14.5px; font-weight: 700; line-height: 20px; }
.dsh-about-auth-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
.dsh-about-auth-input { flex: 1 1 240px; min-width: 180px; padding: 6px 10px; border: 1px solid rgba(128, 128, 128, 0.32); border-radius: 6px; background: rgba(128, 128, 128, 0.06); color: inherit; font-size: 13px; font-family: inherit; }
.dsh-about-auth-input:focus { outline: none; border-color: var(--dsw-static-blue-400, #0a66c2); }
.dsh-about-auth-input:disabled { opacity: 0.6; }
/* 认证区标题行右侧的认证状态按钮：靠右对齐，高度与「GitHub 认证」标题文字一致（20px） */
.dsh-about-auth-actions { margin-left: auto; display: inline-flex; align-items: center; gap: 8px; }
.dsh-about-auth-status-btn { height: 20px; min-width: 46px; padding: 0 6px; font-size: 12px; line-height: 18px; font-weight: 600; border-radius: 5px; display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; border: 1px solid transparent; cursor: pointer; font-family: inherit; transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease; }
.dsh-about-auth-status-btn:focus-visible { outline: 2px solid var(--dsw-static-blue-400, #0a66c2); outline-offset: 2px; }
.dsh-about-auth-status-btn-unauth { color: var(--dsw-alias-state-error-primary, #cf222e); border-color: rgba(207, 34, 46, 0.45); background: rgba(207, 34, 46, 0.1); }
.dsh-about-auth-status-btn-unauth:hover { background: rgba(207, 34, 46, 0.18); border-color: rgba(207, 34, 46, 0.7); }
.dsh-about-auth-status-btn-auth { color: var(--dsw-alias-state-success-primary, #1a7f37); border-color: rgba(26, 127, 55, 0.45); background: rgba(26, 127, 55, 0.1); }
.dsh-about-auth-status-btn-auth:hover { background: rgba(26, 127, 55, 0.18); border-color: rgba(26, 127, 55, 0.7); }
.dsh-about-auth-status-btn-loading { color: var(--dsw-alias-label-tertiary, #7a7a7a); border-color: rgba(128, 128, 128, 0.32); background: rgba(128, 128, 128, 0.08); }
/* 认证二级窗口：状态说明、推荐提示、两个认证方式选项卡片与使用教程 */
.dsh-about-auth-dialog-state { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, #7a7a7a); }
.dsh-about-auth-recommend { display: flex; align-items: flex-start; gap: 7px; padding: 8px 10px; border-radius: 7px; background: rgba(26, 127, 55, 0.08); border: 1px solid rgba(26, 127, 55, 0.22); font-size: 12.5px; line-height: 1.55; color: var(--dsw-alias-label-secondary, #57606a); }
.dsh-about-auth-recommend-badge { flex: none; font-size: 10.5px; font-weight: 700; line-height: 18px; padding: 0 6px; border-radius: 999px; background: rgba(26, 127, 55, 0.16); color: var(--dsw-alias-state-success-primary, #1a7f37); }
.dsh-about-auth-options { display: flex; align-items: stretch; gap: 10px; flex-wrap: wrap; }
.dsh-about-auth-option { flex: 1 1 150px; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 3px; padding: 9px 11px; border-radius: 8px; border: 1px solid rgba(128, 128, 128, 0.32); background: rgba(128, 128, 128, 0.05); color: var(--dsw-alias-label-primary, #1f1f1f); font-family: inherit; text-align: left; cursor: pointer; transition: border-color 0.16s ease, background-color 0.16s ease, transform 0.16s ease; }
.dsh-about-auth-option:hover { border-color: var(--dsw-static-blue-400, #0a66c2); background: rgba(10, 102, 194, 0.06); transform: translateY(-1px); }
.dsh-about-auth-option:focus-visible { outline: 2px solid var(--dsw-static-blue-400, #0a66c2); outline-offset: 2px; }
.dsh-about-auth-option-on { border-color: var(--dsw-static-blue-400, #0a66c2); background: rgba(10, 102, 194, 0.1); box-shadow: 0 0 0 1px rgba(10, 102, 194, 0.18); }
.dsh-about-auth-option-title { display: flex; align-items: center; gap: 6px; font-size: 13.5px; font-weight: 700; line-height: 1.35; }
.dsh-about-auth-option-desc { font-size: 11.5px; line-height: 1.45; color: var(--dsw-alias-label-tertiary, #7a7a7a); }
.dsh-about-auth-option-badge { font-size: 10.5px; font-weight: 700; line-height: 17px; padding: 0 6px; border-radius: 999px; background: rgba(26, 127, 55, 0.16); color: var(--dsw-alias-state-success-primary, #1a7f37); }
.dsh-about-auth-detail { display: flex; flex-direction: column; gap: 10px; }
.dsh-about-auth-tutorial { display: flex; flex-direction: column; gap: 5px; padding: 9px 11px; border-radius: 7px; background: rgba(128, 128, 128, 0.06); border: 1px solid rgba(128, 128, 128, 0.2); }
.dsh-about-auth-tutorial-title { font-size: 12.5px; font-weight: 700; color: var(--dsw-alias-label-secondary, #57606a); }
.dsh-about-auth-tutorial-steps { margin: 0; padding-left: 17px; display: flex; flex-direction: column; gap: 3px; font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-secondary, #57606a); }
.dsh-about-auth-tutorial-hint { font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-tertiary, #7a7a7a); }
/* 未认证提醒：标题行下方一整行红字（未认证走出口 IP 的 60 次/小时匿名配额） */
.dsh-about-auth-warn { display: flex; font-size: 12.5px; }
.dsh-about-btn-on { border-color: var(--dsw-static-blue-400, #0a66c2); color: var(--dsw-static-blue-400, #0a66c2); background: rgba(96, 165, 250, 0.12); }
.dsh-about-btn-on:hover:not(:disabled) { background: rgba(96, 165, 250, 0.18); }
/* 二级窗口里的选项面板：与教程/选项之间保持 8px 节奏 */
.dsh-about-auth-panel { margin-top: 0; }
/* 面板内的状态行此前紧贴上一行（3px），这里补到与其他行一致的 8px */
.dsh-about-auth-panel .dsh-about-status { margin-top: 8px; }
/* 插件页「设置」：自动清理（诊断历史 / 旧版完整快照） */
.dsh-about-cleanup {
	--cleanup-line: rgba(128, 128, 128, .22);
	--cleanup-muted: var(--dsw-alias-label-secondary, #626a76);
	--cleanup-accent: var(--dsw-alias-link-primary, #2563ce);
	container-type: inline-size;
	gap: 20px; font-size: 13px; line-height: 1.5; min-width: 0; width: 100%; box-sizing: border-box;
}
.dsh-about-cleanup-head, .dsh-about-cleanup-row, .dsh-about-cleanup-item, .dsh-about-cleanup-confirm {
	display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
}
.dsh-about-cleanup-head { justify-content: space-between; gap: 4px 12px; }
.dsh-about-cleanup-heading { font-size: 16px; font-weight: 650; }
.dsh-about-cleanup-status, .dsh-about-cleanup-meta { font-size: 12px; color: var(--cleanup-muted); overflow-wrap: anywhere; }
.dsh-about-cleanup-controls { border: 1px solid var(--cleanup-line); border-radius: 12px; margin-top: 10px; padding: 0 16px; }
.dsh-about-cleanup-row { padding: 15px 0; justify-content: space-between; }
.dsh-about-cleanup-row + .dsh-about-cleanup-row, .dsh-about-cleanup-item + .dsh-about-cleanup-item { border-top: 1px solid var(--cleanup-line); }
.dsh-about-cleanup-label { flex: 1 1 200px; min-width: 0; }
.dsh-about-cleanup-title { font-weight: 600; font-size: 14px; }
.dsh-about-cleanup-label .dsh-about-cleanup-meta { margin-top: 3px; }
.dsh-about-cleanup-options { display: flex; background: rgba(128, 128, 128, .1); padding: 3px; border-radius: 9px; gap: 2px; max-width: 100%; }
.dsh-about-cleanup-option {
	flex: 1 0 auto; padding: 6px 12px; min-width: 56px; border: 0; border-radius: 7px;
	background: transparent; color: inherit; font: inherit; font-weight: 500; cursor: pointer;
	transition: color .14s ease, background-color .14s ease;
}
.dsh-about-cleanup-option:hover:not(:disabled):not([aria-pressed="true"]) { background: rgba(128, 128, 128, .12); }
.dsh-about-cleanup-option[aria-pressed="true"] { background: var(--cleanup-accent); color: #fff; font-weight: 600; }
.dsh-about-cleanup-option:focus-visible { outline: 2px solid var(--cleanup-accent); outline-offset: 2px; }
.dsh-about-cleanup-option:disabled { opacity: .7; cursor: wait; }
.dsh-about-cleanup-confirm { margin-bottom: 12px; padding: 10px 12px; background: rgba(219, 148, 29, .1); border-radius: 8px; }
.dsh-about-cleanup-confirm > span { flex: 1 1 200px; }
.dsh-about-cleanup-section { min-width: 0; }
.dsh-about-cleanup-section > .dsh-about-cleanup-title { display: flex; gap: 7px; align-items: center; margin-bottom: 5px; }
.dsh-about-cleanup-badge { flex: none; font-size: 12px; line-height: 20px; padding: 0 7px; border-radius: 6px; font-weight: 500; color: var(--cleanup-muted); background: rgba(128, 128, 128, .1); }
.dsh-about-cleanup-kept { background: rgba(30, 157, 97, .1); color: var(--dsw-alias-state-success-primary, #167447); }
.dsh-about-cleanup-drop { background: rgba(194, 123, 0, .12); color: var(--dsw-alias-state-warn-primary, #935a05); }
.dsh-about-cleanup-list { margin: 0; padding: 0; list-style: none; max-height: 250px; overflow-y: auto; overscroll-behavior: contain; }
.dsh-about-cleanup-item { padding: 10px 2px; font-variant-numeric: tabular-nums; gap: 4px 14px; }
.dsh-about-cleanup-main { flex: 1 1 140px; min-width: 0; overflow-wrap: anywhere; font-weight: 550; }
.dsh-about-cleanup-summary { flex: 0 0 100%; white-space: pre-wrap; }
.dsh-about-cleanup-empty { padding-block: 10px; }
@container (max-width: 520px) {
	.dsh-about-cleanup-controls { padding: 0 12px; }
	.dsh-about-cleanup-row { flex-direction: column; align-items: stretch; }
	.dsh-about-cleanup-label { flex: auto; }
	.dsh-about-cleanup-option { min-width: 0; flex: 1 1 0; padding: 7px 2px; white-space: nowrap; }
	.dsh-about-cleanup-item > time { flex-basis: 100%; order: 1; }
	.dsh-about-cleanup-summary { order: 2; }
}
@container (max-width: 255px) {
	.dsh-about-cleanup-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
	.dsh-about-cleanup-option { white-space: normal; overflow-wrap: anywhere; }
}
@media (prefers-color-scheme: dark) {
	.dsh-about-cleanup { color: var(--dsw-alias-label-primary, #e1e6ee); --cleanup-muted: var(--dsw-alias-label-secondary, #afb8c5); }
	.dsh-about-cleanup-kept { color: var(--dsw-alias-state-success-primary, #71d5a5); }
	.dsh-about-cleanup-drop { color: var(--dsw-alias-state-warn-primary, #edb75c); }
}
/* 设备码：等宽带字距，便于逐字核对 */
.dsh-about-device-code { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
.dsh-about-device-code-value { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 16px; font-weight: 700; letter-spacing: 1.5px; padding: 6px 12px; border-radius: 6px; background: rgba(128, 128, 128, 0.12); color: inherit; }
.dsh-about-source-select { display: inline-flex; align-items: center; gap: 8px; padding: 5px 10px; border: 1px solid rgba(128, 128, 128, 0.32); border-radius: 6px; cursor: pointer; font-size: 13px; user-select: none; -webkit-user-select: none; background: rgba(128, 128, 128, 0.06); min-width: 220px; transition: border-color 0.16s ease, background-color 0.16s ease; }
.dsh-about-source-select:hover, .dsh-about-source-select[aria-expanded="true"] { border-color: var(--dsw-static-blue-400, #0a66c2); background: rgba(128, 128, 128, 0.1); }
.dsh-about-source-select-value { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-about-source-select-arrow { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary, #7a7a7a); transition: transform 0.12s ease-out; display: inline-block; }
.dsh-about-source-select-arrow-open { transform: rotate(180deg); }
.dsh-about-source-drop { display: grid; overflow: hidden; }
.dsh-about-source-drop-inner { min-height: 0; overflow: hidden; }
.dsh-about-source-drop-open { animation: dsh-about-source-expand .14s cubic-bezier(.18, .72, .25, 1) both; }
.dsh-about-source-drop-closing { animation: dsh-about-source-collapse .12s ease-in both; pointer-events: none; }
@keyframes dsh-about-source-expand {
	from { grid-template-rows: 0fr; }
	to { grid-template-rows: 1fr; }
}
@keyframes dsh-about-source-collapse {
	from { grid-template-rows: 1fr; }
	to { grid-template-rows: 0fr; }
}
.dsh-about-source-drop-open .dsh-about-source-opt { animation: dsh-about-source-row-in .1s ease-out backwards; }
@keyframes dsh-about-source-row-in { from { opacity: 0; transform: translateY(-5px); } to { opacity: 1; transform: translateY(0); } }
@media (prefers-reduced-motion: reduce) {
	.dsh-about-source-drop, .dsh-about-source-drop-open .dsh-about-source-opt { animation: none; }
	.dsh-about-source-select-arrow, .dsh-about-release-arrow { transition: none; }
}
.dsh-about-source-menu { margin-top: 6px; border: 1px solid rgba(128, 128, 128, 0.28); border-radius: 8px; background: var(--dsw-alias-bg-layer-3, Canvas); overflow: hidden; }
.dsh-about-source-opt { display: flex; align-items: center; gap: 8px; padding: 7px 10px; font-size: 13px; cursor: pointer; transition: background-color 0.14s ease, transform 0.14s ease; }
.dsh-about-source-opt[aria-disabled="true"] { cursor: wait; }
.dsh-about-source-opt:hover:not([aria-disabled="true"]) { background: rgba(128, 128, 128, 0.1); transform: translateX(1px); }
.dsh-about-source-opt-current { background: rgba(10, 102, 194, 0.08); }
.dsh-about-source-opt-current::before { content: "✓"; font-weight: 700; color: var(--dsw-static-blue-400, #0a66c2); flex: none; }
.dsh-about-source-opt-name { flex: none; font-weight: 600; }
.dsh-about-source-opt-code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #7a7a7a); overflow-wrap: anywhere; min-width: 0; }
.dsh-about-source-lat { margin-left: auto; flex: none; font-size: 12.5px; font-variant-numeric: tabular-nums; font-weight: 600; }
.dsh-about-source-lat-ok { color: var(--dsw-alias-state-success-primary, #1a7f37); }
.dsh-about-source-lat-err { color: var(--dsw-alias-state-error-primary, #cf222e); }
.dsh-about-source-lat-unknown { color: var(--dsw-alias-label-tertiary, #7a7a7a); font-weight: 400; }
.dsh-about-source-lat-clickable { cursor: pointer; padding: 2px 6px; border-radius: 4px; background: none; border: 0; font: inherit; }
.dsh-about-source-lat-clickable:hover { background: rgba(10, 102, 194, 0.15); }
@keyframes dsh-about-success-draw { to { stroke-dashoffset: 0; } }
@keyframes dsh-about-success-pop { from { transform: scale(0.9); opacity: 0; } to { transform: scale(1); opacity: 1; }}
/* 插件版本行与「有新版本」小红点 */
.dsh-about-ver-link { font: inherit; color: var(--dsw-static-blue-400, #0a66c2); background: none; border: none; padding: 0; cursor: pointer; text-decoration: underline dotted; }
.dsh-about-ver-link:hover:not(:disabled) { text-decoration: underline; }
.dsh-about-ver-link:disabled { color: inherit; text-decoration: none; cursor: default; }
.dsh-about-row-label { position: relative; }
.dsh-about-label-dot { position: absolute; top: -1px; right: -8px; width: 7px; height: 7px; border-radius: 50%; background: #d92d20; }
.dsh-about-ver-note { margin-left: 6px; }
.dsh-about-ver-arrow { display: inline-block; width: 0; height: 0; margin-left: 7px; border-left: 5px solid transparent; border-right: 5px solid transparent; border-bottom: 7px solid currentColor; animation: dsh-about-ver-bob 1.5s ease-in-out infinite; }
@keyframes dsh-about-ver-bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-2px); } }
@media (prefers-reduced-motion: reduce) { .dsh-about-ver-arrow { animation: none; } }
/* 「关于」导航图标：通过宿主 settings.section.icon 槽渲染，有新版时在组件内画红点。 */
.dsh-about-nav-icon { position: relative; display: inline-flex; align-items: center; justify-content: center; color: inherit; line-height: 0; }
.dsh-about-nav-icon svg { display: block; }
.dsh-about-nav-icon-dot { position: absolute; top: -1px; right: -1px; width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-state-error-primary, #d92d20); box-shadow: 0 0 0 2px var(--dsw-alias-bg-layer-1, rgba(255, 255, 255, 0.92)); pointer-events: none; }
/* 「建议优先更新本插件」提示块（紧跟「插件版本」行，间距收紧一档） */
.dsh-about > .dsh-about-priority { margin-top: -4px; }
.dsh-about-priority { font-size: 12.5px; line-height: 1.6; display: flex; flex-direction: column; gap: 6px; padding: 9px 11px; border-radius: 6px; background: rgba(217, 45, 32, 0.08); border: 1px solid rgba(217, 45, 32, 0.3); color: var(--dsw-alias-state-error-primary, #cf222e); }
.dsh-about-priority-title { font-weight: 600; }
/* 官方桌面端：DSH 由桌面应用管理，本页只读（不提供安装操作）。
 * 只留版本信息行下方一行说明，不再外加整块卡片——本页只承担版本展示。
 * 这一行与上方各行同款分隔线（单开一行），文字用链接蓝，和普通行区分开。 */
.dsh-about-desktop-note { display: flex; align-items: center; gap: 6px; margin-top: calc(-1 * var(--dsh-about-gap)); padding: 7px 0; border-top: 1px solid rgba(128, 128, 128, 0.22); font-size: 13px; line-height: 1.6; color: var(--dsw-static-blue-400, #0a66c2); }
/* 版本行：目标版本要求的 Node 与当前不匹配 → 置灰不可选；提示独占行并左对齐 */
.dsh-about-node-warn { flex: 1 1 100%; min-width: 0; overflow-wrap: anywhere; padding-left: 24px; font-size: 11.5px; line-height: 1.4; color: var(--dsw-alias-state-warn-primary, #9a6700); text-align: left; }
.dsh-about-version-disabled { opacity: 0.6; cursor: not-allowed; }
.dsh-about-version-disabled:hover { border-color: rgba(128, 128, 128, 0.28); }
.dsh-about-version-disabled.dsh-about-version-sel { background: none; }`;

		/* ───────────── CSS 注入（幂等） ───────────── */
		function ensureCss() {
			const tagId = PLUGIN_ID + "/about.css";
			const existing = document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`);
			if (existing !== null) return existing;
			const tag = document.createElement("style");
			tag.dataset.plugin = PLUGIN_ID;
			tag.dataset.pluginCss = tagId;
			tag.textContent = CSS;
			document.head.appendChild(tag);
			return tag;
		}

		/* ───────────── 语言包 ─────────────
		 * 以中文源文案作为字典 key（可带 {占位符}），EN_TRANSLATIONS 提供英文值；
		 * ZH 由同一组 key 自动生成，保证两种语言拥有一致、完整的 key 集合。 */
		const EN_TRANSLATIONS = {
			"请求超时，请重试": "Request timed out. Please try again.",
			"注：安装时自动修复了 npm 12 拦截原生依赖安装脚本的问题（已带官方 allow-scripts 白名单重装一次）。": "Note: installation automatically recovered from npm 12 blocking native dependency install scripts (reinstalled once with the official allow-scripts whitelist).",
			"关于": "About",
			"dsh-about 有新版本可更新": "A new version of dsh-about is available",
			"⚠ 开发者预览版（alpha）：包含未完成功能，可能不稳定或破坏现有数据，仅建议在测试环境使用。": "⚠ Developer preview (alpha): contains unfinished features, may be unstable or corrupt existing data; recommended for test environments only.",
			"⚠ Beta 测试版：功能基本完成，但可能存在缺陷，升级前请确认已备份。": "⚠ Beta: features are mostly complete but may contain defects; back up before upgrading.",
			"⚠ 版本更新后可能与某些插件不兼容，建议先关闭并退出所有插件再安装。": "⚠ Updating may break some plugins; consider closing and exiting all plugins before installing.",
			"开发者预览版": "Developer preview",
			"Beta 测试版": "Beta",
			"预览版": "Preview",
			"启动更新任务": "Starting update job",
			"隔离预检": "Isolated preflight",
			"检查 npm": "Checking npm",
			"保存当前版本": "Snapshotting current version",
			"安装": "Installing",
			"校验 DSH 命令": "Verifying DSH CLI",
			"重试安装": "Retrying installation",
			"恢复旧版": "Restoring previous version",
			"准备重启": "Preparing restart",
			"更新中断": "Update interrupted",
			"更新失败": "Update failed",
			"安装 dsh-about": "Installing dsh-about",
			"校验 Node 版本": "Checking Node version",
			"隔离安装": "Isolated install",
			"切换官方源重试": "Retrying with the official registry",
			"隔离校验 DSH 命令": "Isolated CLI verification",
			"隔离检查 Web 启动": "Isolated Web startup check",
			"正式 npm 安装": "Production npm install",
			"正式 CLI 校验": "Production CLI verification",
			"未知": "Unknown",
			"未知版本": "unknown version",
			"【{target} 更新失败诊断报告与修复请求】": "[{target} update failure diagnostic report and fix request]",
			"我在尝试更新 {target} 到 {version} 时校验未通过，系统已安全回退。请根据以下报错信息与依赖排查并修复：": "The update of {target} to {version} failed verification and was safely rolled back. Please investigate and fix using the errors and dependencies below:",
			"新版本": "new version",
			"【基本信息】": "[Summary]",
			"目标：{target}{version}": "Target: {target}{version}",
			"更新前版本：{version}": "Previous version: {version}",
			"时间：{time}": "Time: {time}",
			"任务编号：{id}": "Job: {id}",
			"失败阶段：{stage}": "Failed stage: {stage}",
			"已恢复到 {version}": "Restored to {version}",
			"旧版": "previous version",
			"正式安装保持原有版本": "Production install left the existing version untouched",
			"更新需要恢复": "Update needs recovery",
			"重启结果：{error}": "Restart error: {error}",
			"【错误概要】": "[Error summary]",
			"修复建议：{hint}": "Suggested fix: {hint}",
			"【各阶段检查结果】": "[Stage checks]",
			"通过": "Passed",
			"超时": "Timed out",
			"失败": "Failed",
			"（退出码 {code}）": " (exit code {code})",
			"实际依赖：{dependency}": "Resolved dependency: {dependency}",
			"原因：{reason}": "Reason: {reason}",
			"核心报错：{error}": "Core error: {error}",
			"【详细输出日志】": "[Detailed output]",
			"describe 响应异常": "describe response failed",
			"获取更新源失败": "Failed to load update sources",
			"获取认证状态失败": "Failed to load auth state",
			"获取版本记录失败": "Failed to load release notes",
			"网络请求失败": "Network request failed",
			"切换更新源失败": "Failed to switch update source",
			"延迟检测超时，请重试": "Latency test timed out. Please try again.",
			"延迟检测失败：无响应": "Latency test failed: no response",
			"未能确认后台更新任务，请重试": "Could not confirm the background update job. Please try again.",
			"无法连接后台更新任务，请刷新页面后重试": "Cannot reach the background update job. Refresh the page and try again.",
			"获取插件版本失败": "Failed to load plugin version",
			"空响应": "Empty response",
			"插件更新请求失败：{error}": "Plugin update request failed: {error}",
			"诊断已复制": "Diagnostic copied",
			"自动复制失败，请手动选中日志复制": "Automatic copy failed; select and copy the log manually",
			"获取报错历史失败": "Failed to load failure history",
			"复制诊断": "Copy diagnostic",
			"复制完整报错与环境信息，可直接发给 DSH 修复": "Copy the full error and environment info to send to DSH for repair",
			"获取版本列表失败": "Failed to load version list",
			"更新请求失败：{error}": "Update request failed: {error}",
			"保存失败": "Save failed",
			"测试失败": "Test failed",
			"GitHub 接口返回异常": "GitHub API returned an error",
			"剩余配额 {remaining}/{limit}": "Remaining quota {remaining}/{limit}",
			"已连通": "Connected",
			"，重置时刻 {time}": ", resets at {time}",
			"认证有效，": "Credentials valid, ",
			"未使用 token，": "No token used, ",
			"尚未配置 GitHub OAuth App 的 client_id": "GitHub OAuth App client_id is not configured",
			"发起授权失败": "Failed to start authorization",
			"无法获取授权状态：{error}": "Failed to get authorization state: {error}",
			"无法获取授权状态，请重新开始认证": "Failed to get authorization state. Please start authorization again.",
			"授权会话已失效，请重新开始认证": "The authorization session has expired. Please start authorization again.",
			"授权码已过期（有效期 15 分钟），请重新认证": "The authorization code has expired (valid for 15 minutes). Please authorize again.",
			"你在 GitHub 上取消了授权": "You cancelled authorization on GitHub",
			"重新认证": "Authorize again",
			"启用它需要注册一个 GitHub OAuth App 并勾选 “Enable Device Flow”，把 client_id 填进插件源码的 GITHUB_DEVICE_CLIENT_ID（或用 DSH_ABOUT_GITHUB_CLIENT_ID 环境变量）。设备码流程不需要 client_secret，因此 client_id 可以公开分发。": "To enable it, register a GitHub OAuth App with “Enable Device Flow” checked and put its client_id into GITHUB_DEVICE_CLIENT_ID in the plugin source (or the DSH_ABOUT_GITHUB_CLIENT_ID environment variable). Device flow needs no client_secret, so the client_id can be distributed publicly.",
			"打开注册页": "Open registration page",
			"正在向 GitHub 申请授权码…": "Requesting an authorization code from GitHub…",
			"在 GitHub 授权页输入下面的授权码，完成授权后本面板会自动刷新：": "Enter the code below on the GitHub authorization page; this panel will refresh automatically after you authorize:",
			"已复制": "Copied",
			"复制": "Copy",
			"打开授权页": "Open authorization page",
			"等待授权…": "Waiting for authorization…",
			"取消": "Cancel",
			"授权成功，token 已保存并生效": "Authorization succeeded; token saved and active",
			"再认证一次": "Authorize again",
			"在线认证失败": "Device authorization failed",
			"点「开始认证」会自动打开 GitHub 授权页，输入页面上显示的授权码即可；token 由插件直接保存，无需手动复制。": "Click “Start authorization” to open the GitHub authorization page automatically, then enter the displayed code; the plugin saves the token directly, with no manual copy needed.",
			"开始认证": "Start authorization",
			"在 GitHub 生成 token 后粘贴到这里。公开仓库无需勾选任何 scope(权限)，token 只存本机。": "Generate a token on GitHub and paste it here. Public repositories need no scopes; the token is stored only on this machine.",
			"已设置，填写新值可替换": "Configured; enter a new value to replace",
			"ghp_… 或 github_pat_…": "ghp_… or github_pat_…",
			"保存中…": "Saving…",
			"保存": "Save",
			"测试中…": "Testing…",
			"测试连接": "Test connection",
			"清除": "Clear",
			"时间未知": "Unknown time",
			"已被新版本覆盖": "Superseded by a newer version",
			"无摘要": "No summary",
			"详情": "Details",
			"已被当前版本覆盖；点击仍可查看完整诊断": "Superseded by the installed version; click to view the full diagnostic",
			"查看这条报错的完整诊断": "View the full diagnostic for this failure",
			"目标版本已被当前版本覆盖": "Target version is already covered by the installed version",
			"已覆盖": "Superseded",
			"报错历史（{status}）": "Failure history ({status})",
			"{count} 条": "{count} records",
			"正在读取": "Loading",
			"获取失败": "Load failed",
			"暂无记录": "No records",
			"报错历史预览": "Failure history preview",
			"报错历史": "Failure history",
			"共 {count} 条{detail} · 点击感叹号查看报错历史": "{count} total{detail} · click the exclamation mark for failure history",
			" · 均已覆盖": " · all superseded",
			" · {pending} 条待处理": " · {pending} pending",
			"读取中…": "Loading…",
			"读取失败": "Load failed",
			"正在读取…": "Loading…",
			"暂无报错记录": "No failure records",
			"DeepSeek 官方 AI 智能体工作台": "Official DeepSeek AI agent workspace",
			"GitHub · dsh-about 项目主页": "GitHub · dsh-about project page",
			"在 GitHub 打开项目主页": "Open the project page on GitHub",
			"作者 @{author} · 在 GitHub 打开主页": "Author @{author} · Open GitHub profile",
			"获取版本信息失败：{error}": "Failed to load version info: {error}",
			"平台": "Platform",
			"加载中…": "Loading…",
			"当前版本": "Current version",
			"（随桌面应用更新）": " (updated with the desktop app)",
			"插件版本": "Plugin version",
			"本地源码安装（v{version}）：点击前往官方插件页面管理": "Local source install (v{version}): click to open the official plugin page and manage it",
			"点击前往官方插件页面更新到 v{version}": "Click to open the official plugin page and update to v{version}",
			"点击前往官方插件页面": "Click to open the official plugin page",
			"npm 已有 v{version}，可前往官方插件页面查看": "npm already has v{version}; open the official plugin page to view it",
			"本地源码安装": "Local source install",
			"检测到当前环境为桌面应用，更新由桌面应用管理。请使用主界面左侧栏右下角的更新提示升级，或从官网下载安装包覆盖安装。": "Detected a desktop app environment; updates are managed by the desktop app. Use the update prompt at the bottom-right of the left sidebar, or download the official installer and reinstall.",
			"请使用主界面左侧栏右下角的更新提示升级，或从官网下载安装包覆盖安装。": "Use the update prompt at the bottom-right of the left sidebar, or download the official installer and reinstall.",
			"检测到当前环境为桌面应用，更新由桌面应用管理": "Detected a desktop app environment; updates are managed by the desktop app",
			"建议优先更新本插件": "Update this plugin first",
			"dsh-about v{current} → v{next}：DSH 升级后旧版插件可能无法正常工作，点击上方 v{current} 前往官方插件页面更新。": "dsh-about v{current} → v{next}: older plugins may stop working after a DSH update; click v{current} above to open the official plugin page and update.",
			"更新源": "Update source",
			"点击「未检测」测试该源延迟（多个源可同时并行检测）；点击源行切换。国内镜像（npmmirror）为官方源缓存代理，同步存在轻微延迟，预检遇到缺包会自动改用官方源；「本地配置」跟随 npm config get registry。": "Click “Not tested” to test a source's latency (several sources can be tested in parallel); click a source row to switch. The China mirror (npmmirror) caches the official registry with a slight sync delay; preflight falls back to the official registry when packages are missing. “Local config” follows npm config get registry.",
			"未检测": "Not tested",
			"不可达": "Unreachable",
			"当前源": "Current source",
			"点击切换到此源": "Click to switch to this source",
			"点击检测此源延迟": "Click to test this source's latency",
			"已检测，点击重新检测": "Tested; click to test again",
			"连接失败，点击重试": "Connection failed; click to retry",
			"检测中…": "Testing…",
			"GitHub 认证": "GitHub auth",
			"未设置": "Not set",
			"已设置 {masked}{source}": "Set {masked}{source}",
			"（来自 GITHUB_TOKEN 环境变量）": " (from the GITHUB_TOKEN environment variable)",
			"（账号级 5000 次/小时）": " (account limit: 5000/hour)",
			"未认证": "Unauthenticated",
			"已认证": "Authenticated",
			"检测中…": "Checking…",
			"正在检测认证状态…": "Checking authentication status…",
			"未认证，点击认证": "Unauthenticated; click to authenticate",
			"已认证，点击管理认证": "Authenticated; click to manage authentication",
			"当前已认证：{masked}{source}": "Currently authenticated: {masked}{source}",
			"当前未认证：匿名调用受出口 IP 60 次/小时限制": "Currently unautenticated: anonymous requests are limited to 60/hour per outbound IP",
			"在线认证": "Device authorization",
			"令牌认证": "Token authentication",
			"推荐": "Recommended",
			"推荐使用在线认证：自动打开 GitHub 授权页完成授权，无需手动生成和复制 token。": "Recommended: use device authorization, which opens the GitHub authorization page automatically and needs no manual token copy.",
			"自动打开 GitHub 授权页完成授权": "Opens the GitHub authorization page to finish authorization automatically",
			"粘贴 GitHub 个人访问令牌连接": "Pastes a GitHub personal access token to connect",
			"使用教程": "How to use",
			"点上面的「在线认证」或「令牌认证」，这里会显示对应的操作步骤。": "Choose device authorization or token authentication above; the matching steps appear here.",
			"在线认证 · 使用教程": "Device authorization · How to use",
			"点「开始认证」后，浏览器会自动打开 GitHub 授权页。": "After you click “Start authorization”, the browser opens the GitHub authorization page automatically.",
			"把本窗口显示的授权码输入到 GitHub 授权页并确认授权。": "Enter the authorization code shown in this window on the GitHub authorization page and approve it.",
			"完成后本窗口会自动保存 token 并刷新版本记录，无需手动复制。": "Once authorized, this window saves the token and refetches release notes automatically; no manual copy is needed.",
			"令牌认证 · 使用教程": "Token authentication · How to use",
			"在 GitHub 打开「Settings → Developer settings → Personal access tokens」，新建一个个人访问令牌（PAT）。": "On GitHub, open “Settings → Developer settings → Personal access tokens” and create a personal access token (PAT).",
			"本项目只读公开仓库，不需要勾选任何权限范围（scope）；复制生成的令牌（通常以 ghp_ 开头）。": "This project only reads public repositories, so no scope is needed; copy the generated token (usually starts with ghp_).",
			"把令牌粘贴到下方输入框，点「保存」；不确定时可以先用「测试连接」检查是否可用。": "Paste the token into the field below and click “Save”; if unsure, click “Test connection” first.",
			"令牌只保存在本机，不会写进日志或上传。": "The token stays on this machine only; it is never logged or uploaded.",
			"自动清理": "Automatic cleanup",
			"自动清理设置": "Automatic cleanup settings",
			"修改后自动保存": "Changes save automatically",
			"正在读取清理设置…": "Loading cleanup settings…",
			"读取清理设置失败：{error}": "Failed to load cleanup settings: {error}",
			"重新加载": "Reload",
			"已保存，暂时无法读取清理明细": "Saved. Cleanup details are temporarily unavailable.",
			"保存失败：{error}": "Save failed: {error}",
			"未知错误": "unknown error",
			"正在保存并清理…": "Saving and cleaning up…",
			"已保存并自动清理": "Saved and cleaned up",
			"已保存，更新或恢复任务结束后再清理": "Saved. Cleanup is deferred until the update or recovery finishes.",
			"已保存，部分文件未能清理，将在下次清理时重试": "Saved. Some files could not be removed. Cleanup will retry later.",
			"诊断历史保留时长": "Diagnostic history retention",
			"超过此期限的更新失败记录会自动删除。": "Older update failure reports are deleted automatically.",
			"当天": "Today",
			"7 天": "7 days",
			"30 天": "30 days",
			"永久": "Forever",
			"诊断历史": "Diagnostic history",
			"暂无诊断记录": "No diagnostic records",
			"已覆盖": "Superseded",
			"旧版完整快照": "Previous DSH snapshots",
			"暂无快照": "No snapshots yet",
			"创建于 {time}": "Created {time}",
			"保留中": "Kept",
			"待清理": "Pending cleanup",
			"旧版完整快照保留份数": "Snapshots to keep",
			"保留最近的 DSH 程序副本，供更新失败时回滚。": "Keep recent copies of DSH for rollback if an update fails.",
			"最近 1 份": "Latest 1",
			"最近 2 份": "Latest 2",
			"将删除 {count} 份较早的快照，删除后无法撤销。": "{count} older snapshot(s) will be permanently deleted.",
			"确认清理": "Confirm cleanup",
			"未认证出口IP限60次每小时，推荐认证": "Unauthenticated requests are limited to 60/hour per outbound IP; authentication recommended",
			"正在检查…": "Checking…",
			"检查更新": "Check for updates",
			"发现新版本 v{version}{kind}": "New version v{version}{kind} found",
			"（开发者预览版 alpha）": " (developer preview alpha)",
			"（Beta 测试版）": " (Beta)",
			"（next 预览版）": " (next preview)",
			"（预览版 rc）": " (preview rc)",
			"（latest 稳定版）": " (latest stable)",
			"GitHub 已发布 {kind}v{version}{note}": "GitHub has released {kind}v{version}{note}",
			"开发者预览版 ": "developer preview ",
			"Beta 测试版 ": "Beta ",
			"预览版 ": "preview ",
			"（npm 已发布但未标记 latest/next，可手动安装）": " (published to npm but not tagged latest/next; can be installed manually)",
			"（npm 尚未发布，发布后即可一键更新）": " (not yet published to npm; one-click update will be available once published)",
			"已是最新版本 v{version}": "Up to date (v{version})",
			"检查失败": "Check failed",
			"点「检查更新」后可从弹窗选择要安装的版本": "Click “Check for updates” to choose a version to install",
			"最新版本 v{version} 要求 Node {range}，当前 Node 不满足，请先升级 Node 再更新。": "The latest version v{version} requires Node {range}; the current Node does not satisfy it. Upgrade Node before updating.",
			"更高版本": "a newer version",
			"待处理的报错": "Pending failures",
			"上次更新失败 · {target}{version}": "Last update failed · {target}{version}",
			"已安全回退到 {version}": "Safely rolled back to {version}",
			"预检拦截": "Blocked by preflight",
			"✓ 已恢复到 {version}，系统未受改动": "✓ Restored to {version}; system left unchanged",
			"✓ 正式安装保持原版本": "✓ Production install kept the existing version",
			"查看详细诊断": "View full diagnostic",
			"已安装插件存在兼容性提示": "Installed plugins have compatibility warnings",
			"收起详情": "Hide details",
			"查看详情": "View details",
			"兼容性提示说明": "Compatibility warning explanation",
			"部分插件声明的 engines.dsh 或 peer 依赖范围与当前 DSH 版本不匹配，也可能存在清单无法解析或扫描失败。已获精确版本豁免的插件不会提示；预发布版本可能尚未被插件声明支持。这不等于功能一定不可用，也不能保证兼容，请查看详情并确认插件适配情况。": "Some plugins declare engines.dsh or peer dependency ranges that do not match the current DSH version; manifests may also be unparseable or scanning may have failed. Plugins with an exact-version exemption are not reported. Prerelease versions may not yet be supported by plugin declarations. This does not necessarily mean features are broken, but compatibility is not guaranteed; view details and confirm plugin compatibility.",
			"选择版本安装": "Choose a version to install",
			"重启完成": "Restart complete",
			"已安装 v{version} 并自动重启成功，页面即将刷新…": "v{version} installed and restarted successfully; the page will refresh…",
			"检测到插件与当前 dsh 不兼容：{warnings}": "Detected plugins incompatible with this dsh version: {warnings}",
			"立即刷新": "Refresh now",
			"自动重启未完成": "Automatic restart did not complete",
			"新版本未在 10 分钟内就绪。请手动运行 dsh web 启动新版本，或刷新页面重试。": "The new version did not become ready within 10 minutes. Run “dsh web” manually to start it, or refresh the page and try again.",
			"刷新页面": "Refresh page",
			"知道了": "Got it",
			"安装成功，正在自动重启": "Installed; restarting automatically",
			"已安装 v{version}，正在以新版本重新启动 dsh…（约需十几秒）": "v{version} installed; restarting dsh on the new version… (about 10 seconds)",
			"安装成功，需要手动重启": "Installed; manual restart required",
			"已安装 v{version}，但自动重启未能启动，请手动运行：dsh web": "v{version} installed, but automatic restart could not start. Run “dsh web” manually.",
			"正在隔离预检 v{version}": "Running isolated preflight for v{version}",
			"正在更新到 v{version}": "Updating to v{version}",
			"正在启动独立更新任务…": "Starting the independent update job…",
			"预检发现已安装插件兼容性提示": "Preflight found installed-plugin compatibility warnings",
			"更新未完成 · {target}": "Update incomplete · {target}",
			"校验未通过": "Verification failed",
			"隔离预检拦截（原版本未改动）": "Blocked by isolated preflight (existing version untouched)",
			"更新校验未通过，请查看下方日志": "Update verification failed; see the log below",
			"各环节执行结果": "Stage results",
			"实际依赖: {dependency}": "Resolved dependency: {dependency}",
			"详细报错日志与输出": "Detailed error log and output",
			"修复建议：": "Suggested fix:",
			"重选版本": "Choose another version",
			"关闭": "Close",
			"选择要安装的版本": "Choose a version to install",
			"建议先更新 dsh-about 插件": "Update the dsh-about plugin first",
			"本插件 v{current} 有新版本 v{next}。安装新版 DSH 后旧插件可能失效，建议先关闭本弹窗，点击「插件版本」行的版本号前往官方插件页面更新。": "This plugin has a new version v{next} (currently v{current}). Old plugins may break after a DSH upgrade; close this dialog and click the version in the Plugin version row to open the official plugin page and update first.",
			"当前 v{version} · 仅列出比当前更新的版本（来自 npm）": "Current v{version} · only versions newer than the current one from npm are listed",
			"会先在临时目录试装。安装完成后将自动重启 dsh web，进行中的会话与任务会中断，请确认已保存工作。": "It will be test-installed in a temporary directory first. After installation, dsh web restarts automatically; running sessions and tasks will be interrupted—save your work first.",
			"正在获取版本列表…": "Loading version list…",
			"已是最新版本，暂无可安装的更新": "Up to date; no installable updates",
			"当前 Node 不满足该版本要求，无法安装": "The current Node does not satisfy this version's requirements; cannot install",
			"稳定版 latest": "Stable latest",
			"预览版 next": "Preview next",
			"npm 未发布": "Not on npm",
			"当前 Node 不满足 v{version} 的要求{range}": "Current Node does not satisfy v{version}'s requirements{range}",
			"（要求 {range}）": " (requires {range})",
			"当前 Node 不满足 v{version} 的要求{range}，请先升级 Node 再安装。": "Current Node does not satisfy v{version}'s requirements{range}; upgrade Node before installing.",
			"此版本尚未发布到 npm，无法一键安装；请等待 npm 同步，或从 GitHub 源码构建。": "This version has not been published to npm and cannot be installed with one click; wait for npm to catch up, or build from the GitHub source.",
			"正在安装…": "Installing…",
			"npm 未发布，无法安装": "Not published to npm; cannot install",
			"当前 Node 不满足，无法安装": "Current Node does not satisfy requirements; cannot install",
			"安装所选版本": "Install selected version",
			"共 {count} 条{detail}；列表可上下滚动查看，最多显示最近 {limit} 条。": "{count} total{detail}; scroll the list to view up to the latest {limit} records.",
			"，均已覆盖（目标版本 ≤ 当前安装版本），发灰显示": ", all are superseded (target version ≤ installed version), shown in gray",
			"，其中 {pending} 条仍需处理；已覆盖的记录发灰显示": ", of which {pending} still need attention; superseded records are shown in gray",
			"，按时间倒序": ", newest first",
			"报错历史列表": "Failure history list",
			"刷新中…": "Refreshing…",
			"刷新": "Refresh",
			"更新失败诊断 · {target}{version}": "Update failure diagnostic · {target}{version}",
			"详细诊断与调用栈": "Detailed diagnostic and stack",
			"插件更新完成": "Plugin update complete",
			"dsh-about 已更新到 v{version} 并自动重启成功，页面即将刷新…": "dsh-about updated to v{version} and restarted successfully; the page will refresh…",
			"插件已更新，自动重启未完成": "Plugin updated; automatic restart did not complete",
			"新版本插件未在 10 分钟内就绪。请手动重启 dsh web，或刷新页面重试。": "The new plugin version did not become ready within 10 minutes. Restart dsh web manually, or refresh the page and try again.",
			"正在更新插件并重启": "Updating plugin and restarting",
			"已更新到 v{version}，正在重启 dsh…（约需十几秒）": "Updated to v{version}; restarting dsh… (about 10 seconds)",
			"插件已更新，需要重新启动桌面应用": "Plugin updated; restart the desktop app",
			"插件已更新，需要手动重启": "Plugin updated; manual restart required",
			"插件 v{version} 已安装。请退出并重新打开 DeepSeek Harness 才会加载新插件（进行中的会话会中断，请先保存工作）。": "Plugin v{version} installed. Quit and reopen DeepSeek Harness to load the new plugin (running sessions will be interrupted; save your work first).",
			"已更新到 v{version}，但自动重启未能启动，请手动运行：dsh web": "Updated to v{version}, but automatic restart could not start. Run “dsh web” manually.",
			"正在更新插件到 v{version}": "Updating plugin to v{version}",
			"正在执行 dsh plugin add（从 npm 拉取并写入 profile），可能需要一两分钟，请勿关闭页面": "Running dsh plugin add (fetching from npm and writing to the profile). This may take a minute or two; do not close the page.",
			"本地源码安装，不能自动更新": "Local source install; cannot auto-update",
			"本插件是以 {spec} 方式安装的（开发态）：自动更新会把这份源码目录替换成 npm 包，因此不提供。": "This plugin is installed via {spec} (development mode): auto-update would replace the source directory with an npm package, so it is disabled.",
			"npm 上已有 v{version}，请手动同步源码，或改为 npm 安装以启用一键更新。": "npm already has v{version}; sync the source manually, or switch to an npm install to enable one-click updates.",
			"改为 npm 安装：{command}": "Switch to npm install: {command}",
			"更新 dsh-about 插件": "Update the dsh-about plugin",
			"v{current} → v{target}（来自 {source}）": "v{current} → v{target} (from {source})",
			"更新会执行 dsh plugin add {package}@{version}，装完后需要退出并重新打开 DeepSeek Harness 才会生效；进行中的会话与任务会中断。": "The update runs dsh plugin add {package}@{version}. Quit and reopen DeepSeek Harness for it to take effect; running sessions and tasks will be interrupted.",
			"更新会执行 dsh plugin add {package}@{version}，装完自动重启 dsh web；进行中的会话与任务会中断。": "The update runs dsh plugin add {package}@{version}, then restarts dsh web automatically; running sessions and tasks will be interrupted.",
			"查看该版本更新说明": "View release notes for this version",
			"更新失败{code}：{error}": "Update failed{code}: {error}",
			"请查看下方输出": "See the output below",
			"更新到 v{version}": "Update to v{version}",
			"版本更新记录": "Release notes",
			"拉取失败": "Fetch failed",
			"（官方GitHub最多拉取10个版本）": "(Official GitHub fetches up to 10 versions)",
			"正在获取版本记录…": "Loading release notes…",
			"暂无版本记录": "No release notes",
			"最新": "Latest",
			"开发者预览版（桌面端不安装）": "Developer preview (not installed by the desktop app)",
			"收起描述": "Collapse description",
			"展开描述": "Expand description",
			"拉取成功": "Fetch succeeded",
			"{phase}：{result}{code}": "{phase}: {result}{code}",
			"页面会在新版本就绪后自动刷新（关闭设置面板也会继续检测）。": "This page refreshes automatically once the new version is ready (detection continues even if you close settings).",
			// 重启看门狗（客户端侧）：服务已就绪 → 自动刷新当前标签页；就绪失败 → 提示手动处理。
		};
		const ZH_TRANSLATIONS = Object.fromEntries(Object.keys(EN_TRANSLATIONS).map((key) => [key, key]));
		const DICT = { zh: ZH_TRANSLATIONS, en: EN_TRANSLATIONS };

		/* ───────────── 「关于」导航图标 + 小型订阅 store ─────────────
		 * 旧实现通过查询宿主 DOM 并 MutationObserver 追加红点，依赖内部类名且污染宿主节点。
		 * 现在使用宿主官方的 settings.section.icon 槽渲染图标，红点完全在组件内绘制；
		 * store 让「关于」页与设置导航图标共享“插件是否有新版”状态。 */
		const pluginUpdateStore = createFlatStore(false);
		function AboutIcon({ size = 16, active = false } = {}) {
			useLocaleRevision();
			const hasUpdate = useStoreValue(pluginUpdateStore);
			useEffect(() => {
				let alive = true;
				const refresh = () => {
					fetchJson(ENDPOINT + "/plugin", { cache: "no-store" }, 15000)
						.then((data) => {
							if (alive && data && typeof data.version === "string") pluginUpdateStore.set(data.updateAvailable === true);
						})
						.catch(() => { /* 导航图标保持上次状态，不打扰用户 */ });
				};
				refresh();
				const timer = setInterval(refresh, 10 * 60 * 1000);
				return () => {
					alive = false;
					clearInterval(timer);
				};
			}, []);
			const edge = Number.isFinite(size) && size > 0 ? size : 16;
			return h("span", {
				className: "dsh-about-nav-icon",
				"data-active": active ? "true" : undefined,
				style: { width: edge + "px", height: edge + "px" }
			},
				h("svg", { viewBox: "0 0 50 50", width: edge, height: edge, "aria-hidden": "true", focusable: "false" },
					h("path", { d: LOGO_PATH })
				),
				hasUpdate ? h("span", {
					className: "dsh-about-nav-icon-dot",
					role: "img",
					title: "dsh-about 有新版本可更新",
					"aria-label": "dsh-about 有新版本可更新"
				}) : null
			);
		}

		/* ───────────── 版本记录渲染（轻量 Markdown 子集，输出 React 元素） ───────────── */
		/** 取 release body 的中文部分（官方正文为「中文 | English」双段，中文在前）。 */
		function zhPart(body) {
			// 无英文段时兜底取「中文标题至文末」，避免把目录行等前言一起展示
			const enIdx = body.search(/<h3[^>]*id="en[^"]*"/);
			const cnIdx = body.search(/<h3[^>]*id="cn[^"]*"/);
			let zh;
			if (enIdx !== -1) zh = body.slice(0, enIdx);
			else if (cnIdx !== -1) zh = body.slice(cnIdx);
			else zh = body;
			return zh
				.replace(/^\[中文\][^\n]*(?:\n|$)/, "")
				.replace(/\r?\n---\s*$/, "");
		}

		/** 行内样式：先解析 [文本](链接)，再在纯文本里解析 **粗体**；
		 * 仅 http/https 链接渲染为可点击，其余原样显示。 */
		function inline(line) {
			const out = [];
			for (const node of linkify(line, 0)) {
				if (typeof node === "string") out.push(...splitBold(node, out.length));
				else out.push(node);
			}
			return out;
		}
		/** 把纯文本按 **粗体** 拆分；配对不完整时退化为原文（星号可见，无安全影响）。 */
		function splitBold(text, keyBase) {
			return text
				.split(/\*\*(.+?)\*\*/g)
				.map((part, i) => (i % 2 === 1 ? h("strong", { key: "b" + keyBase + "-" + i }, part) : part));
		}
		/** 把文本中的 Markdown 链接 [文本](url) 转为安全的 React 节点
		 * （URL 支持一对嵌套括号；仍以 ^https?:// 白名单为准）。 */
		function linkify(text, keyBase) {
			const nodes = [];
			const re = /\[([^\]]+)\]\(([^\s)]+(?:\([^\s)]*\)[^\s)]*)*)\)/g;
			let last = 0;
			let match;
			let k = 0;
			while ((match = re.exec(text)) !== null) {
				if (match.index > last) nodes.push(text.slice(last, match.index));
				if (/^https?:\/\//i.test(match[2])) {
					// 链接文本内同样支持 **粗体**
					nodes.push(h("a", { key: keyBase + "-a" + k, href: match[2], target: "_blank", rel: "noreferrer" }, ...splitBold(match[1], keyBase + "-l" + k)));
				} else {
					// 相对路径等非 http(s) 链接在设置页内点击无意义，按原文显示
					nodes.push(match[0]);
				}
				k += 1;
				last = match.index + match[0].length;
			}
			if (last < text.length) nodes.push(text.slice(last));
			return nodes;
		}

		/** 识别标题行（Markdown `### ` 或 HTML `<h3 …>…</h3>`），返回 (级别, 文本)。 */
		function headingLevel(line) {
			const md = /^(#{2,4})\s+(.*)$/.exec(line);
			if (md !== null) return [md[1].length, md[2]];
			const html = /^<h3[^>]*>(.*)<\/h3>$/.exec(line.trim());
			if (html !== null) return [4, html[1]];
			return null;
		}

		/** 将中文 release body 渲染为 React 元素列表（标题 / 列表 / 段落）。 */
		function renderReleaseBody(body) {
			// 兜底：body 非字符串（缓存污染/接口异常）时渲染为空，避免 TypeError
			if (typeof body !== "string" || body === "") return [];
			const out = [];
			let list = null;
			const flushList = () => {
				if (list !== null) {
					out.push(h("ul", { key: "ul-" + out.length }, ...list));
					list = null;
				}
			};
			for (const raw of String(zhPart(body) || "").split("\n")) {
				const line = raw.trim();
				if (line === "") {
					flushList();
					continue;
				}
				const bullet = /^[-*]\s+(.*)$/.exec(line);
				if (bullet !== null) {
					if (list === null) list = [];
					list.push(h("li", { key: "li-" + list.length }, ...inline(bullet[1])));
					continue;
				}
				flushList();
				const level = headingLevel(line);
				if (level !== null) {
					out.push(h(level[0] >= 4 ? "h5" : "h4", { className: "dsh-about-release-h", key: "h-" + out.length }, ...inline(level[1])));
				} else {
					out.push(h("p", { key: "p-" + out.length }, ...inline(line)));
				}
			}
			flushList();
			return out;
		}

		/* ───────────── 预发布分级标签（alpha 开发者预览版 / beta 测试版 / rc 预览版） ───────────── */
		/** 分级警告条（alpha 高风险红 / beta 中风险橙）。kind 为空返回 null。
		 *  只含版本本身的风险提示；「插件兼容性」由 compatWarn 单独、通用地提示。 */
		function kindWarn(kind) {
			if (kind === "alpha") {
				return h("div", { className: "dsh-about-prerelease-warn" },
					"⚠ 开发者预览版（alpha）：包含未完成功能，可能不稳定或破坏现有数据，仅建议在测试环境使用。"
				);
			}
			if (kind === "beta") {
				return h("div", { className: "dsh-about-prerelease-warn dsh-about-prerelease-warn-beta" },
					"⚠ Beta 测试版：功能基本完成，但可能存在缺陷，升级前请确认已备份。"
				);
			}
			return null;
		}
		/** 通用插件兼容性警告：任何版本更新（含稳定版）都提示可能与插件不兼容。 */
		function compatWarn() {
			return h("div", { className: "dsh-about-prerelease-warn dsh-about-prerelease-warn-beta" },
				"⚠ 版本更新后可能与某些插件不兼容，建议先关闭并退出所有插件再安装。"
			);
		}
		/** 版本列表条目旁的分级角标（与 npm tag 角标区分，视觉上更醒目）。 */
		function kindBadge(kind) {
			if (kind === "alpha") return h("span", { className: "dsh-about-badge-alpha", key: "kind-alpha" }, "开发者预览版");
			if (kind === "beta") return h("span", { className: "dsh-about-badge-beta", key: "kind-beta" }, "Beta 测试版");
			if (kind === "rc") return h("span", { className: "dsh-about-release-badge", key: "kind-rc" }, "预览版");
			return null;
		}

		/** 弹窗打开时的默认选中项：优先 latest（npm 稳定发布），其次最高 rc，
		 *  再退到任何「npm 已发布」的版本。
		 *  起因（Windows 侧验证发现）：旧实现只 setSelectedVersion(null)，
		 *  而「安装所选版本」按钮是 disabled:!selectedVersion —— 弹窗一打开按钮就是灰的，
		 *  用户直接点它没有任何反应，很容易误判为「按钮坏了」。
		 *  Node 兼容性（宿主新下发 nodeCompatible）：优先挑当前 Node 能装的版本；
		 *  一个能装的都没有时才退回原顺序，让用户看到「为什么都装不了」而不是按钮莫名的灰。 */
		function pickDefaultVersion(list) {
			if (!Array.isArray(list) || list.length === 0) return null;
			const installable = list.filter((v) => v && typeof v.version === "string" && v.onNpm !== false);
			const pool = installable.length > 0 ? installable : list.filter((v) => v && typeof v.version === "string");
			if (pool.length === 0) return null;
			const compatible = pool.filter((v) => v.nodeCompatible !== false);
			const preferred = compatible.length > 0 ? compatible : pool;
			// list 已按版本降序；带 "latest" 标签的就是 npm 的稳定发布
			const stable = preferred.find((v) => Array.isArray(v.tags) && v.tags.includes("latest"));
			if (stable !== undefined) return stable.version;
			const rc = preferred.find((v) => v.kind === "rc");
			if (rc !== undefined) return rc.version;
			return preferred[0].version;
		}

		/** 旧宿主/半更新响应可能缺字段：统一归一化，避免渲染时抛 TypeError。 */
		function normalizeVersionList(value) {
			if (!Array.isArray(value)) return [];
			return value
				.filter((entry) => entry && typeof entry === "object" && typeof entry.version === "string" && entry.version !== "")
				.map((entry) => ({
					...entry,
					version: entry.version,
					tags: Array.isArray(entry.tags) ? entry.tags.filter((tag) => typeof tag === "string") : [],
					kind: typeof entry.kind === "string" ? entry.kind : null,
					onNpm: entry.onNpm !== false,
					nodeCompatible: entry.nodeCompatible,
					nodeRange: typeof entry.nodeRange === "string" ? entry.nodeRange : null
				}));
		}
		function normalizeCompatibilityWarnings(value) {
			if (!Array.isArray(value)) return [];
			return value
				.filter((warning) => warning && typeof warning === "object")
				.map((warning) => warning.plugin
					? { ...warning, mismatches: Array.isArray(warning.mismatches) ? warning.mismatches.map(String) : [] }
					: warning);
		}
		function normalizeSourceState(data) {
			const sources = Array.isArray(data && data.sources)
				? data.sources.filter((source) => source && typeof source === "object" && typeof source.id === "string")
				: [];
			return {
				current: typeof (data && data.current) === "string" ? data.current : "",
				resolvedHost: typeof (data && data.resolvedHost) === "string" ? data.resolvedHost : "",
				sources
			};
		}
		function compatibilityWarningsText(warnings) {
			if (!Array.isArray(warnings)) return "";
			return warnings.map((warning) => {
				if (!warning || typeof warning !== "object") return "";
				if (warning.plugin) {
					const mismatches = Array.isArray(warning.mismatches) ? warning.mismatches.join("; ") : "";
					return `${warning.plugin}@${warning.version ?? "?"}: ${mismatches}`;
				}
				return String(warning.error ?? "");
			}).filter((text) => text !== "").join("; ");
		}

		const UPDATE_STAGES = {
			launching: "启动更新任务", preflight: "隔离预检", "checking-npm": "检查 npm",
			snapshotting: "保存当前版本", installing: "安装", verifying: "校验 DSH 命令",
			retrying: "重试安装", "rolling-back": "恢复旧版", "arming-restart": "准备重启",
			interrupted: "更新中断", failed: "更新失败", "plugin-update": "安装 dsh-about",
			"preflight-node": "校验 Node 版本", "preflight-install": "隔离安装",
			"preflight-registry-fallback": "切换官方源重试",
			"preflight-cli": "隔离校验 DSH 命令", "preflight-web": "隔离检查 Web 启动",
			install: "正式 npm 安装", cli: "正式 CLI 校验"
		};
		/** 阶段名是可见文案；单独翻译以便拼接（如“失败阶段：…”）时也能命中字典。 */
		function stageLabel(stage) {
			return L(UPDATE_STAGES[stage] || stage || "未知");
		}

		function formatUpdateFailure(report) {
			const targetName = (report.kind === "plugin" ? "dsh-about" : "DSH");
			const targetVer = report.target ? " " + report.target : " " + L("未知版本");
			const lines = [
				L("【{target} 更新失败诊断报告与修复请求】", { target: targetName }),
				L("我在尝试更新 {target} 到 {version} 时校验未通过，系统已安全回退。请根据以下报错信息与依赖排查并修复：", { target: targetName, version: report.target || L("新版本") }),
				"",
				L("【基本信息】"),
				L("目标：{target}{version}", { target: targetName, version: targetVer }),
				report.currentVersion && L("更新前版本：{version}", { version: report.currentVersion }),
				report.finishedAt && L("时间：{time}", { time: new Date(report.finishedAt).toLocaleString() }),
				report.id && L("任务编号：{id}", { id: report.id }),
				L("失败阶段：{stage}", { stage: stageLabel(report.stage) }),
				report.rolledBack === true && L("已恢复到 {version}", { version: report.installedVersion || L("旧版") }),
				report.stage === "preflight" && L("正式安装保持原有版本"),
				report.needsRecovery && L("更新需要恢复"),
				report.restartError && L("重启结果：{error}", { error: report.restartError }),
				"",
				L("【错误概要】"),
				report.summary,
				report.hint && L("修复建议：{hint}", { hint: report.hint }),
				"",
				L("【各阶段检查结果】")
			].filter(Boolean);
			for (const check of report.checks || []) {
				lines.push("", L("{phase}：{result}{code}", {
					phase: stageLabel(check.phase),
					result: check.ok ? L("通过") : check.timedOut ? L("超时") : L("失败"),
					code: check.code == null ? "" : L("（退出码 {code}）", { code: check.code })
				}));
				if (check.dependency) lines.push(L("实际依赖：{dependency}", { dependency: check.dependency.name + (check.dependency.version ? "@" + check.dependency.version : "") }));
				if (check.reason) lines.push(L("原因：{reason}", { reason: check.reason }));
				if (check.error && !check.output?.includes(check.error)) lines.push(L("核心报错：{error}", { error: check.error }));
				if (check.output) lines.push(check.output.trimEnd());
			}
			if (report.output && (!(report.checks || []).length || report.needsRecovery)) lines.push("", L("【详细输出日志】"), report.output.trimEnd());
			return lines.join("\n");
		}

		/* ───────────── 「关于」分区组件 ───────────── */
		function AboutSection(sectionProps) {
			/** 宿主 settings.section 自动下发的离开动作：关闭设置面板（或离开 Plugins 页面）。 */
			const closeSettings = sectionProps && typeof sectionProps.close === "function" ? sectionProps.close : null;
			useLocaleRevision();
			const [info, setInfo] = useState(null);
			const [describeError, setDescribeError] = useState(null);
			const [checking, setChecking] = useState(false);
			const [snapshot, setSnapshot] = useState(null);
			const [installing, setInstalling] = useState(false);
			const [updateResult, setUpdateResult] = useState(null);
			const [lastFailure, setLastFailure] = useState(null);
			const [failureDialogOpen, setFailureDialogOpen] = useState(false);
			const [failureDetail, setFailureDetail] = useState(null);
			const [failureHistory, setFailureHistory] = useState(null);
			const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
			const [failureHistoryBusy, setFailureHistoryBusy] = useState(false);
			const [failureHistoryError, setFailureHistoryError] = useState(null);
			const [copyStatus, setCopyStatus] = useState(null);
			const [pickerOpen, setPickerOpen] = useState(false);
			const [versions, setVersions] = useState(null);
			const [versionsError, setVersionsError] = useState(null);
			const [selectedVersion, setSelectedVersion] = useState(null);
			const [restarting, setRestarting] = useState(false);
			/** 版本更新记录中已展开描述的版本集合（手风琴：点击头部展开/收起）。 */
			const [expandedReleases, setExpandedReleases] = useState(() => new Set());
			const [restartDone, setRestartDone] = useState(false);
			const [restartFailed, setRestartFailed] = useState(false);
			/** 安装成功但宿主未能布防自动重启（restarting:false 响应）。 */
			const [manualRestartNeeded, setManualRestartNeeded] = useState(false);
			/** 宿主回报的「自动重启布防失败」原因（describe.restartArmed === false 且
			 *  lastRestartError 非空）。有值时立刻转手动重启提示，不再空等 60 次轮询。 */
			const [restartReason, setRestartReason] = useState(null);
			/** 本次安装中宿主自动修复了 npm 12 的 install-scripts 拦截（selfHealed:true）。 */
			const [selfHealed, setSelfHealed] = useState(false);
			const [compatibilityWarnings, setCompatibilityWarnings] = useState([]);
			const [compatDetailsOpen, setCompatDetailsOpen] = useState(false);
			const [updateProgress, setUpdateProgress] = useState(null);
			const updateJobRef = useRef(null);
			const updateSubmissionRef = useRef(null);
			const handledUpdateRef = useRef(null);
			/** 本标签页是否发起/持有当前更新（只有发起页才自动刷新）。 */
			const updateOwnedRef = useRef(false);
			/** 本标签页当前更新尝试的 attempt id（跨 reload 由 sessionStorage/watch 恢复）。 */
			const updateAttemptRef = useRef(null);
			const [releases, setReleases] = useState(null);
			const [refreshing, setRefreshing] = useState(false);
			const [failBadge, setFailBadge] = useState(false);
			const [successShow, setSuccessShow] = useState(false);
			/** 更新源：源列表（含 label/host）、当前选中、各源延迟检测结果、检测中标记。 */
			const [sourceState, setSourceState] = useState(null); // { current, resolvedHost, sources: [...] }
			const [sourceError, setSourceError] = useState(null);
			const [pings, setPings] = useState(null); // { [sourceId]: { ok, ms, error } }
			/** 正在检测延迟的源集合（{ [sourceId]: true }）：各源独立，可同时并行检测。 */
			const [pingingSrcs, setPingingSrcs] = useState({});
			const [savingSource, setSavingSource] = useState(false);
			/** GitHub 认证：是否已配置、是否来自环境变量、掩码（宿主只回掩码，绝不明文）。 */
			const [authState, setAuthState] = useState(null); // { configured, fromEnv, masked }
			/** 认证输入框草稿（保存成功后清空；未保存也能直接「测试连接」）。 */
			const [tokenDraft, setTokenDraft] = useState("");
			const [savingToken, setSavingToken] = useState(false);
			const [testingAuth, setTestingAuth] = useState(false);
			/** 「测试连接」结果：{ ok, status, limit, remaining, resetAt, error }。 */
			const [authTest, setAuthTest] = useState(null);
			const [authError, setAuthError] = useState(null);
			/** 认证二级窗口是否打开，以及窗口内选中的选项："device" 在线认证 | "custom" 令牌认证。 */
			const [authDialogOpen, setAuthDialogOpen] = useState(false);
			const authButtonRef = useRef(null);
			const authOverlayRef = useRef(null);
			const authOriginRectRef = useRef(null);
			const authMorphPromiseRef = useRef(null);
			const authMorphBusyRef = useRef(false);
			const authAnimationsRef = useRef({ dialog: { current: null }, overlay: { current: null } });
			const [authPanel, setAuthPanel] = useState(null);
			/** 在线认证（设备码）流程态：idle | starting | waiting | authorized | expired | denied | error。 */
			const [deviceState, setDeviceState] = useState("idle");
			/** 宿主下发的一次性码与验证页地址（device_code 留在宿主，前端只拿给人看的这两样）。 */
			const [deviceInfo, setDeviceInfo] = useState(null); // { userCode, verificationUri, expiresIn }
			const [deviceError, setDeviceError] = useState(null);
			/** 未配置 OAuth App 的 client_id 时的注册指引（入口地址由宿主下发，前端不写死）。 */
			const [deviceSetup, setDeviceSetup] = useState(null); // { error, setupUrl }
			const [copiedCode, setCopiedCode] = useState(false);
			/** 设备码流程请求序号：收起/取消后，迟到的 start 响应不得把状态改回 waiting。 */
			const deviceSeqRef = useRef(0);
			/** 下拉是否展开。 */
			const [sourceOpen, setSourceOpen] = useState(false);
			/** 收起时保留菜单内容，由容器高度裁切，动画结束后卸载。 */
			const [sourceClosing, setSourceClosing] = useState(false);
			const successTimerRef = useRef(null);
			/** 下拉收起动画计时：动画结束后卸载菜单 DOM。 */
			const sourceCloseTimerRef = useRef(null);
			const historyButtonRef = useRef(null);
			const historyOverlayRef = useRef(null);
			const historyOriginRectRef = useRef(null);
			const historyMorphPromiseRef = useRef(null);
			const historyMorphBusyRef = useRef(false);
			const historyAnimationsRef = useRef({ dialog: { current: null }, overlay: { current: null } });
			/** 版本记录各正文元素（version → body 元素）：展开动画量 scrollHeight 用。 */
			const releaseBodyEls = useRef(new Map());
			const releaseAnimationsRef = useRef(new Map());
			/** 卸载标志：组件卸载后不再落任何 setState（刷新由模块级看门狗负责，与此无关）。 */
			const mountedRef = useRef(true);
			/** /versions 请求序号：丢弃过期响应，防止旧错误压过新成功数据。 */
			const versionsSeqRef = useRef(0);
			/** /ping 按源独立的请求序号：同一源在测时忽略重入，不同源可并行且各自丢弃过期响应。 */
			const pingSeqMapRef = useRef({});
			const pingSeqCounterRef = useRef(0);
			/** /ping 客户端超时：宿主侧 15s 探测超时，再留 5s 网络余量。 */
			const PING_CLIENT_TIMEOUT_MS = 20_000;
			const dialogRef = useRef(null);
			const failureDialogRef = useRef(null);
			const historyDialogRef = useRef(null);
			/** 感叹号与悬停预览：用实测视口坐标定位，避开设置面板的 overflow 裁剪。 */
			const bangRef = useRef(null);
			const bangMenuRef = useRef(null);
			const bangListRef = useRef(null);
			/** 报错历史请求的并发闸门：state 在闭包里可能滞后，用 ref 保证同一时刻只发一次。 */
			const failureHistoryBusyRef = useRef(false);
			/** 请求进行中又收到刷新请求时，结束后自动补拉一次，避免漏掉最新失败。 */
			const failureHistoryPendingRef = useRef(false);
			/** 后台更新任务的状态兜底：提交后 90 秒仍未确认/无法断定额度时解除卡死的“正在更新…”。 */
			const updateDeadlineRef = useRef(null);
			/** 连续 /update-status 请求失败（宿主重启/消失）的起算时刻。 */
			const updateFailureSinceRef = useRef(0);
			/** 设备码授权在客户端的绝对过期时刻与连续轮询失败次数。 */
			const deviceExpiryRef = useRef(0);
			const deviceFailuresRef = useRef(0);

			/* ── 本插件自身的版本状态（插件版本行 + 导航红点共用） ── */
			const [pluginInfo, setPluginInfo] = useState(null);
			const [pluginInfoError, setPluginInfoError] = useState(null);
			const pluginSeqRef = useRef(0);
			/** 刷新版本记录/插件版本的进行中标记与排队标记（避免保存 token 后因 refreshing 闭包被跳过）。 */
			const refreshingRef = useRef(false);
			const pendingRefreshRef = useRef(false);
			/** /releases 与 /auth 的请求序号：慢的旧响应不得覆盖更新后的数据。 */
			const releasesSeqRef = useRef(0);
			const authSeqRef = useRef(0);
			const sourceSwitchSeqRef = useRef(0);
			const authDialogRef = useRef(null);
			useFocusTrap(dialogRef, pickerOpen);
			useFocusTrap(authDialogRef, authDialogOpen);
			useFocusTrap(failureDialogRef, failureDialogOpen);
			/** 官方打包桌面端（宿主 /describe 下发 desktop.managed）：DSH 由桌面应用管理，
			 *  本页只保留版本/更新记录等信息，不提供任何 DSH 安装操作。旧宿主没有该字段时为 false。
			 *
			 *  /describe 返回前是「未知」：此时不能按 npm 宿主渲染更新区，否则官方桌面端
			 *  首帧会闪一下「检查更新」并发一次无用的 /failure-history。describe 失败时退回
			 *  npm 宿主渲染（保持旧行为，避免 Linux 上描述接口临时故障就整块更新区消失）。 */
			const desktopKnown = info !== null || describeError !== null;
			const desktopManaged = info?.desktop?.managed === true;
			const npmMode = desktopKnown && !desktopManaged;
			useEffect(() => {
				// describe 明确告诉我们这是桌面端时，任何在「未知态」窗口里打开的
				// 更新弹窗都必须收起；否则更新区没了，弹窗还浮在页面上。
				if (!desktopKnown || !desktopManaged) return;
				setPickerOpen(false);
				setHistoryMenuOpen(false);
				setFailureDialogOpen(false);
				setFailureDetail(null);
			}, [desktopKnown, desktopManaged]);
			useEffect(() => {
				// 兼容 React StrictMode 双挂载：挂载时重置，卸载时清理
				mountedRef.current = true;
				return () => {
					mountedRef.current = false;
					if (successTimerRef.current !== null) {
						clearTimeout(successTimerRef.current);
						successTimerRef.current = null;
					}
					if (sourceCloseTimerRef.current !== null) {
						clearTimeout(sourceCloseTimerRef.current);
						sourceCloseTimerRef.current = null;
					}
					if (updateDeadlineRef.current !== null) {
						clearTimeout(updateDeadlineRef.current);
						updateDeadlineRef.current = null;
					}
					// 重挂载（切页/开合设置中心）时重置延迟检测与下拉的瞬态，避免脏状态残留
					setSourceOpen(false);
					setPingingSrcs({});
					pingSeqMapRef.current = {}; // 使旧请求的回调全部失效
					pingSeqCounterRef.current += 1;
					releaseBodyEls.current.clear();
				};
			}, []);
			useEffect(() => {
				// 订阅模块级重启看门狗：弹窗只负责**显示**，不负责刷新。
				// 这样即使用户关掉设置面板、切到别的分区，看门狗依然会在新版本就绪时
				// 刷新页面；重新打开「关于」也能立刻看到真实的“正在重启/已完成”状态，
				// 而不是从 sessionStorage 里 replay 一段旧流程。
				return subscribeRestartWatch((snapshot) => {
					if (!mountedRef.current) return;
					// 插件更新已改为跳转官方插件页面，本页不再展示插件自更新的重启状态。
					if (snapshot.meta !== null && snapshot.meta.kind === "plugin") return;
					if (snapshot.state === "ready") {
						setRestartDone(true);
						setRestarting(false);
						return;
					}
					if (snapshot.state === "failed") {
						setRestarting(false);
						if (snapshot.reason === "restart-failed" && typeof snapshot.detail === "string" && snapshot.detail !== "") {
							setRestartReason(snapshot.detail);
							setManualRestartNeeded(true);
						} else {
							setRestartFailed(true);
						}
					}
				});
			}, []);
			useEffect(() => {
				let alive = true;
				fetchJson(ENDPOINT + "/describe", { cache: "no-store" }, 15000)
					.then((data) => {
						if (!alive) return;
						if (data && data.ok) setInfo(data);
						else setDescribeError(String((data && data.error) || "describe 响应异常"));
					})
					.catch((error) => {
						if (alive) setDescribeError(requestErrorMessage(error));
					});
				return () => {
					alive = false;
				};
			}, []);

			useEffect(() => {
				// 桌面端不渲染兼容性提示、不提供更新源选择，对应请求也不必发。
				// describe 返回前是未知态，同样先不发，等 npmMode 明确后再拉。
				if (!npmMode) return undefined;
				let alive = true;
				let lastLoad = 0;
				const load = (force = false) => {
					if (!alive || !force && Date.now() - lastLoad < 15000) return;
					lastLoad = Date.now();
					fetchJson(ENDPOINT + "/compatibility", { cache: "no-store" }, 15000).then((d) => {
						if (alive && d && d.ok) setCompatibilityWarnings(normalizeCompatibilityWarnings(d.warnings));
					}).catch(() => {});
				};
				// 官方插件栏的增删改不会重挂「关于」页：切回页面/定时刷新一次，
				// 避免用户修好插件后这里仍保留旧的兼容性提示。
				const onFocus = () => load(true);
				const onVisibility = () => { if (document.visibilityState === "visible") load(true); };
				load(true);
				window.addEventListener("focus", onFocus);
				document.addEventListener("visibilitychange", onVisibility);
				const timer = setInterval(() => { if (document.visibilityState === "visible") load(); }, 30000);
				return () => {
					alive = false;
					clearInterval(timer);
					window.removeEventListener("focus", onFocus);
					document.removeEventListener("visibilitychange", onVisibility);
				};
			}, [npmMode]);
			useEffect(() => {
				if (!npmMode) return undefined;
				let alive = true;
				fetchJson(ENDPOINT + "/source", { cache: "no-store" }, 15000)
					.then((data) => {
						if (!alive) return;
						if (data && data.ok) {
							setSourceState(normalizeSourceState(data));
							setSourceError(null);
						} else {
							setSourceError(String((data && data.error) || "获取更新源失败"));
						}
					})
					.catch((error) => {
						if (alive) setSourceError(requestErrorMessage(error));
					});
				return () => {
					alive = false;
				};
			}, [npmMode]);
			useEffect(() => {
				let alive = true;
				const seq = ++authSeqRef.current;
				fetchJson(ENDPOINT + "/auth", { cache: "no-store" }, 15000)
					.then((data) => {
						if (!alive || seq !== authSeqRef.current) return;
						if (data && data.ok) {
							setAuthState({
								configured: data.configured === true,
								fromEnv: data.fromEnv === true,
								masked: typeof data.masked === "string" ? data.masked : "",
								// 「在线认证」是否可用（宿主是否配了 OAuth App 的 client_id）
								deviceAvailable: data.deviceAvailable === true
							});
							setAuthError(null);
						} else {
							setAuthError(String((data && data.error) || "获取认证状态失败"));
						}
					})
					.catch((error) => {
						if (alive && seq === authSeqRef.current) setAuthError(requestErrorMessage(error));
					});
				return () => {
					alive = false;
				};
			}, []);
			/** 拉取成功：弹出苹果支付风格的「拉取成功」对勾动画浮层。 */
			const showSuccess = () => {
				setSuccessShow(true);
				if (successTimerRef.current !== null) clearTimeout(successTimerRef.current);
				successTimerRef.current = setTimeout(() => setSuccessShow(false), 1800);
			};

			/** 把 /releases 响应落到界面状态：成功弹对勾，失败亮红标并尽量保留旧内容。 */
			const applyReleasesResult = (data) => {
				if (data && data.ok === true) {
					const list = Array.isArray(data.releases) ? data.releases.filter((release) => release && typeof release === "object") : [];
					setReleases({ ok: true, releases: list });
					setFailBadge(false);
					if (data.fresh === true) showSuccess();
					return;
				}
				setFailBadge(true);
				const fallback = data && Array.isArray(data.releases) ? data.releases.filter((release) => release && typeof release === "object") : [];
				if (fallback.length > 0) setReleases({ ok: true, releases: fallback });
				else setReleases({ ok: false, error: String((data && data.error) || "获取版本记录失败"), releases: [] });
			};

			/** 网络请求本身失败（没拿到任何响应）：亮红标并保留页面已展示的内容。 */
			const markFetchFailed = () => {
				setFailBadge(true);
				setReleases((prev) =>
					prev !== null && Array.isArray(prev.releases) && prev.releases.length > 0
						? prev
						: { ok: false, error: "网络请求失败", releases: [] }
				);
			};

			/** 收起和重新展开时同步处理卸载计时器。 */
			const toggleSource = () => {
				if (!sourceOpen) {
					if (sourceCloseTimerRef.current !== null) {
						clearTimeout(sourceCloseTimerRef.current);
						sourceCloseTimerRef.current = null;
					}
					setSourceClosing(false);
					setSourceOpen(true);
					return;
				}
				if (motionReduced()) {
					setSourceOpen(false);
					setSourceClosing(false);
					return;
				}
				setSourceClosing(true);
				setSourceOpen(false);
				sourceCloseTimerRef.current = setTimeout(() => {
					sourceCloseTimerRef.current = null;
					setSourceClosing(false);
				}, 150); // 稍晚于 120ms 的收起动画，避免提前卸载。
			};

			/** 切换更新源：POST /source 持久化到宿主，成功后更新本地状态。 */
			const switchSource = (sourceId) => {
				if (savingSource || checking || sourceId === (sourceState && sourceState.current)) return;
				const seq = ++sourceSwitchSeqRef.current;
				setSavingSource(true);
				fetchJson(ENDPOINT + "/source", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ source: sourceId })
				}, 15000)
					.then((data) => {
						if (seq !== sourceSwitchSeqRef.current) return;
						if (!data || data.ok !== true) {
							setSourceError(String((data && data.error) || "切换更新源失败"));
							return;
						}
						// 成功后立即同步本地选中态（高亮/✓ 即时更新，不必重开下拉），并清掉历史错误
						setSourceState((prev) => {
							if (prev === null) return prev;
							return {
								...prev,
								current: data.current,
								resolvedHost: data.resolvedHost,
								sources: (prev.sources || []).map((s) => ({ ...s, host: s.id === data.current && data.resolvedHost ? data.resolvedHost : s.host }))
							};
						});
						setSourceError(null);
						// 版本检查/插件版本查询都按源工作；切源后刷新插件信息并清掉旧源检查结果。
						setSnapshot(null);
						loadPluginInfo(true);
					})
					.catch((error) => {
						if (seq === sourceSwitchSeqRef.current) setSourceError(requestErrorMessage(error));
					})
					.finally(() => {
						if (seq === sourceSwitchSeqRef.current) setSavingSource(false);
					});
			};

			/** 延迟检测：点击某源行上的「未检测」/延迟文本触发。
			 *  各源独立并行：同一源在测时忽略重入，其它源随时可以点；每个源有自己的序号与超时，
			 *  互不阻塞，也不再共用一把全局「检测中」锁。 */
			const pingSource = (sourceId) => {
				// 该源本身正在测（ref 同步判定，防同一源连点）时不重复发起请求
				if (pingSeqMapRef.current[sourceId] !== undefined) return;
				const seq = ++pingSeqCounterRef.current;
				pingSeqMapRef.current = { ...pingSeqMapRef.current, [sourceId]: seq };
				setPingingSrcs((prev) => ({ ...prev, [sourceId]: true }));
				setSourceError(null);
				const isCurrent = () => pingSeqMapRef.current[sourceId] === seq;
				let cleaned = false;
				const clearPinging = () => {
					if (!Object.is(pingSeqMapRef.current[sourceId], seq)) return;
					const nextSeq = { ...pingSeqMapRef.current };
					delete nextSeq[sourceId];
					pingSeqMapRef.current = nextSeq;
					setPingingSrcs((prev) => {
						if (!prev[sourceId]) return prev;
						const next = { ...prev };
						delete next[sourceId];
						return next;
					});
				};
				const cleanup = () => {
					if (cleaned) return;
					cleaned = true;
					clearPinging();
				};
				const timer = setTimeout(() => {
					// 客户端超时兜底：先作废本源的本次序号并解锁，再提示；
					// 其它源不受影响、仍可继续检测。
					if (!isCurrent()) return;
					cleaned = true;
					clearPinging();
					setPings((prev) => ({ ...(prev || {}), [sourceId]: { ok: false, ms: null, error: L("延迟检测超时，请重试") } }));
				}, PING_CLIENT_TIMEOUT_MS);
				fetchJson(ENDPOINT + "/ping", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ source: sourceId })
				}, 20000)
					.then((data) => {
						if (!isCurrent()) return; // 过期响应丢弃
						clearTimeout(timer);
						if (!data) {
							setSourceError("延迟检测失败：无响应");
							return;
						}
						// 传输层失败（宿主拒绝/异常）才报错；ping 自身的 ok=false（不可达）
						// 是正常检测结果，落到对应源行显示「不可达」
						if (data.error && data.source === undefined) {
							setSourceError(String(data.error));
							return;
						}
						if (data.source !== undefined && data.source !== null) {
							setPings((prev) => ({ ...(prev || {}), [data.source]: { ok: data.ok === true, ms: data.ms, error: data.error } }));
						}
						setSourceError(null);
					})
					.catch((error) => {
						if (!isCurrent()) return;
						clearTimeout(timer);
						const message = requestErrorMessage(error);
						setPings((prev) => ({ ...(prev || {}), [sourceId]: { ok: false, ms: null, error: message } }));
					})
					.finally(cleanup);
			};

			useEffect(() => {
				// DSH 本体更新状态只有 npm / CLI 宿主的界面消费；桌面端不轮询，
				// 也不让隐藏弹窗被外部任务状态顶开。
				if (!npmMode) return undefined;
				let alive = true;
				let pending = false;
				let lastPollAt = -Infinity;
				try {
					const storedJob = JSON.parse(sessionStorage.getItem("dsh-about-update-job") || "null");
					if (storedJob && typeof storedJob.id === "string") {
						updateJobRef.current = storedJob;
						// 本标签页有任务标记：它就是发起更新的标签页，可自动刷新。
						updateOwnedRef.current = true;
						if (typeof storedJob.attempt === "string" && storedJob.attempt !== "") updateAttemptRef.current = storedJob.attempt;
					}
				} catch { /* 损坏的标记按无任务处理 */ }
				try {
					const storedWatch = readStoredWatch();
					if (storedWatch && typeof storedWatch.attempt === "string" && storedWatch.attempt !== "") updateAttemptRef.current = storedWatch.attempt;
				} catch { /* 忽略 */ }
				const attemptOf = (data) => (data && typeof data.attempt === "string" && data.attempt !== "" ? data.attempt : null);
				/** 只有发起本次更新（或持有同 attempt 看门狗）的标签页才允许布防/自动刷新。 */
				const ownsAttempt = (data) => {
					const attempt = attemptOf(data);
					if (attempt !== null) {
						if (updateAttemptRef.current === attempt) return true;
						if (restartWatch !== null && restartWatch.meta.attempt === attempt) return true;
						const storedWatch = readStoredWatch();
						if (storedWatch !== null && storedWatch.attempt === attempt) return true;
						return false;
					}
					// 旧宿主不返回 attempt 时退回“本标签页发起/持有任务”。
					return updateOwnedRef.current || (updateJobRef.current !== null && updateJobRef.current.observed !== true);
				};
				const poll = async (force = false) => {
					// Stay aware of jobs submitted by another tab/host without polling
					// idle installations at the active-job frequency.
					if (!alive || pending || !force && !updateJobRef.current && !updateSubmissionRef.current && Date.now() - lastPollAt < 15000) return;
					pending = true;
					lastPollAt = Date.now();
					try {
						const data = await fetchJson(ENDPOINT + "/update-status", { cache: "no-store" }, 15000);
						if (!alive) return;
						if (!data || data.ok !== true) throw new Error("invalid update status");
						updateFailureSinceRef.current = 0;
						setLastFailure((current) => current?.id === data.lastFailure?.id && current?.finishedAt === data.lastFailure?.finishedAt
							? current : data.lastFailure || null);
						const submitted = updateSubmissionRef.current;
						if (data.inProgress && data.kind === "dsh") {
							// 另一个标签页/宿主发起的更新：统一复位旧弹窗状态，避免上一轮标志遮住新任务。
							const owns = ownsAttempt(data);
							const attempt = attemptOf(data) ?? updateAttemptRef.current ?? null;
							resetUpdateDialogState();
							setHistoryMenuOpen(false);
							setFailureDialogOpen(false);
							setFailureDetail(null);
							if (owns) {
								if (attempt !== null) updateAttemptRef.current = attempt;
								if (typeof data.hostNonce === "string") {
									armWhiteScreenGuard({ kind: "dsh", targetVersion: data.target, fromNonce: data.hostNonce, attempt });
								}
								updateJobRef.current = { id: data.id, version: data.target, attempt };
								try { sessionStorage.setItem("dsh-about-update-job", JSON.stringify(updateJobRef.current)); } catch {}
							} else {
								// 其它标签页只观察进度，不写任务标记、不布防、不自动刷新。
								updateJobRef.current = { id: data.id, version: data.target, attempt, observed: true };
							}
							setInstalling(true);
							setPickerOpen(true);
							setSelectedVersion(data.target);
							setUpdateProgress(data);
						} else if (data.kind !== "plugin" && data.result && typeof data.result === "object" && handledUpdateRef.current !== data.id &&
							(data.needsRecovery || updateJobRef.current?.id === data.id || submitted && data.target === submitted.version && data.startedAt >= submitted.at)) {
							const owns = ownsAttempt(data);
							const completed = restartCompletedFromPayload(data);
							const attempt = attemptOf(data) ?? (data.restart && typeof data.restart.attempt === "string" ? data.restart.attempt : null)
								?? updateAttemptRef.current ?? updateJobRef.current?.attempt ?? null;
							const completedFrom = typeof data.result.hostNonce === "string" && data.result.hostNonce !== ""
								? data.result.hostNonce
								: (data.restart && typeof data.restart.fromNonce === "string" && data.restart.fromNonce !== ""
									? data.restart.fromNonce
									: (typeof data.hostNonce === "string" ? data.hostNonce : null));
							// 其它标签页观察到“更新进入重启”：先显示进度，不标记已处理、不布防，
							// 等新宿主起来后再识别完成并给出手动刷新入口。
							if (!owns && data.kind === "dsh" && data.result.ok === true && data.result.restarting === true && !completed) {
								resetUpdateDialogState();
								setHistoryMenuOpen(false);
								setFailureDialogOpen(false);
								setFailureDetail(null);
								setPickerOpen(true);
								setSelectedVersion(data.target);
								setInstalling(false);
								setRestarting(true);
								return;
							}
							if (completed) {
								const fresh = pageIsAlreadyFresh(data.uptimeMs);
								handledUpdateRef.current = data.id;
								updateSubmissionRef.current = null;
								updateJobRef.current = null;
								try { sessionStorage.removeItem("dsh-about-update-job"); } catch {}
								if (fresh) {
									if (owns) disarmWhiteScreenGuard();
									updateOwnedRef.current = false;
									setInstalling(false);
									setRestarting(false);
									setRestartDone(false);
									setUpdateProgress(null);
									return;
								}
								const hasWatch = restartWatch !== null || readStoredWatch() !== null;
								if (owns && (hasWatch || completedFrom !== null)) {
									// 旧页面仍需刷新：保证看门狗属于本次 attempt，并保留它直到 /ready 确认。
									if (completedFrom !== null) {
										armWhiteScreenGuard({
											kind: data.kind, targetVersion: data.target, fromNonce: completedFrom,
											attempt, restarting: true
										});
									}
									updateOwnedRef.current = false;
									setInstalling(false);
									setRestarting(true);
									setUpdateProgress(null);
									return;
								}
								// 非发起标签页（或确实无法自动刷新）：不 reload，提示刷新页面。
								updateOwnedRef.current = false;
								resetUpdateDialogState();
								setHistoryMenuOpen(false);
								setFailureDialogOpen(false);
								setFailureDetail(null);
								setPickerOpen(true);
								setSelectedVersion(data.target);
								setInstalling(false);
								setRestartDone(true);
								return;
							}
							handledUpdateRef.current = data.id;
							updateSubmissionRef.current = null;
							updateJobRef.current = null;
							updateOwnedRef.current = false;
							try { sessionStorage.removeItem("dsh-about-update-job"); } catch {}
							resetUpdateDialogState();
							setHistoryMenuOpen(false);
							setFailureDialogOpen(false);
							setFailureDetail(null);
							setPickerOpen(true);
							setSelectedVersion(data.target);
							handleInstallResult({
								...data.result,
								id: data.id, tail: data.result.out, version: data.target,
								hostNonce: data.result.hostNonce ?? data.hostNonce
							}, data.target, { arm: owns, attempt });
						} else if (submitted && !data.inProgress && Date.now() - submitted.at > 90000 && !updateJobRef.current) {
							failUpdate(L("未能确认后台更新任务，请重试"));
						} else if (!submitted && !data.inProgress && updateJobRef.current?.id !== data.id) {
							updateJobRef.current = null;
							updateOwnedRef.current = false;
							setInstalling(false);
							setUpdateProgress(null);
							try { sessionStorage.removeItem("dsh-about-update-job"); } catch {}
						}
					} catch {
						// 宿主可能正在重启：保留一段宽限；持续无法取得状态时解除“正在更新…”以免永久卡死。
						const tracked = updateSubmissionRef.current !== null
							|| (updateJobRef.current !== null && updateJobRef.current.observed !== true);
						if (alive && tracked) {
							if (updateFailureSinceRef.current === 0) updateFailureSinceRef.current = Date.now();
							else if (Date.now() - updateFailureSinceRef.current > 120000) {
								// 连接不上正在重启的宿主是预期现象；保留看门狗，等新宿主就绪后刷新。
								failUpdate(L("无法连接后台更新任务，请刷新页面后重试"), { preserveWatch: true });
							}
						}
					}
					finally { pending = false; }
				};
				const onFocus = () => { void poll(true); };
				const onVisibility = () => { if (document.visibilityState === "visible") onFocus(); };
				poll();
				const timer = setInterval(poll, 1500);
				window.addEventListener("focus", onFocus);
				document.addEventListener("visibilitychange", onVisibility);
				return () => {
					alive = false;
					clearInterval(timer);
					window.removeEventListener("focus", onFocus);
					document.removeEventListener("visibilitychange", onVisibility);
				};
			}, [npmMode]);

			useEffect(() => {
				// 内容缓存与「每日门控」已移到宿主侧（落盘到 $DSH_HOME/dsh-about）。
				// 浏览器只发一次自动拉取请求：是否真的访问 GitHub、是否弹对勾，都由宿主
				// 按磁盘缓存状态决定，并用 fresh 字段标记本次是否为实时拉取。
				let alive = true;
				const seq = ++releasesSeqRef.current;
				fetchJson(ENDPOINT + "/releases", { cache: "no-store" }, 20000)
					.then((data) => {
						if (!alive || seq !== releasesSeqRef.current || !data) return;
						applyReleasesResult(data);
					})
					.catch(() => {
						if (!alive || seq !== releasesSeqRef.current) return;
						markFetchFailed();
					});
				return () => {
					alive = false;
				};
			}, []);

			// 版本记录正文按内容高度决定展开时长，以线性高度动画维持稳定的像素移动速度。
			useEffect(() => {
				const els = releaseBodyEls.current;
				for (const el of els.values()) {
					if (!el) continue;
					const version = el.dataset.rel;
					const open = expandedReleases.has(version);
					const fromHeight = el.getBoundingClientRect().height;
					const toHeight = open ? el.scrollHeight : 0;
					const previous = releaseAnimationsRef.current.get(version);
					previous?.cancel();
					if (previous) releaseAnimationsRef.current.delete(version);
					if (motionReduced() || Math.abs(toHeight - fromHeight) < 0.5 || typeof el.animate !== "function") {
						el.style.height = open ? "auto" : "0px";
						continue;
					}
					const duration = Math.max(1, Math.abs(toHeight - fromHeight) / RELEASE_PX_PER_MS);
					const animation = el.animate(
						[{ height: fromHeight + "px" }, { height: toHeight + "px" }],
						{ duration, easing: "linear", fill: "both" }
					);
					releaseAnimationsRef.current.set(version, animation);
					animation.finished.then(() => {
						if (releaseAnimationsRef.current.get(version) !== animation) return;
						releaseAnimationsRef.current.delete(version);
						animation.cancel();
						el.style.height = open ? "auto" : "0px";
					}).catch(() => {});
				}
			}, [expandedReleases, releases]);
			// 弹窗键盘与焦点：Escape 关闭（安装/重启进行中除外）；打开时把焦点移入对话框
			useEffect(() => {
				if (!pickerOpen) return;
				const onKey = (e) => {
					if (e.key === "Escape" && !installing && !restarting) setPickerOpen(false);
				};
				document.addEventListener("keydown", onKey);
				return () => document.removeEventListener("keydown", onKey);
			}, [pickerOpen, installing, restarting]);
			useEffect(() => {
				if (pickerOpen && dialogRef.current !== null) dialogRef.current.focus();
			}, [pickerOpen]);
			useEffect(() => {
				if (!failureDialogOpen) return;
				const onKey = (e) => {
					if (e.key === "Escape") {
						setFailureDialogOpen(false);
						setFailureDetail(null);
					}
				};
				document.addEventListener("keydown", onKey);
				return () => document.removeEventListener("keydown", onKey);
			}, [failureDialogOpen]);
			useEffect(() => {
				if (!failureDialogOpen) return;
				const previousFocus = document.activeElement;
				failureDialogRef.current?.focus();
				return () => {
					if (previousFocus?.isConnected) previousFocus.focus();
				};
			}, [failureDialogOpen]);

			/* ───────────── 本插件自身的版本与官方插件页面入口 ───────────── */

			/** 拉一次插件自身版本状态（force=true 绕过宿主的 5 分钟缓存）。 */
			const loadPluginInfo = (force) => {
				pluginSeqRef.current += 1;
				const seq = pluginSeqRef.current;
				fetchJson(PLUGIN_ENDPOINT + (force ? "?force=1" : ""), { cache: "no-store" }, 15000)
					.then((data) => {
						if (seq !== pluginSeqRef.current || !mountedRef.current) return;
						if (data && data.version) {
							setPluginInfo(data);
							pluginUpdateStore.set(data.updateAvailable === true);
							setPluginInfoError(null);
						} else {
							setPluginInfoError(String((data && data.error) || "获取插件版本失败"));
						}
					})
					.catch((error) => {
						if (seq !== pluginSeqRef.current || !mountedRef.current) return;
						setPluginInfoError(requestErrorMessage(error));
					});
			};

			useEffect(() => {
				loadPluginInfo(false);
				// 十分钟后台刷新一次：不必等重开设置页，红点也能自己更新
				const timer = setInterval(() => loadPluginInfo(false), 10 * 60 * 1000);
				return () => clearInterval(timer);
			}, []);

			const pluginHasUpdate = Boolean(pluginInfo && pluginInfo.updateAvailable);
			/** 本地 link:/file: 安装（开发态）：仍可前往官方插件页面查看。 */
			const pluginIsLocal = Boolean(pluginInfo && pluginInfo.installMode === "local");

			// 「关于」导航红点跟随「有无新版开发版」
			useEffect(() => {
				pluginUpdateStore.set(pluginHasUpdate);
			}, [pluginHasUpdate]);

			/** 点版本号：跳转到官方插件页面（Plugins → dsh-about），由官方执行更新。
			 *  本插件不再自行调用 /plugin-update：官方页面与插件市场共用同一套安装/更新校验，版本更统一。
			 *  旧宿主没有 pluginNavigation 服务时，退到插件的 GitHub 项目页。 */
			const onPluginVersionClick = () => {
				// 跳转官方插件页面前先收起本页的所有弹窗（尤其认证二级窗口），
				// 否则它作为 fixed 浮层会残留在官方插件页面上。
				if (authDialogOpen) closeAuthDialog();
				setPickerOpen(false);
				setHistoryMenuOpen(false);
				setFailureDialogOpen(false);
				setFailureDetail(null);
				const navigation = runtimeCtx && typeof runtimeCtx.get === "function" ? runtimeCtx.get("pluginNavigation") : null;
				if (navigation && typeof navigation.openBundle === "function") {
					navigation.openBundle(PLUGIN_PKG);
				} else {
					window.open(PLUGIN_REPO, "_blank", "noreferrer");
				}
				// 宿主下发的 close() 才能真正关闭设置界面，让用户直接看到官方插件页面。
				if (typeof closeSettings === "function") {
					try { closeSettings(); } catch { /* 旧宿主不提供 close 时忽略 */ }
				}
			};

			const copyFailure = async (report) => {
				if (!report) return;
				const { id, finishedAt } = report;
				try {
					await navigator.clipboard.writeText(formatUpdateFailure(report));
					setCopyStatus({ id, finishedAt, message: "诊断已复制" });
				} catch {
					setCopyStatus({ id, finishedAt, message: "自动复制失败，请手动选中日志复制" });
				}
			};
			/** 复制结果固定占一行，不插入按钮所在的 flex 行，避免提示出现时按钮左右跳动。 */
			const copyStatusLine = (message) => message
				? h("div", { className: "dsh-about-copy-status", role: "status" }, message)
				: null;
			const openFailureDetail = (report) => {
				if (!report) return;
				setPickerOpen(false);
				setHistoryMenuOpen(false);
				setFailureDetail(report);
				setFailureDialogOpen(true);
			};
			const closeFailureDialog = () => {
				setFailureDialogOpen(false);
				setFailureDetail(null);
			};
			/** 报错历史按需拉取（不在 1.5s 轮询里传输完整日志）。 */
			const loadFailureHistory = () => {
				if (failureHistoryBusyRef.current) {
					failureHistoryPendingRef.current = true;
					return;
				}
				failureHistoryBusyRef.current = true;
				setFailureHistoryBusy(true);
				fetchJson(ENDPOINT + "/failure-history", { cache: "no-store" }, 15000)
					.then((data) => {
						if (!mountedRef.current) return;
						if (!data || data.ok !== true) {
							setFailureHistoryError(String((data && data.error) || "获取报错历史失败"));
							return;
						}
						setFailureHistory(Array.isArray(data.failures) ? data.failures.filter((failure) => failure && typeof failure === "object") : []);
						setFailureHistoryError(null);
					})
					.catch((error) => {
						if (mountedRef.current) setFailureHistoryError(requestErrorMessage(error));
					})
					.finally(() => {
						failureHistoryBusyRef.current = false;
						if (mountedRef.current) setFailureHistoryBusy(false);
						if (failureHistoryPendingRef.current && mountedRef.current) {
							failureHistoryPendingRef.current = false;
							loadFailureHistory();
						}
					});
			};
			/** 感叹号点击后展开的「报错历史二级菜单」；打开前再拉一次，保证是最新记录。 */
			const openHistoryMenu = () => {
				if (historyMorphBusyRef.current) return;
				const previewRect = elementRect(bangMenuRef.current);
				historyOriginRectRef.current = previewRect || elementRect(historyButtonRef.current);
				setPickerOpen(false);
				setFailureDialogOpen(false);
				setFailureDetail(null);
				setHistoryMenuOpen(true);
				loadFailureHistory();
			};
			const closeHistoryMenu = async () => {
				if (!historyMenuOpen || historyMorphBusyRef.current) return;
				historyMorphBusyRef.current = true;
				try {
					if (historyMorphPromiseRef.current) await historyMorphPromiseRef.current;
					const origin = elementRect(historyButtonRef.current) || historyOriginRectRef.current;
					if (origin) await animateModalMorph(historyOverlayRef.current, historyDialogRef.current, origin, false, historyAnimationsRef.current);
				} finally {
					historyMorphPromiseRef.current = null;
					historyMorphBusyRef.current = false;
					if (mountedRef.current) setHistoryMenuOpen(false);
				}
			};
			/** 从历史菜单进入完整诊断：先收起外层菜单，避免两层弹窗叠在一起。 */
			const openHistoryDetail = (report) => {
				setHistoryMenuOpen(false);
				openFailureDetail(report);
			};
			/** 悬停预览用 fixed 定位：设置面板的 .panel / .options 都是 overflow 裁剪容器，
			 *  absolute 预览在靠近面板底部或窄屏时会被切掉。这里按触发器实测位置夹在视口内，
			 *  下方空间不足时向上翻，并把列表高度收进可用空间。 */
			const placeBangMenu = () => {
				const anchor = bangRef.current;
				const menu = bangMenuRef.current;
				if (!anchor || !menu) return;
				const rect = anchor.getBoundingClientRect();
				const viewportWidth = window.innerWidth;
				const viewportHeight = window.innerHeight;
				if (!viewportWidth || !viewportHeight) return;
				const margin = 12;
				const gap = 8;
				const width = Math.min(380, Math.max(180, viewportWidth - rect.left - margin));
				const left = Math.min(Math.max(margin, rect.left), Math.max(margin, viewportWidth - width - margin));
				const below = viewportHeight - rect.bottom - gap - margin;
				const above = rect.top - gap - margin;
				const openUp = below < 200 && above > below;
				const maxHeight = Math.max(120, Math.min(300, openUp ? above : below));
				menu.style.position = "fixed";
				menu.style.width = width + "px";
				menu.style.left = left + "px";
				menu.style.top = openUp ? "auto" : rect.bottom + gap + "px";
				menu.style.bottom = openUp ? viewportHeight - rect.top + gap + "px" : "auto";
				menu.style.maxHeight = maxHeight + "px";
				menu.classList.toggle("dsh-about-bang-menu-up", openUp);
				if (bangListRef.current) bangListRef.current.style.maxHeight = Math.max(60, maxHeight - 56) + "px";
			};
			useEffect(() => {
				// 感叹号预览只有 npm 宿主会渲染；桌面端不挂全局监听。
				if (!npmMode) return undefined;
				const reposition = () => placeBangMenu();
				document.addEventListener("scroll", reposition, true);
				window.addEventListener("resize", reposition);
				return () => {
					document.removeEventListener("scroll", reposition, true);
					window.removeEventListener("resize", reposition);
				};
			}, [npmMode]);
			/** 页面打开即拉一次历史（下方列表常驻），有新失败记录时再刷新。
			 *  桌面端整块更新区都不渲染，这里也不再发起无用的历史拉取；
			 *  等 /describe 落地拿到 desktop.managed 后再决定，避免首帧误拉。 */
			useEffect(() => {
				if (!npmMode) return;
				loadFailureHistory();
			}, [lastFailure, npmMode]);
			useLayoutEffect(() => {
				if (!historyMenuOpen) return;
				const dialog = historyDialogRef.current;
				const overlay = historyOverlayRef.current;
				const origin = historyOriginRectRef.current;
				if (overlay && dialog && origin) {
					historyMorphPromiseRef.current = animateModalMorph(overlay, dialog, origin, true, historyAnimationsRef.current);
				}
				const previousFocus = document.activeElement;
				dialog?.focus();
				const onKey = (e) => {
					if (e.key === "Escape") {
						closeHistoryMenu();
						return;
					}
					// 遮罩后面的内联列表与版本记录不应被 Tab 触达；把焦点圈在弹窗内。
					if (e.key !== "Tab" || !dialog) return;
					const focusable = [...dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
						.filter((el) => !el.disabled && el.getClientRects().length > 0);
					if (focusable.length === 0) {
						e.preventDefault();
						dialog.focus();
						return;
					}
					const first = focusable[0];
					const last = focusable[focusable.length - 1];
					if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
						e.preventDefault();
						last.focus();
					} else if (!e.shiftKey && document.activeElement === last) {
						e.preventDefault();
						first.focus();
					}
				};
				document.addEventListener("keydown", onKey);
				return () => {
					document.removeEventListener("keydown", onKey);
					if (!historyMenuOpen) historyMorphPromiseRef.current = null;
					if (previousFocus?.isConnected) previousFocus.focus();
				};
			}, [historyMenuOpen]);
			const renderCopyFailure = (report, btnText = "复制诊断", className = "dsh-about-btn") =>
				h("button", { type: "button", className, onClick: () => copyFailure(report), title: "复制完整报错与环境信息，可直接发给 DSH 修复" }, btnText);

			const onCheck = () => {
				if (!npmMode || savingSource || checking || installing || restarting) return;
				setChecking(true);
				setSnapshot(null);
				// 宿主对 /check 与 /update 同级做同源防护：Content-Type 必须是 JSON。
				fetchJson(ENDPOINT + "/check", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({})
				}, 30000)
					.then((data) => {
						if (data && data.ok && data.updateAvailable) openPicker();
						setSnapshot(data);
					})
					.catch((error) => setSnapshot({ ok: false, error: requestErrorMessage(error) }))
					.finally(() => setChecking(false));
			};

			const clearUpdateDeadline = () => {
				if (updateDeadlineRef.current !== null) {
					clearTimeout(updateDeadlineRef.current);
					updateDeadlineRef.current = null;
				}
			};
			/** 统一复位 DSH 更新弹窗的任务状态，避免上一轮重启/失败标志遮住新任务。 */
			const resetUpdateDialogState = () => {
				setUpdateResult(null);
				setManualRestartNeeded(false);
				setRestartReason(null);
				setRestartDone(false);
				setRestartFailed(false);
				setRestarting(false);
				setSelfHealed(false);
				setUpdateProgress(null);
				updateFailureSinceRef.current = 0;
			};
			/** 终止性失败：必须释放互斥状态与白屏守卫，且给出可关闭的错误结果。 */
			const failUpdate = (message, { preserveWatch = false } = {}) => {
				updateSubmissionRef.current = null;
				updateJobRef.current = null;
				updateOwnedRef.current = false;
				try { sessionStorage.removeItem("dsh-about-update-job"); } catch {}
				clearUpdateDeadline();
				updateFailureSinceRef.current = 0;
				setInstalling(false);
				setRestarting(false);
				setRestartFailed(false);
				setUpdateProgress(null);
				setUpdateResult({ ok: false, error: message, tail: "" });
				// 重启期间 /update-status 不可达是正常现象；此时不能解除仍在等待 /ready 的看门狗。
				if (!preserveWatch) disarmWhiteScreenGuard();
			};
			const loadVersions = () => {
				versionsSeqRef.current += 1;
				const seq = versionsSeqRef.current;
				setVersions(null);
				setVersionsError(null);
				fetchJson(ENDPOINT + "/versions", { cache: "no-store" }, 20000)
					.then((data) => {
						// 过期响应（用户已关闭并重开弹窗）直接丢弃，避免旧错误压过新数据
						if (seq !== versionsSeqRef.current) return;
						if (data && data.ok) {
							const list = normalizeVersionList(data.versions);
							setVersions(list);
							// 默认选中一项，避免「安装所选版本」一上来就是灰的（见 pickDefaultVersion）
							setSelectedVersion(pickDefaultVersion(list));
						} else {
							setVersionsError(String((data && data.error) || "获取版本列表失败"));
						}
					})
					.catch((error) => {
						if (seq !== versionsSeqRef.current) return;
						setVersionsError(requestErrorMessage(error));
					});
			};
			const loadCompatibilityWarnings = () => {
				if (!npmMode) return;
				fetchJson(ENDPOINT + "/compatibility", { cache: "no-store" }, 15000)
					.then((data) => {
						if (data && data.ok) setCompatibilityWarnings(normalizeCompatibilityWarnings(data.warnings));
					})
					.catch(() => { /* 旧宿主/临时不可达时保留已有提示 */ });
			};

			const openPicker = () => {
				// 桌面端 / describe 未知态都不进入安装流程（更不能 POST /update）。
				if (!npmMode) return;
				setHistoryMenuOpen(false);
				setFailureDialogOpen(false);
				setFailureDetail(null);
				resetUpdateDialogState();
				setPickerOpen(true);
				setSelectedVersion(null);
				loadVersions();
				loadCompatibilityWarnings();
			};
			const onReselectVersion = () => {
				setUpdateResult(null);
				setRestartFailed(false);
				setManualRestartNeeded(false);
				setRestartReason(null);
				if (versions === null) loadVersions();
			};

			function handleInstallResult(data, version, { arm = true, attempt = null } = {}) {
				if (!data) throw new Error("空响应");
				clearUpdateDeadline();
				updateSubmissionRef.current = null;
				updateFailureSinceRef.current = 0;
				if (data.ok && data.selfHealed === true) setSelfHealed(true);
				if (Array.isArray(data.compatibilityWarnings)) setCompatibilityWarnings(normalizeCompatibilityWarnings(data.compatibilityWarnings));
				// 已由服务端账本/新进程 nonce 确认重启完成：绝不能当成“宿主没布防重启”。
				if (restartCompletedFromPayload(data)) {
					setInstalling(false);
					setRestarting(false);
					setRestartDone(false);
					if (arm && typeof data.hostNonce === "string" && data.hostNonce !== "") {
						armWhiteScreenGuard({ kind: "dsh", targetVersion: version, fromNonce: data.hostNonce, attempt, restarting: true });
					}
					updateOwnedRef.current = false;
					return;
				}
				if (data.ok && data.restarting) {
					setInstalling(false);
					setRestarting(true);
					// 刷新不再由组件轮询驱动：交给模块级重启看门狗（关掉设置面板、
					// 切到别的分区、甚至整个 AboutSection 被卸载，它都继续工作）。
					// 这里只保证「布防参数齐全」并把弹窗切到“正在重启”。
					if (arm) {
						armWhiteScreenGuard({
							kind: "dsh", targetVersion: version,
							fromNonce: typeof data.hostNonce === "string" ? data.hostNonce : null,
							attempt, restarting: true
						});
					}
				} else if (data.ok && !data.restarting) {
					// 安装成功但宿主未能布防自动重启：不轮询，直接提示手动重启
					setInstalling(false);
					setManualRestartNeeded(true);
					setRestartReason(data.lastRestartError || null);
					updateOwnedRef.current = false;
					if (arm) disarmWhiteScreenGuard();
				} else {
					setUpdateResult(data);
					setInstalling(false);
					updateOwnedRef.current = false;
					if (arm) disarmWhiteScreenGuard();
				}
			}

			const onInstall = (version) => {
				if (!npmMode) return;
				if (!version || installing || restarting) return;
				const attempt = newAttemptId();
				updateAttemptRef.current = attempt;
				updateOwnedRef.current = true;
				// 安装期间前端 bundle 会被就地替换，旧宿主对新 rev 的请求会 404 并
				// 把 SPA 打崩；先布防白屏自救守卫（组件被卸载也不会失效）。
				armWhiteScreenGuard({
					kind: "dsh", targetVersion: version,
					fromNonce: info && typeof info.nonce === "string" ? info.nonce : null,
					attempt
				});
				setInstalling(true);
				updateJobRef.current = null;
				try { sessionStorage.removeItem("dsh-about-update-job"); } catch {}
				const submittedAt = Date.now();
				updateSubmissionRef.current = { version, at: submittedAt };
				updateFailureSinceRef.current = 0;
				setUpdateResult(null);
				setSelfHealed(false);
				setUpdateProgress(null);
				setLastFailure(null);
				clearUpdateDeadline();
				updateDeadlineRef.current = setTimeout(() => {
					const current = updateSubmissionRef.current;
					if (current && current.version === version && current.at === submittedAt) {
						failUpdate(L("未能确认后台更新任务，请重试"));
					}
				}, 90000);
				fetchJson(ENDPOINT + "/update", {
					method: "POST",
					headers: { "content-type": "application/json" },
					// port：上报当前页面真实端口，宿主据此决定重启后探测哪个端口
					// （覆盖 argv 解析，避免配置级改端口 / --port 0 场景下端口推断错误）
					body: JSON.stringify({ version, port: Number(window.location.port) || undefined, attempt })
				}, 60000)
					.then((data) => {
						if (data?.accepted) {
							updateSubmissionRef.current = null;
							clearUpdateDeadline();
							if (typeof data.hostNonce === "string") armWhiteScreenGuard({
								kind: "dsh", targetVersion: version, fromNonce: data.hostNonce, attempt
							});
							if (handledUpdateRef.current === data.id) return;
							setInstalling(true);
							updateJobRef.current = { id: data.id, version, attempt };
							try { sessionStorage.setItem("dsh-about-update-job", JSON.stringify(updateJobRef.current)); } catch {}
							return;
						}
						updateSubmissionRef.current = null;
						if (typeof data?.hostNonce === "string") armWhiteScreenGuard({
							kind: "dsh", targetVersion: version, fromNonce: data.hostNonce, attempt
						});
						handleInstallResult(data, version, { arm: true, attempt });
					})
					.catch((error) => {
						failUpdate(L("更新请求失败：{error}", { error: requestErrorMessage(error) }));
					});
			};

			const onRefresh = () => {
				if (refreshingRef.current) {
					pendingRefreshRef.current = true;
					return;
				}
				refreshingRef.current = true;
				setRefreshing(true);
				// 刷新版本记录的同时顺手强刷本插件版本：两者都在问「有没有更新」，
				// 一次点击同步检查（force=1 绕过宿主 5 分钟缓存）。
				loadPluginInfo(true);
				// force=1：手动刷新始终实时拉取（绕过宿主的「当日已缓存/当日已尝试」门控）
				const seq = ++releasesSeqRef.current;
				const finish = () => {
					refreshingRef.current = false;
					setRefreshing(false);
					if (pendingRefreshRef.current) {
						pendingRefreshRef.current = false;
						onRefresh();
					}
				};
				fetchJson(ENDPOINT + "/releases?force=1", { cache: "no-store" }, 20000)
					.then((data) => {
						if (seq === releasesSeqRef.current) applyReleasesResult(data);
						finish();
					})
					.catch(() => {
						if (seq === releasesSeqRef.current) markFetchFailed();
						finish();
					});
			};

			/** 保存或清除 GitHub token：成功后立即用新凭据重拉版本记录（宿主侧保存即生效，不必重启）。
			 *  value 为空串表示清除（回退到 GITHUB_TOKEN 环境变量 / 未认证）。 */
			const submitToken = (value) => {
				if (savingToken) return;
				setSavingToken(true);
				fetchJson(ENDPOINT + "/auth", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ token: value })
				}, 15000)
					.then((data) => {
						if (!data || data.ok !== true) {
							setAuthError(String((data && data.error) || "保存失败"));
							return;
						}
						authSeqRef.current += 1;
						setAuthState({
							configured: data.configured === true,
							fromEnv: data.fromEnv === true,
							masked: typeof data.masked === "string" ? data.masked : "",
							deviceAvailable: data.deviceAvailable === true
						});
						setAuthTest(null);
						setAuthError(null);
						setTokenDraft("");
						// 保存后自动重拉：成功弹对勾动画，失败立刻显示新的失败原因
						onRefresh();
					})
					.catch((error) => setAuthError(requestErrorMessage(error)))
					.finally(() => setSavingToken(false));
			};

			/** 测试连接：用输入框草稿（未保存也能先验）或已生效的凭据打一次 GitHub，回报配额余量。 */
			const testToken = () => {
				if (testingAuth) return;
				setTestingAuth(true);
				setAuthTest(null);
				fetchJson(ENDPOINT + "/auth-test", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ token: tokenDraft.trim() })
				}, 20000)
					.then((data) => {
						if (!data || data.ok !== true) {
							setAuthError(String((data && data.error) || "测试失败"));
							return;
						}
						setAuthError(null);
						setAuthTest(data);
					})
					.catch((error) => setAuthError(requestErrorMessage(error)))
					.finally(() => setTestingAuth(false));
			};

			/** 测试结果文案：成功显示认证形态与配额余量（含本机重置时刻），失败显示宿主给出的原因。 */
			const authTestText = (result) => {
				if (result.success !== true) return String(result.error || L("GitHub 接口返回异常"));
				const quota = result.remaining !== null && result.limit !== null
					? L("剩余配额 {remaining}/{limit}", { remaining: result.remaining, limit: result.limit })
					: L("已连通");
				const reset = result.resetAt ? L("，重置时刻 {time}", { time: new Date(result.resetAt).toLocaleString() }) : "";
				return (result.authenticated ? L("认证有效，") : L("未使用 token，")) + quota + reset;
			};

			/* ───────────── 在线认证（GitHub 设备码授权） ───────────── */
			/** onRefresh 每次渲染都是新函数：用 ref 取最新引用，
			 *  否则它进了依赖数组会把轮询 effect 每渲染重建一次，定时器永远等不到 3s。 */
			const onRefreshRef = useRef(onRefresh);
			useEffect(() => {
				onRefreshRef.current = onRefresh;
			});
			/** 验证页地址固定，宿主也会回传一份；这里只在同步开窗时用兜底值。 */
			const VERIFY_FALLBACK = "https://github.com/login/device";
			const SETUP_FALLBACK = "https://github.com/settings/applications/new";
			const isAllowedGithubUrl = (value) => {
				if (typeof value !== "string" || value === "") return false;
				try {
					const parsed = new URL(value);
					return parsed.protocol === "https:" && (parsed.hostname === "github.com" || parsed.hostname.endsWith(".github.com"));
				} catch {
					return false;
				}
			};

			/** 打开 GitHub 授权页。放在用户手势里调用，避免被弹窗拦截。 */
			const openVerifyPage = (uri, fallback = VERIFY_FALLBACK) => {
				try {
					window.open(isAllowedGithubUrl(uri) ? uri : fallback, "_blank", "noopener,noreferrer");
				} catch {
					/* 被拦截：页面上另有可点的链接兜底 */
				}
			};

			/** 在线认证第一步：取一次性码。未配置 client_id 时宿主回指引，前端就地展示。 */
			const startDeviceAuth = () => {
				if (deviceState === "starting" || deviceState === "waiting") return;
				const seq = ++deviceSeqRef.current;
				setDeviceState("starting");
				setDeviceError(null);
				setDeviceSetup(null);
				setCopiedCode(false);
				deviceFailuresRef.current = 0;
				// 只有确实能发起时才开窗，避免未配置时弹出一个没用的标签页
				if (authState !== null && authState.deviceAvailable === true) openVerifyPage(VERIFY_FALLBACK);
				fetchJson(ENDPOINT + "/auth-device/start", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({})
				}, 20000)
					.then((data) => {
						if (seq !== deviceSeqRef.current) return;
						if (!data || data.ok !== true) {
							if (data && data.code === "NO_CLIENT_ID") {
								// 未配置 client_id：这是「还没开通」而不是失败，就地给注册指引，按钮仍可再点
								setDeviceSetup({
									error: String(data.error || "尚未配置 GitHub OAuth App 的 client_id"),
									setupUrl: typeof data.setupUrl === "string" ? data.setupUrl : ""
								});
								setDeviceState("idle");
							} else {
								setDeviceError(String((data && data.error) || "发起授权失败"));
								setDeviceState("error");
							}
							return;
						}
						setDeviceInfo({
							userCode: String(data.userCode || ""),
							verificationUri: String(data.verificationUri || VERIFY_FALLBACK),
							expiresIn: typeof data.expiresIn === "number" ? data.expiresIn : null
						});
						deviceExpiryRef.current = Date.now() + (typeof data.expiresIn === "number" && data.expiresIn > 0 ? data.expiresIn * 1000 : 15 * 60 * 1000);
						setDeviceState("waiting");
					})
					.catch((error) => {
						if (seq !== deviceSeqRef.current) return;
						setDeviceError(requestErrorMessage(error));
						setDeviceState("error");
					});
			};

			/** 放弃本次授权：清宿主侧尝试，回到初始态。 */
			const cancelDeviceAuth = () => {
				deviceSeqRef.current += 1;
				setDeviceInfo(null);
				setDeviceState("idle");
				setDeviceError(null);
				setCopiedCode(false);
				deviceExpiryRef.current = 0;
				deviceFailuresRef.current = 0;
				fetchJson(ENDPOINT + "/auth-device/cancel", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({})
				}, 10000).catch(() => {
					/* 取消失败无需打扰用户：宿主侧尝试会自行过期 */
				});
			};

			/** 复制一次性码。localhost 属于安全上下文，clipboard API 可用。 */
			const copyUserCode = (code) => {
				try {
					navigator.clipboard?.writeText(code).then(
						() => setCopiedCode(true),
						() => setCopiedCode(false)
					);
				} catch {
					setCopiedCode(false);
				}
			};

			/** 等待授权期间每 3s 问一次宿主；真正打 GitHub 的节奏由宿主按 interval 自己节流。 */
			useEffect(() => {
				if (deviceState !== "waiting") return undefined;
				// 二级窗口关闭 / 切到「令牌认证」时停止轮询；否则会在后台一直打到设备码过期。
				if (!authDialogOpen || authPanel !== "device") return undefined;
				let alive = true;
				const failDevice = (message) => {
					if (!alive) return;
					if (message !== null && message !== undefined) setDeviceError(message);
					setDeviceState("error");
				};
				const tick = async () => {
					if (!alive) return;
					if (deviceExpiryRef.current > 0 && Date.now() >= deviceExpiryRef.current) {
						setDeviceState("expired");
						return;
					}
					let data;
					try {
						data = await fetchJson(ENDPOINT + "/auth-device/poll", {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({})
						}, 10000);
					} catch (error) {
						if (!alive) return;
						deviceFailuresRef.current += 1;
						if (deviceFailuresRef.current >= 3) failDevice(L("无法获取授权状态：{error}", { error: requestErrorMessage(error) }));
						return;
					}
					if (!alive) return;
					if (!data || data.ok !== true) {
						deviceFailuresRef.current += 1;
						if (deviceFailuresRef.current >= 3) failDevice(L("无法获取授权状态，请重新开始认证"));
						return;
					}
					deviceFailuresRef.current = 0;
					if (typeof data.userCode === "string" && data.userCode !== "") {
						setDeviceInfo((prev) =>
							prev === null
								? prev
								: {
										...prev,
										userCode: data.userCode,
										verificationUri: typeof data.verificationUri === "string" ? data.verificationUri : prev.verificationUri
									}
						);
					}
					if (data.state === "authorized") {
						authSeqRef.current += 1;
						setAuthState({
							configured: data.configured === true,
							fromEnv: data.fromEnv === true,
							masked: typeof data.masked === "string" ? data.masked : "",
							deviceAvailable: data.deviceAvailable === true
						});
						setAuthTest(null);
						setAuthError(null);
						setTokenDraft("");
						setDeviceState("authorized");
						deviceExpiryRef.current = 0;
						// 与「令牌认证」保存后一致：立刻用新凭据重拉版本记录
						onRefreshRef.current();
						return;
					}
					if (data.state === "idle") {
						// 宿主侧已没有进行中的授权（重启/另一标签页取消/过期）：不能继续空等。
						failDevice(L("授权会话已失效，请重新开始认证"));
						return;
					}
					if (data.state === "expired" || data.state === "denied" || data.state === "error") {
						if (typeof data.error === "string" && data.error !== "") setDeviceError(data.error);
						else if (data.state === "expired") setDeviceError(L("授权码已过期（有效期 15 分钟），请重新认证"));
						else if (data.state === "denied") setDeviceError(L("你在 GitHub 上取消了授权"));
						setDeviceState(data.state);
					}
				};
				const timer = setInterval(tick, 3000);
				return () => {
					alive = false;
					clearInterval(timer);
				};
			}, [deviceState, authPanel, authDialogOpen]);

			/** 「认证」二级窗口：窗口里给「在线认证」与「令牌认证」两个选项。
			 *  点选项**只**切换窗口内的面板，不当场发起授权；授权页要等用户读完说明、
			 *  再点面板里的「开始认证」才弹。开窗仍发生在「开始认证」的点击手势里。 */
			const clearTokenDraft = () => {
				setTokenDraft("");
				setAuthTest(null);
			};
			const openAuthDialog = () => {
				if (authMorphBusyRef.current) return;
				authOriginRectRef.current = elementRect(authButtonRef.current);
				setPickerOpen(false);
				setHistoryMenuOpen(false);
				setFailureDialogOpen(false);
				setFailureDetail(null);
				clearTokenDraft();
				setAuthError(null);
				setAuthPanel(null);
				setDeviceSetup(null);
				setDeviceError(null);
				setAuthDialogOpen(true);
			};
			const closeAuthDialog = async () => {
				if (!authDialogOpen || authMorphBusyRef.current) return;
				authMorphBusyRef.current = true;
				if (authPanel === "device" && (deviceState === "waiting" || deviceState === "starting")) cancelDeviceAuth();
				try {
					if (authMorphPromiseRef.current) await authMorphPromiseRef.current;
					await animateAuthDialogClose(authOverlayRef.current, authDialogRef.current, authButtonRef.current, authAnimationsRef.current);
				} finally {
					authMorphPromiseRef.current = null;
					authMorphBusyRef.current = false;
					if (!mountedRef.current) return;
					// 关闭后丢弃草稿与测试结论，避免旧 token 被误认为已测试。
					clearTokenDraft();
					setAuthError(null);
					setAuthDialogOpen(false);
					setAuthPanel(null);
				}
			};
			/** 二级窗口内选「在线认证」/「令牌认证」：只切换面板，不关闭窗口。 */
			const selectAuthOpt = (option) => {
				if (authPanel === option) return;
				if (authPanel === "device" && (deviceState === "waiting" || deviceState === "starting")) cancelDeviceAuth();
				clearTokenDraft();
				setAuthError(null);
				if (option === "device") {
					setDeviceSetup(null);
					setDeviceError(null);
				}
				setAuthPanel(option);
			};
			useLayoutEffect(() => {
				if (!authDialogOpen) return;
				const onKey = (e) => {
					if (e.key !== "Escape") return;
					closeAuthDialog();
				};
				document.addEventListener("keydown", onKey);
				return () => document.removeEventListener("keydown", onKey);
			}, [authDialogOpen, authPanel, deviceState]);
			useLayoutEffect(() => {
				if (!authDialogOpen) return;
				const overlay = authOverlayRef.current;
				const dialog = authDialogRef.current;
				const origin = authOriginRectRef.current;
				if (overlay && dialog && origin) {
					authMorphPromiseRef.current = animateModalMorph(overlay, dialog, origin, true, authAnimationsRef.current);
				}
				dialog?.focus();
				return () => {
					if (!authDialogOpen) authMorphPromiseRef.current = null;
				};
			}, [authDialogOpen]);

			const retryDeviceButton = () => h("button", { className: "dsh-about-btn", type: "button", onClick: startDeviceAuth }, "重新认证");

			/** 「在线认证」二级面板：设备码流程的各阶段。 */
			const renderDevicePanel = () => {
				// 宿主没配 client_id：这是维护者的一次性动作，不是用户操作失误——给注册指引而非报错
				if (deviceSetup !== null) {
					return h(
						"div",
						{ className: "dsh-about-auth-panel" },
						h("div", { className: "dsh-about-status dsh-about-status-warn" }, String(deviceSetup.error)),
						h(
							"div",
							{ className: "dsh-about-source-hint" },
							"启用它需要注册一个 GitHub OAuth App 并勾选 “Enable Device Flow”，把 client_id 填进插件源码的 GITHUB_DEVICE_CLIENT_ID（或用 DSH_ABOUT_GITHUB_CLIENT_ID 环境变量）。设备码流程不需要 client_secret，因此 client_id 可以公开分发。"
						),
						h(
							"div",
							{ className: "dsh-about-auth-row" },
							deviceSetup.setupUrl !== ""
								? h("button", { className: "dsh-about-btn", type: "button", onClick: () => openVerifyPage(deviceSetup.setupUrl, SETUP_FALLBACK) }, "打开注册页")
								: null
						)
					);
				}
				if (deviceState === "starting") {
					return h("div", { className: "dsh-about-auth-panel" }, h("div", { className: "dsh-about-status" }, "正在向 GitHub 申请授权码…"));
				}
				if (deviceState === "waiting" && deviceInfo !== null) {
					return h(
						"div",
						{ className: "dsh-about-auth-panel" },
						h("div", { className: "dsh-about-source-hint" }, "在 GitHub 授权页输入下面的授权码，完成授权后本面板会自动刷新："),
						h(
							"div",
							{ className: "dsh-about-device-code" },
							h("code", { className: "dsh-about-device-code-value" }, deviceInfo.userCode),
							h("button", { className: "dsh-about-btn", type: "button", onClick: () => copyUserCode(deviceInfo.userCode) }, copiedCode ? "已复制" : "复制"),
							h("button", { className: "dsh-about-btn", type: "button", onClick: () => openVerifyPage(deviceInfo.verificationUri, VERIFY_FALLBACK) }, "打开授权页")
						),
						h("div", { className: "dsh-about-status" }, "等待授权…"),
						h("div", { className: "dsh-about-auth-row" }, h("button", { className: "dsh-about-btn", type: "button", onClick: cancelDeviceAuth }, "取消"))
					);
				}
				if (deviceState === "authorized") {
					return h(
						"div",
						{ className: "dsh-about-auth-panel" },
						h("div", { className: "dsh-about-status dsh-about-status-ok" }, "授权成功，token 已保存并生效"),
						h("div", { className: "dsh-about-auth-row" }, h("button", { className: "dsh-about-btn", type: "button", onClick: startDeviceAuth }, "再认证一次"))
					);
				}
				if (deviceState === "expired") {
					return h(
						"div",
						{ className: "dsh-about-auth-panel" },
						h("div", { className: "dsh-about-status dsh-about-status-err" }, "授权码已过期（有效期 15 分钟），请重新认证"),
						h("div", { className: "dsh-about-auth-row" }, retryDeviceButton())
					);
				}
				if (deviceState === "denied") {
					return h(
						"div",
						{ className: "dsh-about-auth-panel" },
						h("div", { className: "dsh-about-status dsh-about-status-err" }, "你在 GitHub 上取消了授权"),
						h("div", { className: "dsh-about-auth-row" }, retryDeviceButton())
					);
				}
				if (deviceState === "error") {
					return h(
						"div",
						{ className: "dsh-about-auth-panel" },
						h("div", { className: "dsh-about-status dsh-about-status-err" }, String(deviceError || "在线认证失败")),
						h("div", { className: "dsh-about-auth-row" }, retryDeviceButton())
					);
				}
				// idle：上次已结束或首次展开——给一个明确的起点，而不是空白
				return h(
					"div",
					{ className: "dsh-about-auth-panel" },
					h("div", { className: "dsh-about-auth-row" }, h("button", { className: "dsh-about-btn dsh-about-btn-primary", type: "button", onClick: startDeviceAuth }, "开始认证"))
				);
			};

			/** 「令牌认证」选项面板：粘贴 / 测试 / 保存 / 清除。 */
			const renderCustomPanel = () =>
				h(
					"div",
					{ className: "dsh-about-auth-panel" },
					h("div", { className: "dsh-about-source-hint" }, "令牌只保存在本机，不会写进日志或上传。"),
					h(
						"div",
						{ className: "dsh-about-auth-row" },
						h("input", {
							className: "dsh-about-auth-input",
							type: "password",
							value: tokenDraft,
							placeholder: authState !== null && (authState.configured || authState.fromEnv) ? "已设置，填写新值可替换" : "ghp_… 或 github_pat_…",
							autoComplete: "off",
							maxLength: 255,
							spellCheck: false,
							"aria-label": "GitHub personal access token",
							onChange: (e) => {
								setTokenDraft(e.target.value);
								setAuthTest(null);
							},
							onKeyDown: (e) => {
								if (e.key === "Enter" && tokenDraft.trim() !== "" && !savingToken) submitToken(tokenDraft.trim());
							}
						}),
						h("button", { className: "dsh-about-btn dsh-about-btn-primary", type: "button", disabled: savingToken || tokenDraft.trim() === "", onClick: () => submitToken(tokenDraft.trim()) }, savingToken ? "保存中…" : "保存"),
						h("button", { className: "dsh-about-btn", type: "button", disabled: testingAuth, onClick: testToken }, testingAuth ? "测试中…" : "测试连接"),
						authState !== null && authState.configured ? h("button", { className: "dsh-about-btn", type: "button", disabled: savingToken, onClick: () => submitToken("") }, "清除") : null
					),
					authTest !== null ? h("div", { className: "dsh-about-status " + (authTest.success === true ? "dsh-about-status-ok" : "dsh-about-status-err") }, authTestText(authTest)) : null,
					authError !== null ? h("div", { className: "dsh-about-status dsh-about-status-err" }, String(authError)) : null
				);

			/** 认证方式的使用教程块：选中选项后在二级窗口下方展示对应步骤。 */
			const renderAuthTutorial = (title, steps) =>
				h(
					"div",
					{ className: "dsh-about-auth-tutorial" },
					h("div", { className: "dsh-about-auth-tutorial-title" }, title),
					h("ol", { className: "dsh-about-auth-tutorial-steps" },
						steps.map((step, index) => h("li", { key: index }, step))
					)
				);

			/** 版本记录下拉：切换某版本的描述展开状态（Set 增删，支持同时展开多个）。
			 *  只更新状态；展开/收起动画由下方 effect 统一驱动（量 scrollHeight 设 inline max-height 过渡）。 */
			const toggleRelease = (version) => {
				setExpandedReleases((prev) => {
					const next = new Set(prev);
					if (next.has(version)) next.delete(version);
					else next.add(version);
					return next;
				});
			};

			const row = (label, value, extra) =>
				h("div", { className: "dsh-about-row" }, h("dt", null, label), h("dd", null, value, extra !== undefined ? h("span", { className: "dsh-about-muted" }, " " + extra) : null));
			/** 同上，但标签/取值可以是任意节点（插件版本行要在标签右上角挂红点）。 */
			const rowNode = (labelNode, valueNode) =>
				h("div", { className: "dsh-about-row" }, h("dt", { className: "dsh-about-row-label" }, labelNode), h("dd", null, valueNode));

			/* 报错记录保留在磁盘，是否展示只看版本：目标版本 <= 当前安装版本时
			 * （或后端已标记 superseded）就不再当作“本次更新失败”提示。 */
			const runningForFailure = lastFailure === null ? null
				: lastFailure.kind === "plugin" ? pluginInfo?.version : info?.version;
			const visibleFailure = lastFailure === null || lastFailure.superseded === true ||
				(typeof runningForFailure === "string" && lastFailure.target === runningForFailure)
				? null : lastFailure;
			/** 当前弹窗要展示的诊断：历史条目优先，其次才是最近一次失败。 */
			const shownFailure = failureDetail ?? visibleFailure;

			/* ── 报错历史：感叹号悬停预览 + 单击二级菜单 + 更新行下方常驻列表 ── */
			const historyCount = Array.isArray(failureHistory) ? failureHistory.length : 0;
			/** 表面列表只放「仍需处理」的失败；悬停预览与二级菜单展示全部历史（含已覆盖）。 */
			const pendingHistory = Array.isArray(failureHistory)
				? failureHistory.filter((entry) => entry && entry.superseded !== true)
				: [];
			const pendingCount = pendingHistory.length;
			/** 表面只保留最新一条待处理失败；其余待处理记录只进「报错历史」，
			 * 避免多次更新失败时主面板被一长串同一个失败目标的记录占满。 */
			const surfacePendingHistory = visibleFailure === null ? pendingHistory.slice(0, 1) : [];
			/** 首次读取与「暂无记录」是两件事，失败时也不能假装没有记录。 */
			const historyLoading = failureHistoryBusy && failureHistory === null;
			const historyFailed = failureHistoryError !== null;
			const bangAttention = pendingCount > 0 || historyFailed;
			const historyKey = (entry, index) => String(entry.id || "entry") + ":" + String(entry.finishedAt || index);
			const historyTarget = (entry) => (entry.kind === "plugin" ? "dsh-about" : "DSH") + " v" + (entry.target || "?");
			const historyStage = (entry) => entry.stage ? stageLabel(entry.stage) : L("更新失败");
			const historyTime = (entry) => entry.finishedAt ? new Date(entry.finishedAt).toLocaleString() : "时间未知";
			/** 复制提示只在对应的那块区域回显，避免同一条消息在历史区和失败卡片里重复出现。 */
			const copiedEntry = (entry) => copyStatus !== null && entry.id === copyStatus.id && entry.finishedAt === copyStatus.finishedAt;
			const historyCopyMessage = copyStatus !== null && Array.isArray(failureHistory) &&
				failureHistory.some(copiedEntry)
				? copyStatus.message : "";
			const pendingCopyMessage = copyStatus !== null && surfacePendingHistory.some(copiedEntry)
				? copyStatus.message : "";
			const failureCopyMessage = copyStatus !== null && lastFailure !== null &&
				copyStatus.id === lastFailure.id && copyStatus.finishedAt === lastFailure.finishedAt
				? copyStatus.message : "";
			const shownCopyMessage = copyStatus !== null && shownFailure !== null &&
				copyStatus.id === shownFailure.id && copyStatus.finishedAt === shownFailure.finishedAt
				? copyStatus.message : "";
			/** 常驻列表与二级菜单共用的一行：版本 / 阶段 / 摘要 / 详情与复制。 */
			const renderHistoryEntry = (entry, index) => h("div", {
				className: "dsh-about-history-item" + (entry.superseded === true ? " dsh-about-history-item-old" : ""),
				key: historyKey(entry, index)
			},
				h("div", { className: "dsh-about-history-main" },
					h("div", { className: "dsh-about-history-title" },
						h("span", null, historyTarget(entry)),
						h("span", { className: "dsh-about-history-badge" }, historyStage(entry)),
						entry.superseded === true ? h("span", { className: "dsh-about-status-ok-badge" }, "已被新版本覆盖") : null
					),
					h("div", { className: "dsh-about-history-summary" }, String(entry.summary || entry.error || "无摘要")),
					h("div", { className: "dsh-about-history-meta" }, historyTime(entry) + (entry.id ? " · " + entry.id : ""))
				),
				h("div", { className: "dsh-about-history-actions" },
					h("button", { type: "button", className: "dsh-about-btn", onClick: () => openHistoryDetail(entry) }, "详情"),
					h("button", { type: "button", className: "dsh-about-btn", onClick: () => copyFailure(entry) }, "复制")
				)
			);
			/** 悬停预览里的紧凑行：点击直接进入完整诊断。 */
			const renderHistoryPreviewEntry = (entry, index) => h("button", {
				type: "button",
				key: historyKey(entry, index),
				className: "dsh-about-bang-item" + (entry.superseded === true ? " dsh-about-bang-item-old" : ""),
				onClick: () => openHistoryDetail(entry),
				title: entry.superseded === true ? "已被当前版本覆盖；点击仍可查看完整诊断" : "查看这条报错的完整诊断"
			},
				h("span", { className: "dsh-about-bang-item-head" },
					h("span", null, historyTarget(entry)),
					h("span", { className: "dsh-about-history-badge" }, historyStage(entry)),
					entry.superseded === true
						? h("span", { className: "dsh-about-status-ok-badge", title: "目标版本已被当前版本覆盖" }, "已覆盖")
						: null,
					h("span", { className: "dsh-about-bang-item-time" }, historyTime(entry))
				),
				h("span", { className: "dsh-about-bang-item-summary" }, String(entry.summary || entry.error || "无摘要"))
			);

			/** 报错历史入口（悬停预览 + 二级菜单）：挂在「检查更新」行末尾；
			 *  桌面端不渲染更新区，因此也不会出现该入口。 */
			const updateHistoryEntry = h("span", {
				className: "dsh-about-bang" + (historyMenuOpen ? " dsh-about-bang-modal-open" : ""),
				ref: bangRef,
				onMouseEnter: placeBangMenu
			},
				h("button", {
					type: "button",
					className: "dsh-about-bang-btn" + (bangAttention ? "" : " dsh-about-bang-btn-idle"),
					ref: historyButtonRef,
					onClick: openHistoryMenu,
					"aria-haspopup": "dialog",
					"aria-label": L("报错历史（{status}）", {
						status: historyCount > 0 ? L("{count} 条", { count: historyCount })
							: historyLoading ? L("正在读取") : historyFailed ? L("获取失败") : L("暂无记录")
					})
				}, "!"),
				h("div", { className: "dsh-about-bang-menu", role: "group", "aria-label": "报错历史预览", ref: bangMenuRef },
					h("div", { className: "dsh-about-bang-head" },
						h("span", { className: "dsh-about-bang-title" }, "报错历史"),
						h("span", { className: "dsh-about-muted" }, historyCount > 0
							? L("共 {count} 条{detail} · 点击感叹号查看报错历史", {
								count: historyCount,
								detail: pendingCount === 0 ? L(" · 均已覆盖") : pendingCount < historyCount ? L(" · {pending} 条待处理", { pending: pendingCount }) : ""
							})
							: historyLoading ? "读取中…" : historyFailed ? "读取失败" : "暂无记录")
					),
					historyCount > 0
						? h("div", { className: "dsh-about-bang-list", ref: bangListRef }, failureHistory.map(renderHistoryPreviewEntry))
						: h("div", { className: "dsh-about-bang-empty" },
							historyLoading ? "正在读取…" : historyFailed ? String(failureHistoryError) : "暂无报错记录")
				)
			);
			/** 当前选中的可安装版本条目（含宿主新下发的 nodeRange / nodeCompatible）。 */
			const selectedVersionEntry = Array.isArray(versions) ? versions.find((v) => v.version === selectedVersion) : undefined;
			/** GitHub 认证状态：手填 token 或 GITHUB_TOKEN 环境变量都算已认证。 */
			const authAuthed = authState !== null && (authState.configured === true || authState.fromEnv === true);
			const githubCheck = snapshot !== null && snapshot.ok && snapshot.github && typeof snapshot.github === "object" ? snapshot.github : null;
			const sourceList = sourceState !== null && Array.isArray(sourceState.sources) ? sourceState.sources : [];

			return h("div", { className: "dsh-about" },
				h("div", { className: "dsh-about-hero" },
					h("div", { className: "dsh-about-hero-main" },
						h("svg", { className: "dsh-about-logo", viewBox: "0 0 50 50", "aria-hidden": "true" },
							h("path", { d: LOGO_PATH })
						),
						h("div", null,
							h("div", { className: "dsh-about-name" }, "DeepSeek Harness"),
							h("div", { className: "dsh-about-sub" }, "DeepSeek 官方 AI 智能体工作台")
						)
					),
					// 页面右上角：作者署名与本插件项目主页（GitHub）图标并排
					h("div", { className: "dsh-about-hero-actions" },
						h("a", {
							className: "dsh-about-author",
							href: AUTHOR_URL,
							target: "_blank",
							rel: "noreferrer",
							title: L("作者 @{author} · 在 GitHub 打开主页", { author: AUTHOR }),
							"aria-label": L("作者 @{author} · 在 GitHub 打开主页", { author: AUTHOR })
						}, "@" + AUTHOR),
						h("a", { className: "dsh-about-gh", href: PLUGIN_REPO, target: "_blank", rel: "noreferrer", title: "GitHub · dsh-about 项目主页", "aria-label": "在 GitHub 打开项目主页" },
							h("svg", { className: "dsh-about-gh-icon", viewBox: "0 0 24 24", "aria-hidden": "true" },
								h("path", { d: GITHUB_PATH })
							)
						)
					)
				),
				describeError !== null
					? h("div", { className: "dsh-about-status dsh-about-status-err" }, L("获取版本信息失败：{error}", { error: describeError }))
					: h("dl", { className: "dsh-about-rows" },
						row("平台", info ? info.platform : "加载中…"),
						row("当前版本", info ? "v" + info.version : "加载中…", desktopManaged ? "（随桌面应用更新）" : undefined),
						// 本插件自身的版本：标签「插件版本」右上角挂「有新版本」小红点，版本号可点击更新（带小箭头）
						rowNode(
							[
								h("span", { key: "t" }, "插件版本"),
								pluginHasUpdate ? h("span", { key: "d", className: "dsh-about-label-dot", "aria-hidden": "true" }) : null
							],
							pluginInfo
								? [
									h("button", {
										className: "dsh-about-ver-link",
										type: "button",
										key: "v",
										title: pluginIsLocal
											? L("本地源码安装（v{version}）：点击前往官方插件页面管理", { version: pluginInfo.version })
											: pluginHasUpdate
												? L("点击前往官方插件页面更新到 v{version}", { version: pluginInfo.newest })
												: L("点击前往官方插件页面"),
										onClick: onPluginVersionClick
									}, "v" + pluginInfo.version,
										pluginHasUpdate ? h("span", { className: "dsh-about-ver-arrow", "aria-hidden": "true" }) : null),
									pluginIsLocal
										? h("span", { className: "dsh-about-muted dsh-about-ver-note", key: "local" }, pluginHasUpdate ? L("npm 已有 v{version}，可前往官方插件页面查看", { version: pluginInfo.newest }) : "本地源码安装")
										: null
								]
								: pluginInfoError !== null
									? h("span", { className: "dsh-about-muted" }, "获取失败")
									: "加载中…"
						)
					),
					// 官方桌面端：DSH 随桌面应用整体更新，本页不提供任何安装操作。
					// 原先的整块「桌面应用管理」卡片与页底小字已删除，只保留这一行说明
					// （与上方各行同款分隔线单开一行；怎么升级放 title，不占版面）。
					desktopManaged
						? h("div", {
							className: "dsh-about-desktop-note",
							role: "note",
							"aria-label": "检测到当前环境为桌面应用，更新由桌面应用管理。请使用主界面左侧栏右下角的更新提示升级，或从官网下载安装包覆盖安装。",
							title: "请使用主界面左侧栏右下角的更新提示升级，或从官网下载安装包覆盖安装。"
						}, "检测到当前环境为桌面应用，更新由桌面应用管理")
						: null,
					// 更新源不可达时的可执行提示（宿主在失败路径探测出备选源后带回）。
					// 单独占一行而不是塞进「插件版本」行：文案很长，塞进行里会把行标签挤断行。
					// 只在「还没点过检查更新」时显示，点了之后由下方检查结果那一行接管，避免重复。
					npmMode && snapshot === null && pluginInfo && pluginInfo.sourceHint
						? h("div", { className: "dsh-about-update-line" },
							h("span", { className: "dsh-about-status dsh-about-status-warn" }, String(pluginInfo.sourceHint))
						)
						: null,
					// 「建议优先更新本插件」：紧跟「插件版本」行下方；不放按钮，引导点上面的版本号
					npmMode && pluginHasUpdate && !pluginIsLocal
						? h("div", { className: "dsh-about-priority" },
							h("div", { className: "dsh-about-priority-title" }, "建议优先更新本插件"),
							h("div", null, L("dsh-about v{current} → v{next}：DSH 升级后旧版插件可能无法正常工作，点击上方 v{current} 前往官方插件页面更新。", { current: pluginInfo.version, next: pluginInfo.newest }))
						)
						: null,
					/* ───────────── 更新源选择 + 延迟检测（下拉样式） ─────────────
					 * 仅 npm / CLI 宿主有意义：桌面端的 DSH 由桌面应用整体更新，不选源。 */
					!npmMode ? null : h("div", { className: "dsh-about-source" },
						h("div", { className: "dsh-about-source-head" },
							h("span", { className: "dsh-about-source-title", id: "dsh-about-source-label" }, "更新源"),
							sourceState === null
								? h("span", { className: "dsh-about-muted" }, "加载中…")
								: h("div", {
									className: "dsh-about-source-select",
									role: "combobox",
									"aria-expanded": sourceOpen,
									"aria-haspopup": "listbox",
									"aria-controls": "dsh-about-source-menu",
									"aria-labelledby": "dsh-about-source-label",
									tabIndex: 0,
									onClick: toggleSource,
									onKeyDown: (e) => {
										if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleSource(); return; }
										if (e.key === "ArrowDown" && !sourceOpen) {
											e.preventDefault();
											toggleSource();
											setTimeout(() => document.getElementById("dsh-about-source-menu")?.querySelector('[role="option"]')?.focus?.(), 0);
										}
									}
								},
									h("span", { className: "dsh-about-source-select-value" }, sourceList.find((s) => s.id === sourceState.current)?.label || sourceState.current),
									h("span", { className: "dsh-about-source-select-arrow" + (sourceOpen ? " dsh-about-source-select-arrow-open" : "") }, "▾")
								)
						),
						// 下拉容器：打开/收起动画都作用于它（收起动画结束后才卸载）。
						// 内容 = 提示行 + 源菜单。收起动画进行中 aria-hidden 屏蔽可访问性。
						(sourceOpen || sourceClosing) && sourceState !== null
							? h("div", {
								className: "dsh-about-source-drop" + (sourceClosing ? " dsh-about-source-drop-closing" : " dsh-about-source-drop-open"),
								"aria-hidden": sourceClosing
							},
								h("div", { className: "dsh-about-source-drop-inner" },
								h("div", { className: "dsh-about-source-hint" }, "点击「未检测」测试该源延迟（多个源可同时并行检测）；点击源行切换。国内镜像（npmmirror）为官方源缓存代理，同步存在轻微延迟，预检遇到缺包会自动改用官方源；「本地配置」跟随 npm config get registry。"),
								h("div", { className: "dsh-about-source-menu", role: "listbox", id: "dsh-about-source-menu" },
									sourceList.map((s, sourceIndex) => {
										const ping = pings ? pings[s.id] : null;
										const isCurrent = s.id === sourceState.current;
										// 注意: 逐个检测只写被测源一个 key, 其余源 pings[s.id] 是 undefined ——
										// 必须用 !ping(同时覆盖 null/undefined) 判「未检测」, 不能只判 === null
										const latText = !ping
											? "未检测"
											: ping.ok
												? ping.ms + " ms"
												: "不可达";
										const latCls = !ping
											? "dsh-about-source-lat dsh-about-source-lat-unknown"
											: ping.ok
												? "dsh-about-source-lat dsh-about-source-lat-ok"
												: "dsh-about-source-lat dsh-about-source-lat-err";
										// 每个选项行：点击整行 = 切换源（禁点当前源）；延迟文本单独可点（测该源），
										// 需 stopPropagation 防止冒泡到整行导致「点一下延迟却切了源」
										return h("div", {
											className: "dsh-about-source-opt" + (isCurrent ? " dsh-about-source-opt-current" : ""),
											key: s.id,
											style: sourceClosing ? undefined : { animationDelay: sourceIndex * 14 + "ms" },
											role: "option",
											"aria-selected": isCurrent,
											"aria-disabled": checking || savingSource,
											tabIndex: 0,
											onClick: () => { if (!isCurrent) switchSource(s.id); },
											onKeyDown: (e) => {
												// 延迟检测按钮的 Enter/Space 会冒泡到这里；只处理选项自身。
												if (e.target !== e.currentTarget) return;
												if ((e.key === "Enter" || e.key === " ") && !isCurrent) { e.preventDefault(); switchSource(s.id); }
											},
											title: isCurrent ? "当前源" : "点击切换到此源"
										},
											h("span", { className: "dsh-about-source-opt-name" }, s.label),
											h("span", { className: "dsh-about-source-opt-code" }, s.host),
											h("button", {
												type: "button",
												className: latCls + " dsh-about-source-lat-clickable",
												title: !ping ? "点击检测此源延迟" : (ping.ok ? "已检测，点击重新检测" : String(ping.error || "连接失败，点击重试")),
												onClick: (e) => { if (e && typeof e.stopPropagation === "function") e.stopPropagation(); pingSource(s.id); }
											}, pingingSrcs[s.id] ? "检测中…" : latText)
										);
									})
								)
								)
							)
							: null,
						sourceError !== null
							? h("div", { className: "dsh-about-status dsh-about-status-err" }, String(sourceError))
							: null
						),
						/* ───────────── GitHub 认证：状态按钮打开二级窗口，含在线认证 / 令牌认证 ───────────── */
						h("div", { className: "dsh-about-auth" },
							h("div", { className: "dsh-about-auth-head" },
								h("span", { className: "dsh-about-auth-title" }, "GitHub 认证"),
								// 认证状态按钮：紧凑高度与「GitHub 认证」标题一致；未认证红色、已认证绿色。
								h("div", { className: "dsh-about-auth-actions" },
									h("button", {
										className: "dsh-about-btn dsh-about-auth-status-btn " + (authState === null ? "dsh-about-auth-status-btn-loading" : authAuthed ? "dsh-about-auth-status-btn-auth" : "dsh-about-auth-status-btn-unauth"),
										type: "button",
										ref: authButtonRef,
										onClick: openAuthDialog,
										title: authState === null ? L("正在检测认证状态…") : authAuthed ? L("已认证，点击管理认证") : L("未认证，点击认证")
									}, authState === null ? L("检测中…") : authAuthed ? L("已认证") : L("未认证"))
								)
							),
							// 未认证：出口 IP 共享 60 次/小时的匿名配额（认证后升到账号级 5000）
							authState !== null && !authAuthed
								? h("div", { className: "dsh-about-status dsh-about-status-err dsh-about-auth-warn" }, "未认证出口IP限60次每小时，推荐认证")
								: null
						),
						// 桌面端没有「检查更新」行：整块更新区（检查更新 / 选择版本安装 /
						// 报错历史 / 失败诊断）都不渲染，只保留下方版本更新记录。
					!npmMode ? null : h("div", { className: "dsh-about-update" },
							h("div", { className: "dsh-about-update-line" },
								h("button", { className: "dsh-about-btn dsh-about-btn-primary", type: "button", onClick: onCheck, disabled: savingSource || checking || installing || restarting },
									checking ? "正在检查…" : "检查更新"
								),
								/* 报错历史入口：悬停预览全部记录，单击打开可滚动的二级菜单。
								 * 没有记录时保留中性色感叹号，避免「报错历史」四个字单独占一行。 */
								updateHistoryEntry,
								snapshot !== null
									? snapshot.ok
										? snapshot.updateAvailable
											? h("span", { className: "dsh-about-status dsh-about-status-warn" }, L("发现新版本 v{version}{kind}", {
												version: snapshot.newest,
												kind: snapshot.newestKind === "alpha" ? L("（开发者预览版 alpha）")
													: snapshot.newestKind === "beta" ? L("（Beta 测试版）")
														: snapshot.source === "next" ? L("（next 预览版）")
															: snapshot.newestKind === "rc" ? L("（预览版 rc）") : L("（latest 稳定版）")
											}))
											: githubCheck !== null && githubCheck.aheadOfNpm === true
												? h("span", { className: "dsh-about-status dsh-about-status-warn" },
												L("GitHub 已发布 {kind}v{version}{note}", {
													kind: githubCheck.kind === "alpha" ? L("开发者预览版 ") : githubCheck.kind === "beta" ? L("Beta 测试版 ") : githubCheck.prerelease ? L("预览版 ") : "",
													version: githubCheck.newest,
													note: githubCheck.onNpm === true ? L("（npm 已发布但未标记 latest/next，可手动安装）") : L("（npm 尚未发布，发布后即可一键更新）")
												}))
												: h("span", { className: "dsh-about-status dsh-about-status-ok" }, L("已是最新版本 v{version}", { version: snapshot.current }))
										: h("span", { className: "dsh-about-status dsh-about-status-err" }, String(snapshot.error || "检查失败"))
									: h("span", { className: "dsh-about-muted" }, "点「检查更新」后可从弹窗选择要安装的版本")
							),
							// Node 引擎不满足时提前告知（不影响 updateAvailable 的判定，预检仍会拦）。
							snapshot !== null && snapshot.ok && snapshot.newestNodeCompatible === false && !desktopManaged
								? h("div", { className: "dsh-about-update-line" },
									h("span", { className: "dsh-about-status dsh-about-status-warn" }, L("最新版本 v{version} 要求 Node {range}，当前 Node 不满足，请先升级 Node 再更新。", {
										version: snapshot.newest,
										range: snapshot.newestNodeRange || L("更高版本")
									}))
								)
								: null,
							// 源不可达时的可操作提示：宿主已在失败路径探测出哪个内置源可用，
							// 直接把「fetch failed」翻译成「切到哪个源」（见 index.js unreachableSourceHint）
							snapshot !== null && snapshot.ok === false && snapshot.sourceHint
								? h("div", { className: "dsh-about-update-line" },
									h("span", { className: "dsh-about-status dsh-about-status-warn" }, String(snapshot.sourceHint))
								)
								: null,
							/* 报错历史：表面上只常驻「仍需处理」的失败；已覆盖的旧记录只进感叹号的
							 * 悬停预览与二级菜单，保持页面干净。 */
							failureHistoryError !== null || surfacePendingHistory.length > 0
								? h("div", { className: "dsh-about-history" },
									failureHistoryError !== null
										? h("div", { className: "dsh-about-status dsh-about-status-err" }, String(failureHistoryError))
										: null,
									surfacePendingHistory.length > 0
										? h("div", { className: "dsh-about-history-panel", role: "group", "aria-label": "待处理的报错", tabIndex: 0 },
											surfacePendingHistory.map(renderHistoryEntry)
										)
										: null,
									pendingCopyMessage ? h("div", { role: "status", className: "dsh-about-muted" }, pendingCopyMessage) : null
								)
								: null,
							visibleFailure && h("details", { className: "dsh-about-failure-card", open: true },
								h("summary", { className: "dsh-about-failure-summary" },
									h("span", { className: "dsh-about-failure-summary-title" },
										h("svg", { className: "dsh-about-fail-icon", viewBox: "0 0 16 16", "aria-hidden": "true" },
											h("path", { d: "M8 14.5A6.5 6.5 0 1 1 8 1.5a6.5 6.5 0 0 1 0 13Zm0-9.3a.8.8 0 0 0-.8.8v3a.8.8 0 0 0 1.6 0V6a.8.8 0 0 0-.8-.8Zm0 6.6a.95.95 0 1 0 0-1.9.95.95 0 0 0 0 1.9Z" })
										),
										L("上次更新失败 · {target}{version}", {
											target: lastFailure.kind === "plugin" ? "dsh-about" : "DSH",
											version: lastFailure.target ? " v" + lastFailure.target : ""
										})
									),
									lastFailure.rolledBack === true
										? h("span", { className: "dsh-about-status-ok-badge" }, L("已安全回退到 {version}", { version: lastFailure.installedVersion || L("旧版") }))
										: lastFailure.stage === "preflight"
											? h("span", { className: "dsh-about-status-ok-badge" }, "预检拦截")
											: h("span", { className: "dsh-about-fail-badge" }, "更新失败")
								),
								h("div", { className: "dsh-about-failure-body" },
									h("div", { className: "dsh-about-failure-callout", "data-joi-spot": "1" },
										h("div", { className: "dsh-about-status dsh-about-status-err", "data-joi-spot": "1" }, lastFailure.summary),
										lastFailure.rolledBack === true
											? h("div", { className: "dsh-about-failure-rollback" }, L("✓ 已恢复到 {version}，系统未受改动", { version: lastFailure.installedVersion || L("旧版") }))
											: lastFailure.stage === "preflight"
												? h("div", { className: "dsh-about-failure-rollback" }, "✓ 正式安装保持原版本")
												: null
									),
									lastFailure.checks && lastFailure.checks.length > 0
										? h("div", { className: "dsh-about-fail-steps" },
											h("div", { className: "dsh-about-fail-steps-list" },
												lastFailure.checks.map((chk, idx) => h("div", { key: idx, className: "dsh-about-fail-step-item" },
													h("span", { className: chk.ok ? "dsh-about-step-tag dsh-about-step-pass" : "dsh-about-step-tag dsh-about-step-fail" },
														chk.ok ? "通过" : "失败"
													),
													h("span", { className: "dsh-about-step-name" }, stageLabel(chk.phase)),
													chk.code != null ? h("span", { className: "dsh-about-muted" }, L("（退出码 {code}）", { code: chk.code })) : null,
													chk.dependency ? h("span", { className: "dsh-about-step-dep" }, `${chk.dependency.name}${chk.dependency.version ? "@" + chk.dependency.version : ""}`) : null
												))
											)
										)
										: null,
									failureCopyMessage ? copyStatusLine(failureCopyMessage) : null,
									h("div", { className: "dsh-about-failure-actions" },
										h("button", { type: "button", className: "dsh-about-btn dsh-about-btn-primary", onClick: () => openFailureDetail(visibleFailure) }, "查看详细诊断"),
										h("button", { type: "button", className: "dsh-about-btn", onClick: () => copyFailure(visibleFailure) }, "复制诊断")
									),
									h("pre", { className: "dsh-about-tail", tabIndex: 0 }, formatUpdateFailure(lastFailure))
								)
						),
					npmMode && compatibilityWarnings.length > 0
						? h("div", { className: "dsh-about-compat-line" },
							h("div", { className: "dsh-about-compat-summary" },
								h("span", { className: "dsh-about-status dsh-about-status-warn" }, "已安装插件存在兼容性提示"),
								h("button", {
									type: "button",
									className: "dsh-about-compat-toggle",
									onClick: () => setCompatDetailsOpen((prev) => !prev),
									"aria-expanded": compatDetailsOpen
								}, compatDetailsOpen ? "收起详情" : "查看详情"),
								h("span", {
									className: "dsh-about-compat-icon-wrap",
									tabIndex: 0,
									role: "img",
									"aria-label": "兼容性提示说明",
									"aria-describedby": "dsh-about-compat-explanation"
								},
									h("span", { className: "dsh-about-compat-icon", "aria-hidden": "true" }, "!"),
									h("span", { id: "dsh-about-compat-explanation", className: "dsh-about-compat-menu", role: "tooltip" },
										"部分插件声明的 engines.dsh 或 peer 依赖范围与当前 DSH 版本不匹配，也可能存在清单无法解析或扫描失败。已获精确版本豁免的插件不会提示；预发布版本可能尚未被插件声明支持。这不等于功能一定不可用，也不能保证兼容，请查看详情并确认插件适配情况。"
									)
								)
							),
							compatDetailsOpen
								? h("div", { className: "dsh-about-compat-details" },
									h("ul", { className: "dsh-about-compat-list" },
										compatibilityWarnings.map((w, idx) =>
											h("li", { key: idx, className: "dsh-about-compat-item" },
												w.plugin
													? [
														h("strong", { key: "name" }, `${w.plugin}@${w.version ?? "?"}: `),
														h("span", { key: "mismatches" }, Array.isArray(w.mismatches) ? w.mismatches.join("; ") : "")
													]
													: String(w.error)
											)
										)
									)
								)
								: null
						)
						: null,
					npmMode && snapshot !== null && snapshot.ok && snapshot.updateAvailable
						? h("div", { className: "dsh-about-dialog-hints" },
							snapshot.newestKind === "alpha" ? kindWarn("alpha") : snapshot.newestKind === "beta" ? kindWarn("beta") : null,
							compatWarn()
						)
						: null,
					npmMode && snapshot !== null && snapshot.ok && !pickerOpen && !restarting && (snapshot.updateAvailable || (githubCheck !== null && githubCheck.aheadOfNpm === true && githubCheck.onNpm === true))
						? h("div", { className: "dsh-about-update-line" },
							h("button", { className: "dsh-about-btn", type: "button", onClick: openPicker }, "选择版本安装")
						)
						: null,
					// 桌面端永不渲染版本安装弹窗（stale 状态/外部触发也不允许出现安装入口）。
					npmMode && pickerOpen
						? h("div", { className: "dsh-about-overlay", onClick: (e) => { if (e.target === e.currentTarget && !installing && !restarting) setPickerOpen(false); } },
							h("div", { className: "dsh-about-dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "dsh-about-dialog-title", tabIndex: -1, ref: dialogRef },
								restartDone
									? h("div", null,
										h("div", { className: "dsh-about-dialog-title", id: "dsh-about-dialog-title" }, "重启完成"),
										h("div", { className: "dsh-about-status dsh-about-status-ok" }, L("已安装 v{version} 并自动重启成功，页面即将刷新…", { version: selectedVersion })),
										selfHealed ? h("div", { className: "dsh-about-muted" }, SELF_HEALED_NOTE) : null,
										compatibilityWarnings.length > 0 ? h("div", { className: "dsh-about-status dsh-about-status-warn" }, L("检测到插件与当前 dsh 不兼容：{warnings}", { warnings: compatibilityWarningsText(compatibilityWarnings) })) : null,
										h("div", { className: "dsh-about-dialog-actions" },
											h("button", { className: "dsh-about-btn dsh-about-btn-primary", type: "button", onClick: () => location.reload() }, "立即刷新")
										)
									)
									: restartFailed
										? h("div", null,
											h("div", { className: "dsh-about-dialog-title", id: "dsh-about-dialog-title" }, "自动重启未完成"),
											h("div", { className: "dsh-about-status dsh-about-status-err" }, "新版本未在 10 分钟内就绪。请手动运行 dsh web 启动新版本，或刷新页面重试。"),
											h("div", { className: "dsh-about-dialog-actions" },
												h("button", { className: "dsh-about-btn dsh-about-btn-primary", type: "button", onClick: () => location.reload() }, "刷新页面"),
												h("button", { className: "dsh-about-btn", type: "button", onClick: () => setPickerOpen(false) }, "知道了")
											)
										)
									: restarting
										? h("div", null,
											h("div", { className: "dsh-about-dialog-title", id: "dsh-about-dialog-title" }, "安装成功，正在自动重启"),
											h("div", { className: "dsh-about-status dsh-about-status-ok" }, L("已安装 v{version}，正在以新版本重新启动 dsh…（约需十几秒）", { version: selectedVersion })),
											h("div", { className: "dsh-about-muted" }, "页面会在新版本就绪后自动刷新（关闭设置面板也会继续检测）。"),
											compatibilityWarnings.length > 0 ? h("div", { className: "dsh-about-status dsh-about-status-warn" }, L("检测到插件与当前 dsh 不兼容：{warnings}", { warnings: compatibilityWarningsText(compatibilityWarnings) })) : null
										)
										: manualRestartNeeded
											? h("div", null,
												h("div", { className: "dsh-about-dialog-title", id: "dsh-about-dialog-title" }, "安装成功，需要手动重启"),
												h("div", { className: "dsh-about-status dsh-about-status-warn" }, L("已安装 v{version}，但自动重启未能启动，请手动运行：dsh web", { version: selectedVersion })),
												restartReason !== null ? h("div", { className: "dsh-about-muted" }, L("原因：{reason}", { reason: restartReason })) : null,
											selfHealed ? h("div", { className: "dsh-about-muted" }, SELF_HEALED_NOTE) : null,
											compatibilityWarnings.length > 0 ? h("div", { className: "dsh-about-status dsh-about-status-warn" }, L("检测到插件与当前 dsh 不兼容：{warnings}", { warnings: compatibilityWarningsText(compatibilityWarnings) })) : null,
												h("div", { className: "dsh-about-dialog-actions" },
													h("button", { className: "dsh-about-btn", type: "button", onClick: () => setPickerOpen(false) }, "知道了")
												)
											)
										: installing
											? h("div", null,
												h("div", { className: "dsh-about-dialog-title", id: "dsh-about-dialog-title" }, updateProgress?.stage === "preflight"
													? L("正在隔离预检 v{version}", { version: selectedVersion })
													: L("正在更新到 v{version}", { version: selectedVersion })),
												h("div", { className: "dsh-about-muted" }, updateProgress ? stageLabel(updateProgress.stage) : "正在启动独立更新任务…"),
												updateProgress?.preflightWarnings?.length > 0 ? h("div", { className: "dsh-about-status dsh-about-status-warn" }, "预检发现已安装插件兼容性提示") : null
											)
										: updateResult !== null && !updateResult.ok
											? h("div", { className: "dsh-about-fail-view" },
												h("div", { className: "dsh-about-dialog-title", id: "dsh-about-dialog-title" }, L("更新未完成 · {target}", { target: selectedVersion ? "DSH v" + selectedVersion : L("失败") })),
												h("div", { className: "dsh-about-fail-callout", "data-joi-spot": "1" },
													h("div", { className: "dsh-about-fail-header-row", "data-joi-spot": "1" },
														h("span", { className: "dsh-about-fail-badge" }, L("失败阶段：{stage}", {
															stage: lastFailure?.stage || updateProgress?.stage ? stageLabel(lastFailure?.stage || updateProgress?.stage) : L("校验未通过")
														})),
														lastFailure?.rolledBack === true
															? h("span", { className: "dsh-about-status-ok-badge" }, L("已安全回退到 {version}", { version: lastFailure.installedVersion || L("旧版") }))
															: lastFailure?.stage === "preflight"
																? h("span", { className: "dsh-about-status-ok-badge" }, "隔离预检拦截（原版本未改动）")
																: null
													),
													h("div", { className: "dsh-about-fail-summary-text" }, String(lastFailure?.summary || updateResult.error || L("更新校验未通过，请查看下方日志")))
												),
												lastFailure?.checks && lastFailure.checks.length > 0
													? h("div", { className: "dsh-about-fail-steps" },
														h("div", { className: "dsh-about-fail-section-header" }, "各环节执行结果"),
														h("div", { className: "dsh-about-fail-steps-list" },
															lastFailure.checks.map((chk, idx) => h("div", { key: idx, className: "dsh-about-fail-step-item" },
																h("span", { className: chk.ok ? "dsh-about-step-tag dsh-about-step-pass" : "dsh-about-step-tag dsh-about-step-fail" },
																	chk.ok ? "通过" : "失败"
																),
																h("span", { className: "dsh-about-step-name" }, stageLabel(chk.phase)),
																chk.code != null ? h("span", { className: "dsh-about-muted" }, L("（退出码 {code}）", { code: chk.code })) : null,
																chk.dependency ? h("span", { className: "dsh-about-step-dep" }, L("实际依赖: {dependency}", { dependency: chk.dependency.name + (chk.dependency.version ? "@" + chk.dependency.version : "") })) : null
															))
														)
													)
													: null,
												h("div", { className: "dsh-about-fail-details-wrap" },
													h("div", { className: "dsh-about-fail-section-header" }, "详细报错日志与输出"),
													h("pre", { className: "dsh-about-tail dsh-about-tail-dialog", tabIndex: 0 }, String(updateResult.tail || (lastFailure ? formatUpdateFailure(lastFailure) : "")))
												),
												lastFailure?.hint
													? h("div", { className: "dsh-about-fail-hint" },
														h("strong", null, "修复建议："),
														lastFailure.hint
													)
													: null,
												failureCopyMessage ? copyStatusLine(failureCopyMessage) : null,
												h("div", { className: "dsh-about-dialog-actions" },
													lastFailure?.kind === "dsh" && lastFailure.id === updateResult.id ? renderCopyFailure(lastFailure) : null,
													h("button", { className: "dsh-about-btn", type: "button", onClick: onReselectVersion }, "重选版本"),
													h("button", { className: "dsh-about-btn", type: "button", onClick: () => setPickerOpen(false) }, "关闭")
												)
											)
											: h("div", null,
												h("div", { className: "dsh-about-dialog-title", id: "dsh-about-dialog-title" }, "选择要安装的版本"),
											pluginHasUpdate && !pluginIsLocal
												? h("div", { className: "dsh-about-priority" },
													h("div", { className: "dsh-about-priority-title" }, "建议先更新 dsh-about 插件"),
													h("div", null, L("本插件 v{current} 有新版本 v{next}。安装新版 DSH 后旧插件可能失效，建议先关闭本弹窗，点击「插件版本」行的版本号前往官方插件页面更新。", { current: pluginInfo.version, next: pluginInfo.newest }))
												)
												: null,
												h("div", { className: "dsh-about-dialog-hints" },
													h("div", { className: "dsh-about-muted" }, L("当前 v{version} · 仅列出比当前更新的版本（来自 npm）", { version: (info && info.version) || "…" })),
													h("div", { className: "dsh-about-muted" }, "会先在临时目录试装。安装完成后将自动重启 dsh web，进行中的会话与任务会中断，请确认已保存工作。")
												),
												versions === null && versionsError === null
													? h("div", { className: "dsh-about-muted" }, "正在获取版本列表…")
													: versionsError !== null
														? h("div", { className: "dsh-about-status dsh-about-status-err" }, versionsError)
														: versions.length === 0
															? h("div", { className: "dsh-about-muted" }, "已是最新版本，暂无可安装的更新")
															: h("div", { className: "dsh-about-versions", role: "radiogroup" }, versions.map((entry) => {
																const selected = selectedVersion === entry.version;
																const incompatible = entry.nodeCompatible === false;
																const onKey = (e) => {
																	if (incompatible) return;
																	if (e.key === "Enter" || e.key === " ") {
																		e.preventDefault();
																		setSelectedVersion(entry.version);
																	} else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
																		e.preventDefault();
																		const idx = versions.findIndex((v) => v.version === entry.version);
										const step = e.key === "ArrowDown" ? 1 : -1;
										let next = idx + step;
										// 跳过当前 Node 装不了的版本，避免方向键把选择落到灰项上却无法安装
										while (next >= 0 && next < versions.length && versions[next].nodeCompatible === false) next += step;
										if (next >= 0 && next < versions.length) {
											const parent = e.currentTarget?.parentElement;
											setSelectedVersion(versions[next].version);
											// roving tabIndex 由状态驱动；等重渲染后把焦点移到新选中行，
											// 否则键盘用户会看到「选中变了、焦点环还在旧行」。
											setTimeout(() => {
												const rows = parent?.querySelectorAll?.(".dsh-about-version");
												rows?.[next]?.focus?.();
											}, 0);
										}
									}
																};
																return h("div", {
																	className: "dsh-about-version" + (selected ? " dsh-about-version-sel" : "") + (incompatible ? " dsh-about-version-disabled" : ""),
																	key: entry.version,
																	role: "radio",
																	"aria-checked": selected,
																	"aria-disabled": incompatible ? true : undefined,
																	tabIndex: selected && !incompatible ? 0 : -1,
																	title: incompatible ? "当前 Node 不满足该版本要求，无法安装" : undefined,
																	onClick: () => { if (!incompatible) setSelectedVersion(entry.version); },
																	onKeyDown: onKey
																},
																	h("span", { className: "dsh-about-version-radio" }, selected ? "●" : "○"),
																	h("span", { className: "dsh-about-version-no" }, "v" + entry.version),
																	kindBadge(entry.kind),
																	(Array.isArray(entry.tags) ? entry.tags : []).filter((tag) => !(tag === "alpha" && entry.kind === "alpha") && !(tag === "beta" && entry.kind === "beta") && !(tag === "rc" && entry.kind === "rc")).map((tag) => h("span", { className: "dsh-about-release-badge", key: tag }, tag === "latest" ? "稳定版 latest" : tag === "next" ? "预览版 next" : tag)),
																	entry.onNpm === false ? h("span", { className: "dsh-about-release-badge dsh-about-release-badge-unsynced" }, "npm 未发布") : null,
																	incompatible ? h("span", { className: "dsh-about-node-warn" }, L("当前 Node 不满足 v{version} 的要求{range}", { version: entry.version, range: entry.nodeRange ? L("（要求 {range}）", { range: entry.nodeRange }) : "" })) : null
																);
															})),
												selectedVersion !== null && Array.isArray(versions)
													? (() => {
														const sel = versions.find((v) => v.version === selectedVersion);
														if (sel === undefined) return null;
														const nodeWarn = sel.nodeCompatible === false
															? h("div", { className: "dsh-about-status dsh-about-status-warn" }, L("当前 Node 不满足 v{version} 的要求{range}，请先升级 Node 再安装。", { version: sel.version, range: sel.nodeRange ? L("（要求 {range}）", { range: sel.nodeRange }) : "" }))
															: null;
														const warn = kindWarn(sel.kind);
														const npmNote = sel.onNpm === false
															? h("div", { className: "dsh-about-muted" }, "此版本尚未发布到 npm，无法一键安装；请等待 npm 同步，或从 GitHub 源码构建。")
															: null;
														return h("div", { className: "dsh-about-dialog-hints" }, nodeWarn, warn, npmNote, compatWarn());
													})()
													: null,
												h("div", { className: "dsh-about-dialog-actions" },
													h("button", { className: "dsh-about-btn", type: "button", onClick: () => setPickerOpen(false), disabled: installing || restarting }, "取消"),
													h("button", { className: "dsh-about-btn dsh-about-btn-primary", type: "button", onClick: () => onInstall(selectedVersion), disabled: !selectedVersion || installing || restarting || selectedVersionEntry?.onNpm === false || selectedVersionEntry?.nodeCompatible === false },
														installing ? "正在安装…" : selectedVersionEntry?.onNpm === false ? "npm 未发布，无法安装" : selectedVersionEntry?.nodeCompatible === false ? "当前 Node 不满足，无法安装" : "安装所选版本"
													)
												)
											)
							)
						)
						: null,
					npmMode && historyMenuOpen
					? h("div", { className: "dsh-about-overlay dsh-about-overlay-morph", ref: historyOverlayRef, onClick: (e) => { if (e.target === e.currentTarget) closeHistoryMenu(); } },
						h("div", { className: "dsh-about-dialog dsh-about-dialog-wide dsh-about-dialog-morph", role: "dialog", "aria-modal": "true", "aria-labelledby": "dsh-about-history-title", tabIndex: -1, ref: historyDialogRef },
							h("div", { className: "dsh-about-dialog-title", id: "dsh-about-history-title" }, "报错历史"),
							historyCount > 0
								? h("div", { className: "dsh-about-dialog-hints" },
									h("div", { className: "dsh-about-muted" },
										L("共 {count} 条{detail}；列表可上下滚动查看，最多显示最近 {limit} 条。", {
											count: historyCount,
											limit: HISTORY_DISPLAY_LIMIT,
											detail: pendingCount === 0
												? L("，均已覆盖（目标版本 ≤ 当前安装版本），发灰显示")
												: pendingCount < historyCount
													? L("，其中 {pending} 条仍需处理；已覆盖的记录发灰显示", { pending: pendingCount })
													: L("，按时间倒序")
										})
									)
								)
								: null,
							historyFailed ? h("div", { className: "dsh-about-status dsh-about-status-err" }, String(failureHistoryError)) : null,
							historyLoading
								? h("div", { className: "dsh-about-muted" }, "正在读取…")
								: historyCount > 0
									? h("div", { className: "dsh-about-history-dialog-list", role: "group", "aria-label": "报错历史列表", tabIndex: 0 },
										failureHistory.map(renderHistoryEntry)
									)
									: historyFailed
										? null
										: h("div", { className: "dsh-about-muted" }, "暂无报错记录"),
							historyCopyMessage ? copyStatusLine(historyCopyMessage) : null,
							h("div", { className: "dsh-about-dialog-actions" },
								h("button", { type: "button", className: "dsh-about-btn", onClick: () => loadFailureHistory(), disabled: failureHistoryBusy }, failureHistoryBusy ? "刷新中…" : "刷新"),
								h("button", { type: "button", className: "dsh-about-btn dsh-about-btn-primary", onClick: closeHistoryMenu }, "关闭")
							)
						)
					)
					: null,
					npmMode && failureDialogOpen && shownFailure
					? h("div", { className: "dsh-about-overlay", onClick: (e) => { if (e.target === e.currentTarget) closeFailureDialog(); } },
						h("div", { className: "dsh-about-dialog dsh-about-dialog-wide", role: "dialog", "aria-modal": "true", "aria-labelledby": "dsh-about-failure-title", tabIndex: -1, ref: failureDialogRef },
							h("div", { className: "dsh-about-dialog-title", id: "dsh-about-failure-title" },
								L("更新失败诊断 · {target}{version}", {
									target: shownFailure.kind === "plugin" ? "dsh-about" : "DSH",
									version: shownFailure.target ? " v" + shownFailure.target : ""
								})
							),
							h("div", { className: "dsh-about-fail-callout", "data-joi-spot": "1" },
								h("div", { className: "dsh-about-fail-header-row", "data-joi-spot": "1" },
									h("span", { className: "dsh-about-fail-badge" }, L("失败阶段：{stage}", { stage: shownFailure.stage ? stageLabel(shownFailure.stage) : L("校验未通过") })),
									shownFailure.rolledBack === true
										? h("span", { className: "dsh-about-status-ok-badge" }, L("已安全回退到 {version}", { version: shownFailure.installedVersion || L("旧版") }))
										: shownFailure.stage === "preflight"
											? h("span", { className: "dsh-about-status-ok-badge" }, "隔离预检拦截（原版本未改动）")
											: null
								),
								h("div", { className: "dsh-about-fail-summary-text" }, shownFailure.summary)
							),
							shownFailure.checks && shownFailure.checks.length > 0
								? h("div", { className: "dsh-about-fail-steps" },
									h("div", { className: "dsh-about-fail-section-header" }, "各环节执行结果"),
									h("div", { className: "dsh-about-fail-steps-list" },
										shownFailure.checks.map((chk, idx) => h("div", { key: idx, className: "dsh-about-fail-step-item" },
											h("span", { className: chk.ok ? "dsh-about-step-tag dsh-about-step-pass" : "dsh-about-step-tag dsh-about-step-fail" },
												chk.ok ? "通过" : "失败"
											),
											h("span", { className: "dsh-about-step-name" }, stageLabel(chk.phase)),
											chk.code != null ? h("span", { className: "dsh-about-muted" }, L("（退出码 {code}）", { code: chk.code })) : null,
											chk.dependency ? h("span", { className: "dsh-about-step-dep" }, L("实际依赖: {dependency}", { dependency: chk.dependency.name + (chk.dependency.version ? "@" + chk.dependency.version : "") })) : null
										))
									)
								)
								: null,
							h("div", { className: "dsh-about-fail-details-wrap" },
								h("div", { className: "dsh-about-fail-section-header" }, "详细诊断与调用栈"),
								h("pre", { className: "dsh-about-tail dsh-about-tail-dialog", tabIndex: 0 }, formatUpdateFailure(shownFailure))
							),
							shownFailure.hint
								? h("div", { className: "dsh-about-fail-hint" },
									h("strong", null, "修复建议："),
									shownFailure.hint
								)
								: null,
							shownCopyMessage ? copyStatusLine(shownCopyMessage) : null,
							h("div", { className: "dsh-about-dialog-actions" },
								h("button", { type: "button", className: "dsh-about-btn dsh-about-btn-primary", onClick: () => copyFailure(shownFailure) }, "复制诊断"),
								h("button", { className: "dsh-about-btn", type: "button", onClick: closeFailureDialog }, "关闭")
							)
						)
					)
					: null
				),
				authDialogOpen
					? h("div", { className: "dsh-about-overlay dsh-about-overlay-morph", ref: authOverlayRef, onClick: (e) => { if (e.target === e.currentTarget) closeAuthDialog(); } },
						h("div", { className: "dsh-about-dialog dsh-about-auth-dialog dsh-about-dialog-morph", role: "dialog", "aria-modal": "true", "aria-labelledby": "dsh-about-auth-dialog-title", tabIndex: -1, ref: authDialogRef },
							h("div", { className: "dsh-about-dialog-title", id: "dsh-about-auth-dialog-title" }, "GitHub 认证"),
							h("div", { className: "dsh-about-auth-dialog-state" },
								authState === null
									? L("正在检测认证状态…")
									: authAuthed
										? L("当前已认证：{masked}{source}", {
											masked: authState.masked,
											source: authState.fromEnv ? L("（来自 GITHUB_TOKEN 环境变量）") : L("（账号级 5000 次/小时）")
										})
										: L("当前未认证：匿名调用受出口 IP 60 次/小时限制")
							),
							h("div", { className: "dsh-about-auth-recommend" },
								h("span", { className: "dsh-about-auth-recommend-badge" }, "推荐"),
								h("span", null, "推荐使用在线认证：自动打开 GitHub 授权页完成授权，无需手动生成和复制 token。")
							),
							h("div", { className: "dsh-about-auth-options", role: "group" },
								h("button", {
									className: "dsh-about-auth-option" + (authPanel === "device" ? " dsh-about-auth-option-on" : ""),
									type: "button",
									"aria-pressed": authPanel === "device",
									onClick: () => selectAuthOpt("device")
								},
									h("span", { className: "dsh-about-auth-option-title" }, "在线认证", h("span", { className: "dsh-about-auth-option-badge" }, "推荐")),
									h("span", { className: "dsh-about-auth-option-desc" }, "自动打开 GitHub 授权页完成授权")
								),
								h("button", {
									className: "dsh-about-auth-option" + (authPanel === "custom" ? " dsh-about-auth-option-on" : ""),
									type: "button",
									"aria-pressed": authPanel === "custom",
									onClick: () => selectAuthOpt("custom")
								},
									h("span", { className: "dsh-about-auth-option-title" }, "令牌认证"),
									h("span", { className: "dsh-about-auth-option-desc" }, "粘贴 GitHub 个人访问令牌连接")
								)
							),
							authPanel === "device"
								? h("div", { className: "dsh-about-auth-detail" },
									renderAuthTutorial("在线认证 · 使用教程", [
										"点「开始认证」后，浏览器会自动打开 GitHub 授权页。",
										"把本窗口显示的授权码输入到 GitHub 授权页并确认授权。",
										"完成后本窗口会自动保存 token 并刷新版本记录，无需手动复制。"
									]),
									renderDevicePanel()
								)
								: authPanel === "custom"
									? h("div", { className: "dsh-about-auth-detail" },
										renderAuthTutorial("令牌认证 · 使用教程", [
											"在 GitHub 打开「Settings → Developer settings → Personal access tokens」，新建一个个人访问令牌（PAT）。",
											"本项目只读公开仓库，不需要勾选任何权限范围（scope）；复制生成的令牌（通常以 ghp_ 开头）。",
											"把令牌粘贴到下方输入框，点「保存」；不确定时可以先用「测试连接」检查是否可用。"
										]),
										renderCustomPanel()
									)
									: h("div", { className: "dsh-about-auth-tutorial" },
										h("div", { className: "dsh-about-auth-tutorial-title" }, "使用教程"),
										h("div", { className: "dsh-about-auth-tutorial-hint" }, "点上面的「在线认证」或「令牌认证」，这里会显示对应的操作步骤。")
									),
							h("div", { className: "dsh-about-dialog-actions" },
									h("button", { className: "dsh-about-btn", type: "button", onClick: closeAuthDialog }, "关闭")
							)
						)
					)
					: null,
				h("div", { className: "dsh-about-releases" },
					h("div", { className: "dsh-about-releases-head" },
						h("span", { className: "dsh-about-releases-title" }, "版本更新记录"),
						h("span", { className: "dsh-about-muted" }, "（官方GitHub最多拉取10个版本）"),
						failBadge
							? h("span", { className: "dsh-about-fail-badge" },
								h("svg", { className: "dsh-about-fail-icon", viewBox: "0 0 16 16", "aria-hidden": "true" },
									h("path", { d: "M8 14.5A6.5 6.5 0 1 1 8 1.5a6.5 6.5 0 0 1 0 13Zm0-9.3a.8.8 0 0 0-.8.8v3a.8.8 0 0 0 1.6 0V6a.8.8 0 0 0-.8-.8Zm0 6.6a.95.95 0 1 0 0-1.9.95.95 0 0 0 0 1.9Z" })
								),
								"拉取失败"
							)
							: null,
						h("button", { className: "dsh-about-btn dsh-about-refresh", type: "button", onClick: onRefresh, disabled: refreshing },
							refreshing ? "刷新中…" : "刷新"
						)
					),
					releases === null
						? h("div", { className: "dsh-about-muted" }, "正在获取版本记录…")
						: releases.ok === false
							? h("div", { className: "dsh-about-status dsh-about-status-err" }, String(releases.error || "获取版本记录失败"))
							: releases.releases.length === 0
								? h("div", { className: "dsh-about-muted" }, "暂无版本记录")
								: h("div", null, releases.releases.map((release, index) => {
									const hasBody = typeof release.body === "string" && release.body !== "";
									const expanded = expandedReleases.has(release.version);
									return h("div", { className: "dsh-about-release", key: release.version },
										h("div", { className: "dsh-about-release-head", role: hasBody ? "button" : undefined, tabIndex: hasBody ? 0 : undefined, "aria-expanded": hasBody ? expanded : undefined, onClick: hasBody ? () => toggleRelease(release.version) : undefined, onKeyDown: hasBody ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleRelease(release.version); } } : undefined },
											h("span", { className: "dsh-about-release-ver" }, "v" + release.version),
											index === 0 ? h("span", { className: "dsh-about-release-hot" }, "最新") : null,
											release.kind === "alpha" ? h("span", { className: "dsh-about-badge-alpha" }, desktopManaged ? "开发者预览版（桌面端不安装）" : "开发者预览版") : release.kind === "beta" ? h("span", { className: "dsh-about-badge-beta" }, "Beta 测试版") : release.kind === "rc" ? h("span", { className: "dsh-about-release-badge" }, "预览版") : release.prerelease ? h("span", { className: "dsh-about-release-badge" }, "预览版") : null,
											release.publishedAt !== "" ? h("span", { className: "dsh-about-muted" }, release.publishedAt) : null,
											hasBody ? h("span", { className: "dsh-about-release-toggle", title: expanded ? "收起描述" : "展开描述", "aria-label": expanded ? "收起描述" : "展开描述" },
												h("span", { className: "dsh-about-release-arrow" + (expanded ? " dsh-about-release-arrow-open" : "") })
											) : null
										),
										hasBody ? h("div", { className: "dsh-about-release-body", "data-rel": release.version, ref: (el) => { if (el) releaseBodyEls.current.set(release.version, el); else releaseBodyEls.current.delete(release.version); } }, renderReleaseBody(release.body)) : null
									);
								}))
				),
				successShow
					? h("div", { className: "dsh-about-success-overlay", role: "status", "aria-live": "polite" },
						h("div", { className: "dsh-about-success-card" },
							h("svg", { className: "dsh-about-success-icon", viewBox: "0 0 52 52", "aria-hidden": "true" },
								h("circle", { className: "dsh-about-success-circle", cx: "26", cy: "26", r: "24" }),
								h("path", { className: "dsh-about-success-check", d: "M15 27l8 8 15-18" })
							),
							h("div", { className: "dsh-about-success-text" }, "拉取成功")
						)
					)
					: null
			);
		}

		/* ───────────── 插件页「设置」：自动清理设置（诊断历史 / 旧版完整快照） ───────────── */
		const CLEANUP_RETENTIONS = [["today", "当天"], ["7d", "7 天"], ["30d", "30 天"], ["never", "永久"]];
		const CLEANUP_SNAPSHOT_COUNTS = [[1, "最近 1 份"], [2, "最近 2 份"]];
		function AboutCleanupSettings(props) {
			useLocaleRevision();
			const subject = props && typeof props === "object" ? props.subject : null;
			const isOurBundle = Boolean(subject && subject.kind === "bundle" && subject.pkg && subject.pkg.name === PLUGIN_ID);
			const [state, setState] = useState(null);
			const [error, setError] = useState(null);
			const [saving, setSaving] = useState(false);
			const [savedNote, setSavedNote] = useState(null);
			const [pendingKeep, setPendingKeep] = useState(null);
			const seqRef = useRef(0);
			const mountedRef = useRef(true);
			useEffect(() => {
				mountedRef.current = true;
				return () => {
					mountedRef.current = false;
					seqRef.current += 1;
				};
			}, []);
			const applyData = (data) => {
				if (!data || data.ok !== true) {
					setError(String((data && data.error) || L("读取清理设置失败：{error}", { error: L("未知错误") })));
					return;
				}
				setState({
					settings: data.settings && typeof data.settings === "object" ? data.settings : {},
					backups: Array.isArray(data.backups) ? data.backups : [],
					failures: Array.isArray(data.failures) ? data.failures : []
				});
				setError(null);
			};
			const load = () => {
				setError(null);
				seqRef.current += 1;
				const seq = seqRef.current;
				fetchJson(ENDPOINT + "/cleanup", { cache: "no-store" }, 15000)
					.then((data) => {
						if (seq === seqRef.current && mountedRef.current) applyData(data);
					})
					.catch((err) => {
						if (seq === seqRef.current && mountedRef.current) setError(L("读取清理设置失败：{error}", { error: requestErrorMessage(err) }));
					});
			};
			useEffect(() => {
				if (!isOurBundle) return undefined;
				load();
				return undefined;
			}, [isOurBundle]);
			const save = (patch) => {
				if (saving) return;
				const seq = ++seqRef.current;
				setSaving(true);
				setPendingKeep(null);
				setError(null);
				setSavedNote(null);
				fetchJson(ENDPOINT + "/cleanup", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(patch)
				}, 20000)
					.then((data) => {
						if (seq !== seqRef.current || !mountedRef.current) return;
						if (!data || data.ok !== true) {
							setError(L("保存失败：{error}", { error: String((data && data.error) || L("未知错误")) }));
							return;
						}
						if (data.overviewFailed) {
							setState(null);
							setError(L("已保存，暂时无法读取清理明细"));
							return;
						}
						applyData(data);
						setSavedNote(data.cleanup?.failed ? "已保存，部分文件未能清理，将在下次清理时重试"
							: data.cleanup?.skipped ? "已保存，更新或恢复任务结束后再清理"
								: "已保存并自动清理");
					})
					.catch((err) => {
						if (seq === seqRef.current && mountedRef.current) setError(L("保存失败：{error}", { error: requestErrorMessage(err) }));
					})
					.finally(() => {
						if (seq === seqRef.current && mountedRef.current) setSaving(false);
					});
			};
			if (!isOurBundle) return null;
			const { settings = {}, backups = [], failures = [] } = state || {};
			const timeLabel = (value) => {
				const date = new Date(Number(value));
				if (!Number.isFinite(date.getTime()) || date.getTime() <= 0) return "—";
				return date.toLocaleString(undefined, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
			};
			const choose = (field, value) => {
				setPendingKeep(null);
				if (settings[field] === value) return;
				if (field === "backupKeep" && backups.length > value && value < settings.backupKeep) {
					setPendingKeep(value);
					return;
				}
				save({ [field]: value });
			};
			const settingRow = (title, hint, field, choices) =>
				h("div", { className: "dsh-about-cleanup-row" },
					h("div", { className: "dsh-about-cleanup-label" },
						h("div", { className: "dsh-about-cleanup-title" }, title),
						h("div", { className: "dsh-about-cleanup-meta" }, hint)
					),
					h("div", { className: "dsh-about-cleanup-options", role: "group", "aria-label": title },
						choices.map(([value, label]) => h("button", {
							key: value, type: "button", className: "dsh-about-cleanup-option",
							"aria-pressed": settings[field] === value,
							disabled: saving, onClick: () => choose(field, value)
						}, label))
					)
				);
			const records = (title, items, empty, renderItem) =>
				h("section", { className: "dsh-about-cleanup-section", "aria-label": title },
					h("div", { className: "dsh-about-cleanup-title" }, title,
						h("span", { className: "dsh-about-cleanup-badge" }, String(items.length))
					),
					items.length > 0
						? h("ul", { className: "dsh-about-cleanup-list", tabIndex: items.length > 3 ? 0 : undefined }, items.map(renderItem))
						: h("div", { className: "dsh-about-cleanup-meta dsh-about-cleanup-empty" }, empty)
				);
			return h("div", { className: "dsh-about dsh-about-cleanup" },
				h("div", null,
					h("div", { className: "dsh-about-cleanup-head" },
						h("div", { className: "dsh-about-cleanup-heading" }, "自动清理设置"),
						h("div", { className: "dsh-about-cleanup-status", role: "status" },
							saving ? "正在保存并清理…" : error ? "" : state ? savedNote || "修改后自动保存" : "正在读取清理设置…"
						)
					),
					error ? h("div", { className: "dsh-about-status dsh-about-status-err", role: "alert" }, error,
						!state ? h("button", { className: "dsh-about-btn", type: "button", onClick: load }, "重新加载") : null
					) : null,
					state ? h("div", { className: "dsh-about-cleanup-controls" },
						settingRow("诊断历史保留时长", "超过此期限的更新失败记录会自动删除。", "diagnosticRetention", CLEANUP_RETENTIONS),
						settingRow("旧版完整快照保留份数", "保留最近的 DSH 程序副本，供更新失败时回滚。", "backupKeep", CLEANUP_SNAPSHOT_COUNTS),
						pendingKeep !== null ? h("div", { className: "dsh-about-cleanup-confirm", role: "alert" },
							h("span", null, L("将删除 {count} 份较早的快照，删除后无法撤销。", { count: backups.length - pendingKeep })),
							h("button", { type: "button", className: "dsh-about-btn", onClick: () => setPendingKeep(null) }, "取消"),
							h("button", { type: "button", className: "dsh-about-btn dsh-about-btn-primary", onClick: () => save({ backupKeep: pendingKeep }) }, "确认清理")
						) : null
					) : null
				),
				state ? records("旧版完整快照", backups, "暂无快照", (snapshot) =>
					h("li", { key: snapshot.name, className: "dsh-about-cleanup-item" },
						h("span", { className: "dsh-about-cleanup-main" }, "DSH v" + snapshot.version),
						h("time", { className: "dsh-about-cleanup-meta" }, L("创建于 {time}", { time: timeLabel(snapshot.createdAt) })),
						h("span", { className: "dsh-about-cleanup-badge " + (snapshot.kept ? "dsh-about-cleanup-kept" : "dsh-about-cleanup-drop") },
							snapshot.kept ? "保留中" : "待清理")
					)
				) : null,
				state ? records("诊断历史", failures, "暂无诊断记录", (report) =>
					h("li", { key: [report.id, report.finishedAt, report.target].join(":"), className: "dsh-about-cleanup-item" },
						h("span", { className: "dsh-about-cleanup-main" }, report.kind === "plugin" ? "dsh-about" : "DSH",
							" v" + (report.target || "?") + " · " + stageLabel(report.stage)),
						h("time", { className: "dsh-about-cleanup-meta" }, timeLabel(report.finishedAt)),
						report.superseded ? h("span", { className: "dsh-about-cleanup-badge" }, "已覆盖") : null,
						h("div", { className: "dsh-about-cleanup-meta dsh-about-cleanup-summary" }, String(report.summary || report.error || ""))
					)
				) : null
			);
		}

		/* ───────────── 插件注册 ───────────── */
		const plugin = {
			name: PLUGIN_ID,
			inject: ["slots", "locale"],
			apply(ctx) {
				runtimeCtx = ctx;
				const tag = ensureCss();
				const t = ctx.locale.bind(NS);
				translate = t;
				restoreWhiteScreenGuard();
				ctx.effect(() => () => {
					tag.remove();
					// 插件被禁用/卸载时不能留下后台计时器与白屏自救监听。
					disarmWhiteScreenGuard();
					pluginUpdateStore.set(false);
				}, PLUGIN_ID + ": styles");
				ctx.effect(() => ctx.locale.register(NS, DICT), PLUGIN_ID + ": dictionaries");
				ctx.slots.inject("settings.section", () =>
					ctx.slots.register({
						name: "settings.section",
						id: "about",
						order: 90,
						locale: NS,
						label: () => t("关于")
					}, AboutSection)
				);
				// 官方 settings.section.icon 槽（较新的 DSH）。旧 DSH 没有该槽时不能影响主面板。
				try {
					ctx.slots.inject("settings.section.icon", () =>
						ctx.slots.register({
							name: "settings.section.icon",
							id: "about",
							order: 90,
							locale: NS,
							label: () => t("关于")
						}, AboutIcon)
					);
				} catch {
					/* 旧 DSH 未声明 settings.section.icon：退回宿主默认导航图标 */
				}
				// 官方插件详情页「设置」标签：自动清理设置（诊断历史保留时长 / 旧版完整快照保留份数）。
				ctx.slots.inject("plugins.bundle.settings", () =>
					ctx.slots.register({
						name: "plugins.bundle.settings",
						id: "dsh-about-cleanup",
						order: 100,
						locale: NS,
						label: () => t("自动清理")
					}, AboutCleanupSettings)
				);
			}
		};

		Object.assign(exports, plugin);
		return module.exports;
	}
});

//# sourceURL=dsh-about/client.js
