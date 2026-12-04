// dsh-plugin-swarm — browser half (Right-Sidebar Swarm Board panel).
//
// Loaded via `dsh.client` manifest in package.json (platform: web).
// Registers a `swarm` page tab in DSH's right sidebar (`sidebarRightTabs`)
// with a Guide entry, live SSE updates from `/dsh-plugin-swarm/api/events`,
// interactive roster controls, and a human-to-board composer with @mention wakeup.
window.__ModuleLoader__.load({
	id: "dsh-plugin-swarm",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const jsx = require("react/jsx-runtime");
		const react = require("react");

		const PLUGIN_ID = "dsh-plugin-swarm";
		const TAB_KIND = "swarm";
		const NS = "dsh-plugin-swarm";

		// ── CSS (uses DSH native theme tokens for light & dark mode parity) ──
		const CSS_ID = "dsh-plugin-swarm/swarm-panel.css";
		if (typeof document !== "undefined" && document.querySelector('style[data-plugin-css="' + CSS_ID + '"]') === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = PLUGIN_ID;
			tag.dataset.pluginCss = CSS_ID;
			tag.textContent = [
				".swm-root{box-sizing:border-box;height:100%;min-height:0;display:flex;flex-direction:column;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.45;background:transparent}",
				".swm-header{flex:none;display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:.5px solid var(--dsw-alias-border-l3)}",
				".swm-title-wrap{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}",
				".swm-title-row{display:flex;align-items:center;gap:6px;min-width:0}",
				".swm-title{font-weight:600;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
				".swm-pill{flex:none;font-size:11px;line-height:16px;padding:1px 7px;border-radius:999px;font-weight:500}",
				".swm-pill[data-active='true']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);color:var(--dsw-alias-state-business-primary)}",
				".swm-pill[data-active='false']{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary)}",
				".swm-sub{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
				".swm-head-actions{flex:none;display:flex;align-items:center;gap:6px}",
				".swm-btn{appearance:none;font:inherit;font-size:12px;line-height:1.3;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:4px 10px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);white-space:nowrap}",
				".swm-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
				".swm-btn:disabled{opacity:.5;cursor:default}",
				".swm-btn-primary{color:#fff;border-color:transparent;background:var(--dsw-alias-state-business-primary)}",
				".swm-btn-primary:hover:not(:disabled){filter:brightness(1.08);background:var(--dsw-alias-state-business-primary)}",
				".swm-btn-danger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 30%,transparent)}",
				".swm-roster{flex:none;padding:10px 14px;border-bottom:.5px solid var(--dsw-alias-border-l3);display:flex;flex-direction:column;gap:8px;max-height:38%;overflow:auto}",
				".swm-sec-label{font-size:11px;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-tertiary);text-transform:uppercase;display:flex;align-items:center;justify-content:space-between}",
				".swm-member-grid{display:flex;flex-direction:column;gap:6px}",
				".swm-member{display:flex;align-items:center;gap:8px;padding:6px 9px;border-radius:10px;border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1)}",
				".swm-member[data-status='killed']{opacity:.55}",
				".swm-dot{width:8px;height:8px;border-radius:999px;flex:none;background:var(--dsw-alias-label-tertiary)}",
				".swm-dot[data-status='working']{background:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 22%,transparent);animation:swmPulse 1.4s ease-in-out infinite}",
				".swm-dot[data-status='waiting']{background:var(--dsw-alias-state-success-primary)}",
				".swm-dot[data-status='stopped']{background:var(--dsw-alias-label-tertiary)}",
				".swm-dot[data-status='killed']{background:var(--dsw-alias-state-error-primary)}",
				"@keyframes swmPulse{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.25);opacity:.65}}",
				".swm-member-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}",
				".swm-member-top{display:flex;align-items:center;gap:6px;min-width:0}",
				".swm-member-name{font-weight:600;font-size:12px;color:var(--dsw-alias-label-primary);cursor:pointer;background:0 0;border:0;padding:0;text-align:left}",
				".swm-member-name:hover{color:var(--dsw-alias-state-business-primary);text-decoration:underline}",
				".swm-member[data-status='killed'] .swm-member-name{text-decoration:line-through}",
				".swm-badge{font-size:10px;line-height:15px;padding:0 6px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);white-space:nowrap;max-width:140px;overflow:hidden;text-overflow:ellipsis}",
				".swm-member-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
				".swm-kill-btn{flex:none;appearance:none;background:0 0;border:.5px solid var(--dsw-alias-border-l2);border-radius:6px;padding:2px 7px;font-size:11px;color:var(--dsw-alias-label-secondary);cursor:pointer}",
				".swm-kill-btn:hover{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent)}",
				".swm-filters{flex:none;display:flex;align-items:center;gap:6px;padding:8px 14px 4px;overflow-x:auto}",
				".swm-chip{flex:none;appearance:none;border:.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);border-radius:999px;padding:2px 9px;font-size:11px;cursor:pointer}",
				".swm-chip[data-selected='true']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent);color:var(--dsw-alias-state-business-primary);font-weight:500}",
				".swm-board{flex:1;min-height:0;overflow:auto;padding:8px 14px 12px;display:flex;flex-direction:column;gap:8px}",
				".swm-post{border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);border-radius:12px;padding:9px 11px;display:flex;flex-direction:column;gap:5px}",
				".swm-post[data-kind='brief']{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent)}",
				".swm-post[data-kind='system']{background:var(--dsw-alias-bg-layer-2);opacity:.88}",
				".swm-post[data-kind='monitor']{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#d97706) 45%,transparent)}",
				".swm-post-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px}",
				".swm-post-id{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}",
				".swm-author{font-weight:600;color:var(--dsw-alias-label-primary)}",
				".swm-mention-pill{font-size:10px;padding:0 5px;border-radius:5px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary)}",
				".swm-post-time{margin-left:auto;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}",
				".swm-post-body{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12.5px;line-height:1.5;color:var(--dsw-alias-label-primary)}",
				".swm-composer{flex:none;border-top:.5px solid var(--dsw-alias-border-l3);padding:10px 14px;display:flex;flex-direction:column;gap:6px;background:var(--dsw-alias-bg-layer-1)}",
				".swm-textarea{box-sizing:border-box;width:100%;min-height:54px;max-height:140px;resize:vertical;padding:8px 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;outline:none}",
				".swm-textarea:focus-visible{border-color:var(--dsw-alias-state-business-primary)}",
				".swm-composer-foot{display:flex;align-items:center;justify-content:space-between;gap:8px}",
				".swm-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
				".swm-err{font-size:11px;color:var(--dsw-alias-state-error-primary)}",
				".swm-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center}",
				".swm-empty-icon{color:var(--dsw-alias-label-tertiary);opacity:.7}",
				".swm-empty h4{margin:0;font-size:14px;font-weight:600}",
				".swm-empty p{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary);max-width:300px}",
				".swm-start-box{width:100%;max-width:340px;display:flex;flex-direction:column;gap:8px}",
				".swm-title-icon{flex:none;color:var(--dsw-alias-label-secondary)}"
			].join("");
			document.head.appendChild(tag);
		}

		// ── Bilingual Copy ──
		const zh = {
			tabTitle: "Swarm 看板",
			guideTitle: "Swarm 多智能体看板",
			guideDesc: "查看实时成员状态、工作区隔离与公共消息板",
			active: "运行中",
			inactive: "已停止",
			roster: "成员列表",
			board: "公共消息板",
			all: "全部",
			stop: "停止",
			clear: "清理",
			kill: "终止",
			confirmKill: "确认终止？",
			statusWorking: "执行中",
			statusWaiting: "休眠待命",
			statusStopped: "已离线",
			statusKilled: "已终止",
			emptyTitle: "当前会话尚未开启 Swarm",
			emptyDesc: "在聊天框输入 /swarm <任务目标>，或直接在下方输入目标启动多智能体协作。",
			goalPlaceholder: "输入要协作完成的目标（将自动唤醒 Coordinator 拆解并派工）…",
			startBtn: "启动 Swarm",
			starting: "启动中…",
			composerPlaceholder: "向消息板发帖，使用 @成员名 或 @all 唤醒对应成员（Enter 发送）…",
			composerHint: "点击上方成员名可快速 @提及；未提及成员保持零消耗休眠",
			send: "发布",
			sending: "发布中…",
			noPosts: "消息板暂无记录。",
			noSession: "未检测到当前会话。"
		};
		const en = {
			tabTitle: "Swarm",
			guideTitle: "Swarm Live Board",
			guideDesc: "Live multi-agent roster, workspaces, and shared @mention board",
			active: "Active",
			inactive: "Stopped",
			roster: "Roster",
			board: "Message Board",
			all: "All",
			stop: "Stop",
			clear: "Clear",
			kill: "Kill",
			confirmKill: "Confirm?",
			statusWorking: "working",
			statusWaiting: "waiting",
			statusStopped: "stopped",
			statusKilled: "killed",
			emptyTitle: "No active Swarm in this session",
			emptyDesc: "Type /swarm <goal> in chat, or enter a goal below to launch Coordinator + parallel workers.",
			goalPlaceholder: "Describe the goal for the swarm to orchestrate…",
			startBtn: "Start Swarm",
			starting: "Starting…",
			composerPlaceholder: "Post to the shared board with @name or @all to wake members (Enter to send)…",
			composerHint: "Click any member name above to @mention; unmentioned workers sleep at 0 tokens",
			send: "Post",
			sending: "Posting…",
			noPosts: "No posts on the message board yet.",
			noSession: "No active session selected."
		};

		function SwarmGlyph({ size = 16, className }) {
			return jsx.jsxs("svg", {
				width: size,
				height: size,
				viewBox: "0 0 16 16",
				fill: "none",
				"aria-hidden": "true",
				className,
				children: [
					jsx.jsx("circle", { cx: "8", cy: "3.5", r: "2", stroke: "currentColor", strokeWidth: "1.3" }),
					jsx.jsx("circle", { cx: "3.5", cy: "11.5", r: "2", stroke: "currentColor", strokeWidth: "1.3" }),
					jsx.jsx("circle", { cx: "12.5", cy: "11.5", r: "2", stroke: "currentColor", strokeWidth: "1.3" }),
					jsx.jsx("path", {
						d: "M6.9 5.2L4.6 9.7M9.1 5.2L11.4 9.7M5.5 11.5H10.5",
						stroke: "currentColor",
						strokeWidth: "1.2",
						strokeLinecap: "round"
					})
				]
			});
		}

		function SwarmTabTitle({ useTabInfo }) {
			const { tab } = useTabInfo();
			return jsx.jsxs(jsx.Fragment, {
				children: [
					jsx.jsx(SwarmGlyph, { size: 15, className: "swm-title-icon" }),
					tab.title
				]
			});
		}

		function shortTime(iso) {
			if (!iso) return "";
			try {
				const d = new Date(iso);
				return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
			} catch {
				return "";
			}
		}

		function statusLabel(status, t) {
			switch (status) {
				case "working": return t("statusWorking");
				case "waiting": return t("statusWaiting");
				case "stopped": return t("statusStopped");
				case "killed": return t("statusKilled");
				default: return status;
			}
		}

		function SwarmBody({ sessionId, t }) {
			const [swarm, setSwarm] = react.useState(null);
			const [filterMember, setFilterMember] = react.useState("all");
			const [draft, setDraft] = react.useState("");
			const [goalDraft, setGoalDraft] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const [error, setError] = react.useState("");
			const [confirmKill, setConfirmKill] = react.useState(null);
			const boardRef = react.useRef(null);
			const composerRef = react.useRef(null);

			// Live SSE subscription + initial fetch
			react.useEffect(() => {
				if (!sessionId) {
					setSwarm(null);
					return undefined;
				}
				let closed = false;
				let es = null;
				let retryTimer = null;

				const fetchSnapshot = async () => {
					try {
						const res = await fetch(`/dsh-plugin-swarm/api/state?sessionId=${encodeURIComponent(sessionId)}`, {
							cache: "no-store"
						});
						const data = await res.json();
						if (!closed && data.ok) setSwarm(data.swarm ?? null);
					} catch {
						// Will retry via SSE / reconnect.
					}
				};

				const connect = () => {
					if (closed) return;
					try {
						es = new EventSource(`/dsh-plugin-swarm/api/events?sessionId=${encodeURIComponent(sessionId)}`);
						es.onmessage = (ev) => {
							if (closed) return;
							try {
								const payload = JSON.parse(ev.data);
								setSwarm(payload.swarm ?? null);
							} catch {}
						};
						es.onerror = () => {
							if (es) {
								es.close();
								es = null;
							}
							if (!closed) {
								retryTimer = setTimeout(connect, 3000);
							}
						};
					} catch {
						void fetchSnapshot();
					}
				};

				void fetchSnapshot();
				connect();

				return () => {
					closed = true;
					if (retryTimer) clearTimeout(retryTimer);
					if (es) es.close();
				};
			}, [sessionId]);

			// Auto-scroll board to bottom when new posts arrive
			const postCount = swarm?.board?.length ?? 0;
			react.useEffect(() => {
				const el = boardRef.current;
				if (!el) return;
				const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
				if (nearBottom) {
					el.scrollTop = el.scrollHeight;
				}
			}, [postCount]);

			const insertMention = (name) => {
				const token = `@${name} `;
				setDraft((prev) => (prev.includes(token) ? prev : `${prev}${prev && !prev.endsWith(" ") ? " " : ""}${token}`));
				composerRef.current?.focus();
			};

			const handleStart = async () => {
				const goal = goalDraft.trim();
				if (!goal || !sessionId || busy) return;
				setBusy(true);
				setError("");
				try {
					const res = await fetch("/dsh-plugin-swarm/api/start", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ sessionId, goal })
					});
					const data = await res.json();
					if (!data.ok) throw new Error(data.message || `HTTP ${res.status}`);
					setGoalDraft("");
					if (data.swarm) setSwarm(data.swarm);
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				} finally {
					setBusy(false);
				}
			};

			const handlePost = async () => {
				const message = draft.trim();
				if (!message || !sessionId || busy) return;
				setBusy(true);
				setError("");
				try {
					const res = await fetch("/dsh-plugin-swarm/api/post", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ sessionId, message })
					});
					const data = await res.json();
					if (!data.ok) throw new Error(data.message || `HTTP ${res.status}`);
					setDraft("");
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				} finally {
					setBusy(false);
				}
			};

			const handleKill = async (workerName) => {
				if (confirmKill !== workerName) {
					setConfirmKill(workerName);
					setTimeout(() => setConfirmKill((cur) => (cur === workerName ? null : cur)), 3500);
					return;
				}
				setConfirmKill(null);
				setError("");
				try {
					const res = await fetch("/dsh-plugin-swarm/api/kill", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ sessionId, name: workerName })
					});
					const data = await res.json();
					if (!data.ok) throw new Error(data.message || `HTTP ${res.status}`);
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				}
			};

			const handleStop = async (clear) => {
				if (!sessionId || busy) return;
				setBusy(true);
				setError("");
				try {
					const res = await fetch("/dsh-plugin-swarm/api/stop", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ sessionId, clear })
					});
					const data = await res.json();
					if (!data.ok) throw new Error(data.message || `HTTP ${res.status}`);
					if (data.swarm) setSwarm(data.swarm);
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				} finally {
					setBusy(false);
				}
			};

			if (!sessionId) {
				return jsx.jsx("div", {
					className: "swm-root",
					children: jsx.jsx("div", { className: "swm-empty", children: jsx.jsx("p", { children: t("noSession") }) })
				});
			}

			if (!swarm) {
				return jsx.jsx("div", {
					className: "swm-root",
					children: jsx.jsxs("div", {
						className: "swm-empty",
						children: [
							jsx.jsx(SwarmGlyph, { size: 42, className: "swm-empty-icon" }),
							jsx.jsx("h4", { children: t("emptyTitle") }),
							jsx.jsx("p", { children: t("emptyDesc") }),
							jsx.jsxs("div", {
								className: "swm-start-box",
								children: [
									jsx.jsx("textarea", {
										className: "swm-textarea",
										value: goalDraft,
										placeholder: t("goalPlaceholder"),
										onChange: (e) => setGoalDraft(e.target.value),
										onKeyDown: (e) => {
											if (e.key === "Enter" && !e.shiftKey) {
												e.preventDefault();
												void handleStart();
											}
										}
									}),
									error ? jsx.jsx("div", { className: "swm-err", children: error }) : null,
									jsx.jsx("button", {
										type: "button",
										className: "swm-btn swm-btn-primary",
										disabled: busy || !goalDraft.trim(),
										onClick: () => { void handleStart(); },
										children: busy ? t("starting") : t("startBtn")
									})
								]
							})
						]
					})
				});
			}

			const members = Array.isArray(swarm.members) ? swarm.members : [];
			const posts = Array.isArray(swarm.board) ? swarm.board : [];
			const workingCount = members.filter((m) => m.status === "working").length;
			const aliveCount = members.filter((m) => m.status !== "killed").length;

			const visiblePosts =
				filterMember === "all"
					? posts
					: posts.filter((p) => p.author === filterMember || (p.mentions ?? []).includes(filterMember));

			return jsx.jsxs("div", {
				className: "swm-root",
				children: [
					// ── Header ──
					jsx.jsxs("div", {
						className: "swm-header",
						children: [
							jsx.jsxs("div", {
								className: "swm-title-wrap",
								children: [
									jsx.jsxs("div", {
										className: "swm-title-row",
										children: [
											jsx.jsx("span", { className: "swm-title", title: swarm.title, children: swarm.title || "Swarm" }),
											jsx.jsx("span", {
												className: "swm-pill",
												"data-active": swarm.active ? "true" : "false",
												children: swarm.active ? t("active") : t("inactive")
											})
										]
									}),
									jsx.jsx("div", {
										className: "swm-sub",
										title: swarm.goal || "",
										children: `${workingCount}/${aliveCount} · ${posts.length} posts${swarm.goal ? ` · ${swarm.goal}` : ""}`
									})
								]
							}),
							jsx.jsxs("div", {
								className: "swm-head-actions",
								children: [
									swarm.active
										? jsx.jsx("button", {
												type: "button",
												className: "swm-btn",
												disabled: busy,
												onClick: () => { void handleStop(false); },
												children: t("stop")
											})
										: null,
									jsx.jsx("button", {
										type: "button",
										className: "swm-btn swm-btn-danger",
										disabled: busy,
										onClick: () => { void handleStop(true); },
										children: t("clear")
									})
								]
							})
						]
					}),

					// ── Roster ──
					jsx.jsxs("div", {
						className: "swm-roster",
						children: [
							jsx.jsxs("div", {
								className: "swm-sec-label",
								children: [
									jsx.jsx("span", { children: `${t("roster")} (${members.length})` }),
									jsx.jsx("span", { children: `${workingCount} ${t("statusWorking")}` })
								]
							}),
							jsx.jsx("div", {
								className: "swm-member-grid",
								children: members.map((m) => {
									const modelShort = !m.model
										? "default"
										: !m.provider || m.model.startsWith(`${m.provider}/`)
											? m.model
											: `${m.provider}/${m.model}`;
									const wsLabel =
										m.workspaceMode === "share"
											? "worktree"
											: m.workspaceMode === "branch"
												? "clone"
												: "inherit";
									return jsx.jsxs(
										"div",
										{
											className: "swm-member",
											"data-status": m.status,
											children: [
												jsx.jsx("span", {
													className: "swm-dot",
													"data-status": m.status,
													title: statusLabel(m.status, t)
												}),
												jsx.jsxs("div", {
													className: "swm-member-main",
													children: [
														jsx.jsxs("div", {
															className: "swm-member-top",
															children: [
																jsx.jsx("button", {
																	type: "button",
																	className: "swm-member-name",
																	title: `@${m.name}`,
																	onClick: () => insertMention(m.name),
																	children: `@${m.name}`
																}),
																jsx.jsx("span", {
																	className: "swm-badge",
																	title: modelShort,
																	children: modelShort
																}),
																jsx.jsx("span", {
																	className: "swm-badge",
																	title: m.branchName ? `${m.branchName} (${m.workspacePath})` : m.workspacePath || "inherit",
																	children: wsLabel
																})
															]
														}),
														jsx.jsx("div", {
															className: "swm-member-meta",
															children: `${statusLabel(m.status, t)}${m.name !== "coordinator" && m.addedBy ? ` · by @${m.addedBy}` : ""}${m.branchName ? ` · ${m.branchName}` : ""}`
														})
													]
												}),
												m.name !== "coordinator" && m.status !== "killed"
													? jsx.jsx("button", {
															type: "button",
															className: "swm-kill-btn",
															onClick: () => { void handleKill(m.name); },
															children: confirmKill === m.name ? t("confirmKill") : t("kill")
														})
													: null
											]
										},
										m.name
									);
								})
							})
						]
					}),

					// ── Board Filter Chips ──
					jsx.jsxs("div", {
						className: "swm-filters",
						children: [
							jsx.jsx("button", {
								type: "button",
								className: "swm-chip",
								"data-selected": filterMember === "all" ? "true" : "false",
								onClick: () => setFilterMember("all"),
								children: `${t("all")} (${posts.length})`
							}),
							members.map((m) =>
								jsx.jsx(
									"button",
									{
										type: "button",
										className: "swm-chip",
										"data-selected": filterMember === m.name ? "true" : "false",
										onClick: () => setFilterMember(m.name),
										children: `@${m.name}`
									},
									m.name
								)
							)
						]
					}),

					// ── Shared Message Board Timeline ──
					jsx.jsx("div", {
						className: "swm-board",
						ref: boardRef,
						children:
							visiblePosts.length === 0
								? jsx.jsx("div", {
										className: "swm-empty",
										children: jsx.jsx("p", { children: t("noPosts") })
									})
								: visiblePosts.map((post) =>
										jsx.jsxs(
											"div",
											{
												className: "swm-post",
												"data-kind": post.kind || "post",
												children: [
													jsx.jsxs("div", {
														className: "swm-post-head",
														children: [
															jsx.jsx("span", { className: "swm-post-id", children: `#${post.id}` }),
															jsx.jsx("span", { className: "swm-author", children: `@${post.author}` }),
															...(post.mentions ?? []).map((m) =>
																jsx.jsx("span", { className: "swm-mention-pill", children: `@${m}` }, m)
															),
															jsx.jsx("span", { className: "swm-post-time", children: shortTime(post.timestamp) })
														]
													}),
													jsx.jsx("pre", { className: "swm-post-body", children: post.body })
												]
											},
											post.id
										)
									)
					}),

					// ── Human-to-Board Composer ──
					jsx.jsxs("div", {
						className: "swm-composer",
						children: [
							jsx.jsx("textarea", {
								ref: composerRef,
								className: "swm-textarea",
								value: draft,
								disabled: !swarm.active || busy,
								placeholder: t("composerPlaceholder"),
								onChange: (e) => setDraft(e.target.value),
								onKeyDown: (e) => {
									if (e.key === "Enter" && !e.shiftKey) {
										e.preventDefault();
										void handlePost();
									}
								}
							}),
							jsx.jsxs("div", {
								className: "swm-composer-foot",
								children: [
									error
										? jsx.jsx("span", { className: "swm-err", children: error })
										: jsx.jsx("span", { className: "swm-hint", children: t("composerHint") }),
									jsx.jsx("button", {
										type: "button",
										className: "swm-btn swm-btn-primary",
										disabled: !swarm.active || busy || !draft.trim(),
										onClick: () => { void handlePost(); },
										children: busy ? t("sending") : t("send")
									})
								]
							})
						]
					})
				]
			});
		}

		// ── Cordis Client Entry ──
		const inject = ["slots", "locale", "sidebarRightTabs"];

		function apply(ctx) {
			const t = ctx.locale.bind(NS);
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-plugin-swarm: locale");
			ctx.effect(
				() =>
					ctx.sidebarRightTabs.register({
						id: PLUGIN_ID,
						kind: TAB_KIND,
						priority: "extension",
						title: () => t("tabTitle"),
						guide: [
							{
								order: 15,
								title: () => t("guideTitle"),
								description: () => t("guideDesc"),
								icon: SwarmGlyph
							}
						]
					}),
				"dsh-plugin-swarm: right sidebar tab type"
			);
			ctx.effect(
				() =>
					ctx.slots.inject("sidebar.right.pane.tab", () =>
						ctx.slots.register(
							{
								name: "sidebar.right.pane.tab",
								key: PLUGIN_ID,
								locale: NS,
								inject: () => ({})
							},
							SwarmBody
						)
					),
				"dsh-plugin-swarm: right sidebar body"
			);
			ctx.effect(
				() =>
					ctx.slots.inject("sidebar.right.pane.tab.title", () =>
						ctx.slots.register(
							{
								name: "sidebar.right.pane.tab.title",
								key: PLUGIN_ID
							},
							SwarmTabTitle
						)
					),
				"dsh-plugin-swarm: right sidebar title"
			);
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
