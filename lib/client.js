// dsh-plugin-swarm — browser half (Antigravity-grade Swarm Overview, Live Thinking Inspector & Shared Board).
//
// Loaded via `dsh.client` manifest in package.json (platform: web).
// - Registers the `swarm` right-sidebar panel with 3 rich views:
//     1. Overview (Goal, Work Groups/Threads, Live Member Cards with streaming thinking/tool previews, Screenshot Timeline)
//     2. Live Inspector (Click any member to watch real-time streaming thinking, tool calls + outputs, replies, model switcher, cancel/nudge/kill, plus 1-click open in DSH native subagent chat!)
//     3. Message Board (Channels, member filters, [done]/[stall] badges, human-to-board @mention composer)
// - Optionally integrates with DSH's `sidebarRight` (to open native subagent chat panes) and
//   `sessionPanelActivities` (so live running Swarm workers appear right in DSH's top Session Island).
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

		// ── Shared lightweight per-session live Swarm store (shared between Swarm panel & Session Island) ──
		const sessionHubs = new Map();
		/** Optional pending focus request when jumping from top Session Island into a specific member trace. */
		const pendingFocusListeners = new Set();
		let lastPendingFocus = null;
		function requestInspectMember(sessionId, memberName) {
			lastPendingFocus = { sessionId, memberName, at: Date.now() };
			for (const fn of pendingFocusListeners) {
				try { fn(sessionId, memberName); } catch {}
			}
		}

		/** Optional callback invoked when an observed session transitions from inactive/null -> active (to auto-open Swarm tab). */
		let onSwarmActivated = null;

		function getSessionHub(sessionId) {
			let hub = sessionHubs.get(sessionId);
			if (hub) return hub;
			hub = {
				sessionId,
				swarm: null,
				viewingMember: null,
				armed: false,
				hasReceivedInitial: false,
				hasSseSnapshot: false,
				initialFetchAc: null,
				/** @type {Record<string, any>} memberName -> latest live telemetry */
				liveByMember: {},
				/** @type {Record<string, any>} memberName -> latest streaming buffer */
				streamByMember: {},
				/** @type {Record<string, number>} memberName -> last committed session seq seen */
				lastSeenSeqByMember: {},
				/** @type {Record<string, string>} memberName -> last durable member status seen */
				lastStatusByMember: {},
				/** @type {Record<string, number>} memberName -> monotonic commit version to trigger transcript refresh */
				commitRevByMember: {},
				listeners: new Set(),
				es: null,
				retryTimer: null,
				refs: 0,
				notify() {
					for (const fn of this.listeners) {
						try { fn(); } catch {}
					}
				},
				applyArmed(armed) {
					this.armed = Boolean(armed);
					this.notify();
				},
				applySnapshot(nextSwarm, viewingMember, fromSse = false, armed) {
					const prevActive = Boolean(this.swarm?.active);
					const nextActive = Boolean(nextSwarm?.active);
					const wasInitialized = this.hasReceivedInitial;
					this.hasReceivedInitial = true;
					if (fromSse) this.hasSseSnapshot = true;
					this.swarm = nextSwarm ?? null;
					if (viewingMember !== undefined) this.viewingMember = viewingMember ?? null;
					if (armed !== undefined) this.armed = Boolean(armed);
					else if (nextActive) this.armed = false;
					if (this.swarm && Array.isArray(this.swarm.members)) {
						const activeNames = new Set();
						for (const m of this.swarm.members) {
							activeNames.add(m.name);
							if (m.live) this.liveByMember[m.name] = m.live;
							// Clear stale in-flight streaming buffers once a member is no longer actively working
							// (prevents frozen thinking cursors after SSE reconnect or missed end frame).
							if (m.status !== "working" && !m.live?.turnStartedAt) {
								delete this.streamByMember[m.name];
							}
							const seq = typeof m.live?.lastSeenSeq === "number" ? m.live.lastSeenSeq : -1;
							const prevSeq = this.lastSeenSeqByMember[m.name];
							const prevStatus = this.lastStatusByMember[m.name];
							if (seq > (prevSeq ?? -1) || (prevStatus !== undefined && prevStatus !== m.status)) {
								this.lastSeenSeqByMember[m.name] = Math.max(prevSeq ?? -1, seq);
								this.commitRevByMember[m.name] = (this.commitRevByMember[m.name] ?? 0) + 1;
							} else if (prevSeq === undefined && seq >= 0) {
								this.lastSeenSeqByMember[m.name] = seq;
							}
							this.lastStatusByMember[m.name] = m.status;
						}
						for (const k of Object.keys(this.streamByMember)) {
							if (!activeNames.has(k)) delete this.streamByMember[k];
						}
					} else {
						this.streamByMember = {};
					}
					if (fromSse && wasInitialized && !prevActive && nextActive && typeof onSwarmActivated === "function") {
						try { onSwarmActivated(this.sessionId); } catch {}
					}
					this.notify();
				},
				applyTelemetry(payload) {
					const name = payload.memberName;
					if (!name) return;
					if (payload.live) this.liveByMember[name] = payload.live;
					this.streamByMember[name] = payload.streaming ?? null;
					// Only bump commit rev for THIS member when its committed lastSeenSeq advances.
					const seq = typeof payload.live?.lastSeenSeq === "number" ? payload.live.lastSeenSeq : -1;
					const prevSeq = this.lastSeenSeqByMember[name] ?? -1;
					if (seq > prevSeq) {
						this.lastSeenSeqByMember[name] = seq;
						this.commitRevByMember[name] = (this.commitRevByMember[name] ?? 0) + 1;
					}
					// Also mirror live onto swarm.members for snapshot consumers.
					if (this.swarm && Array.isArray(this.swarm.members)) {
						const idx = this.swarm.members.findIndex((m) => m.name === name);
						if (idx >= 0) {
							const copy = this.swarm.members.slice();
							copy[idx] = { ...copy[idx], live: payload.live ?? copy[idx].live };
							this.swarm = { ...this.swarm, members: copy };
						}
					}
					this.notify();
				},
				start() {
					if (this.es || typeof fetch !== "function") return;
					const fetchInitial = async () => {
						if (this.refs <= 0) return;
						try {
							this.initialFetchAc?.abort();
						} catch {}
						const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
						this.initialFetchAc = ac;
						try {
							const res = await fetch(
								`/dsh-plugin-swarm/api/state?sessionId=${encodeURIComponent(this.sessionId)}`,
								{ cache: "no-store", ...(ac ? { signal: ac.signal } : {}) }
							);
							if (!res.ok) return;
							const data = await res.json().catch(() => null);
							if (this.refs <= 0 || this.hasSseSnapshot) return;
							if (data?.ok) this.applySnapshot(data.swarm ?? null, data.viewingMember, false, data.armed);
						} catch {} finally {
							if (this.initialFetchAc === ac) this.initialFetchAc = null;
						}
					};
					const connect = () => {
						if (this.refs <= 0) return;
						if (typeof EventSource === "undefined") {
							void fetchInitial();
							return;
						}
						try {
							const es = new EventSource(`/dsh-plugin-swarm/api/events?sessionId=${encodeURIComponent(this.sessionId)}`);
							this.es = es;
							es.onmessage = (ev) => {
								if (this.refs <= 0) return;
								try {
									const payload = JSON.parse(ev.data);
									if (payload.type === "telemetry") {
										this.applyTelemetry(payload);
									} else if (payload.type === "arm") {
										this.applyArmed(payload.armed);
									} else {
										this.applySnapshot(payload.swarm ?? null, payload.viewingMember, true, payload.armed);
									}
								} catch {}
							};
							es.onerror = () => {
								if (this.es === es) {
									es.close();
									this.es = null;
								}
								// Clear in-flight streaming buffers on disconnect so reconnect never leaves a frozen cursor.
								if (Object.keys(this.streamByMember).length > 0) {
									this.streamByMember = {};
									this.notify();
								}
								if (this.refs > 0 && !this.retryTimer) {
									this.retryTimer = setTimeout(() => {
										this.retryTimer = null;
										connect();
									}, 2500);
								}
							};
						} catch {
							void fetchInitial();
						}
					};
					void fetchInitial();
					connect();
				},
				stop() {
					try {
						this.initialFetchAc?.abort();
					} catch {}
					this.initialFetchAc = null;
					this.hasSseSnapshot = false;
					if (this.retryTimer) {
						clearTimeout(this.retryTimer);
						this.retryTimer = null;
					}
					if (this.es) {
						this.es.close();
						this.es = null;
					}
				},
				subscribe(listener) {
					this.listeners.add(listener);
					this.refs += 1;
					// Re-register in sessionHubs on 0->1 transition (StrictMode / concurrent safety).
					if (this.refs === 1) {
						sessionHubs.set(this.sessionId, this);
						this.start();
					}
					return () => {
						this.listeners.delete(listener);
						this.refs = Math.max(0, this.refs - 1);
						if (this.refs === 0) {
							this.stop();
							if (sessionHubs.get(this.sessionId) === this) {
								sessionHubs.delete(this.sessionId);
							}
						}
					};
				}
			};
			sessionHubs.set(sessionId, hub);
			return hub;
		}

		// ── CSS (injected & cleaned up via ctx.effect inside apply) ──
		const CSS_ID = "dsh-plugin-swarm/swarm-panel-v2.css";
		const PANEL_CSS = [
				".swm-root{box-sizing:border-box;height:100%;min-height:0;display:flex;flex-direction:column;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.45;background:transparent}",
				".swm-root *,.swm-root *::before,.swm-root *::after{box-sizing:border-box}",
				// Header
				".swm-header{flex:none;display:flex;align-items:center;gap:8px;padding:10px 14px 8px;border-bottom:.5px solid var(--dsw-alias-border-l3)}",
				".swm-title-wrap{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}",
				".swm-title-row{display:flex;align-items:center;gap:6px;min-width:0}",
				".swm-title{font-weight:600;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
				".swm-pill{flex:none;font-size:10.5px;line-height:16px;padding:1px 7px;border-radius:999px;font-weight:500}",
				".swm-pill[data-active='true']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 15%,transparent);color:var(--dsw-alias-state-business-primary)}",
				".swm-pill[data-active='false']{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary)}",
				".swm-sub{font-size:11px;color:var(--dsw-alias-label-tertiary);display:flex;align-items:center;gap:6px;flex-wrap:wrap}",
				".swm-sub-live{color:var(--dsw-alias-state-business-primary);font-weight:500}",
				".swm-head-actions{flex:none;display:flex;align-items:center;gap:5px}",
				// Buttons
				".swm-btn{appearance:none;font:inherit;font-size:11.5px;line-height:1.3;cursor:pointer;border:.5px solid var(--dsw-alias-border-l2);border-radius:7px;padding:4px 9px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);white-space:nowrap;display:inline-flex;align-items:center;gap:4px;transition:background .12s,border-color .12s}",
				".swm-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
				".swm-btn:disabled{opacity:.48;cursor:default}",
				".swm-btn-sm{padding:2px 7px;font-size:11px;border-radius:6px}",
				".swm-btn-primary{color:#fff;border-color:transparent;background:var(--dsw-alias-state-business-primary)}",
				".swm-btn-primary:hover:not(:disabled){filter:brightness(1.08);background:var(--dsw-alias-state-business-primary)}",
				".swm-btn-danger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,transparent)}",
				".swm-btn-warn{color:#d97706;border-color:color-mix(in srgb,#d97706 35%,transparent)}",
				// Nav Tabs
				".swm-nav{flex:none;display:flex;align-items:center;gap:4px;padding:6px 14px;border-bottom:.5px solid var(--dsw-alias-border-l3);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 60%,transparent)}",
				".swm-nav-tab{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;font-weight:500;padding:5px 10px;border-radius:7px;cursor:pointer;display:inline-flex;align-items:center;gap:5px;transition:background .12s,color .12s}",
				".swm-nav-tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
				".swm-nav-tab[data-active='true']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 13%,transparent);color:var(--dsw-alias-state-business-primary);font-weight:600}",
				".swm-nav-badge{font-size:10px;line-height:14px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}",
				".swm-nav-tab[data-active='true'] .swm-nav-badge{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 20%,transparent);color:var(--dsw-alias-state-business-primary)}",
				".swm-nav-badge[data-live='true']{background:var(--dsw-alias-state-business-primary);color:#fff}",
				// Restart bar when stopped
				".swm-restart-bar{flex:none;display:flex;align-items:center;gap:6px;padding:8px 14px;border-bottom:.5px solid var(--dsw-alias-border-l3);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 6%,var(--dsw-alias-bg-layer-1))}",
				".swm-restart-input{flex:1;min-width:0;padding:5px 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;outline:none}",
				".swm-restart-input:focus-visible{border-color:var(--dsw-alias-state-business-primary)}",
				// Scrollable content body
				".swm-scroll{flex:1;min-height:0;overflow:auto;padding:12px 14px;display:flex;flex-direction:column;gap:12px}",
				// Goal banner
				".swm-goal-card{border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);border-radius:12px;padding:11px 13px;display:flex;flex-direction:column;gap:6px}",
				".swm-goal-head{display:flex;align-items:center;justify-content:space-between;gap:8px}",
				".swm-goal-title{font-weight:600;font-size:13px;color:var(--dsw-alias-label-primary)}",
				".swm-goal-line{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word}",
				".swm-stats-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}",
				".swm-stat-chip{display:inline-flex;align-items:center;gap:4px}",
				// Thread group
				".swm-thread{display:flex;flex-direction:column;gap:7px}",
				".swm-thread-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding:0 2px}",
				".swm-thread-title{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary);letter-spacing:.01em}",
				".swm-thread-goal{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
				// Member Cards
				".swm-member-grid{display:flex;flex-direction:column;gap:8px}",
				".swm-card{position:relative;border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);border-radius:11px;padding:9px 11px;display:flex;flex-direction:column;gap:6px;cursor:pointer;transition:border-color .15s,background .15s,box-shadow .15s}",
				".swm-card:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 92%,var(--dsw-alias-state-business-primary) 4%)}",
				".swm-card[data-viewing='true']{outline:1.5px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent)}",
				".swm-card[data-running='true']{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 50%,transparent);box-shadow:inset 3px 0 0 var(--dsw-alias-state-business-primary)}",
				".swm-card[data-phase='tool']{border-color:color-mix(in srgb,#d97706 50%,transparent);box-shadow:inset 3px 0 0 #d97706}",
				".swm-card[data-phase='error']{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 50%,transparent);box-shadow:inset 3px 0 0 var(--dsw-alias-state-error-primary)}",
				".swm-card[data-status='killed']{opacity:.52}",
				".swm-card-top{display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}",
				".swm-dot{width:8px;height:8px;border-radius:999px;flex:none;background:var(--dsw-alias-label-tertiary)}",
				".swm-dot[data-phase='thinking'],.swm-dot[data-phase='responding']{background:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 24%,transparent);animation:swmPulse 1.3s ease-in-out infinite}",
				".swm-dot[data-phase='tool']{background:#d97706;box-shadow:0 0 0 3px color-mix(in srgb,#d97706 24%,transparent);animation:swmPulse 1.1s ease-in-out infinite}",
				".swm-dot[data-phase='idle']{background:var(--dsw-alias-state-success-primary)}",
				".swm-dot[data-phase='done']{background:var(--dsw-alias-state-success-primary)}",
				".swm-dot[data-phase='stopped']{background:var(--dsw-alias-label-tertiary)}",
				".swm-dot[data-phase='error'],.swm-dot[data-phase='killed']{background:var(--dsw-alias-state-error-primary)}",
				"@keyframes swmPulse{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.3);opacity:.6}}",
				"@keyframes swmBlink{0%,100%{opacity:1}50%{opacity:0}}",
				".swm-name{font-weight:600;font-size:12.5px;color:var(--dsw-alias-label-primary);white-space:nowrap}",
				".swm-card[data-status='killed'] .swm-name{text-decoration:line-through}",
				".swm-coord-badge{font-size:9.5px;line-height:14px;padding:0 5px;border-radius:4px;font-weight:600;background:color-mix(in srgb,#6366f1 15%,transparent);color:#6366f1}",
				".swm-view-badge{font-size:9.5px;line-height:14px;padding:0 5px;border-radius:4px;font-weight:600;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 15%,transparent);color:var(--dsw-alias-state-business-primary)}",
				".swm-phase-pill{font-size:10.5px;line-height:15px;padding:1px 7px;border-radius:999px;font-weight:500;white-space:nowrap;font-variant-numeric:tabular-nums}",
				".swm-phase-pill[data-phase='thinking'],.swm-phase-pill[data-phase='responding']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);color:var(--dsw-alias-state-business-primary)}",
				".swm-phase-pill[data-phase='tool']{background:color-mix(in srgb,#d97706 16%,transparent);color:#d97706}",
				".swm-phase-pill[data-phase='done']{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 15%,transparent);color:var(--dsw-alias-state-success-primary)}",
				".swm-phase-pill[data-phase='idle'],.swm-phase-pill[data-phase='stopped']{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary)}",
				".swm-phase-pill[data-phase='error'],.swm-phase-pill[data-phase='killed']{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent);color:var(--dsw-alias-state-error-primary)}",
				".swm-badge{font-size:10px;line-height:15px;padding:0 6px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);white-space:nowrap;max-width:150px;overflow:hidden;text-overflow:ellipsis}",
				".swm-card-task{font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
				// Live thinking / tool preview ticker inside card
				".swm-live-box{border-radius:8px;padding:6px 8px;font-size:11.5px;line-height:1.45;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 6%,var(--dsw-alias-bg-layer-2));border-left:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent);color:var(--dsw-alias-label-secondary);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}",
				".swm-live-box[data-expanded='true']{display:block;-webkit-line-clamp:unset;white-space:pre-wrap;max-height:220px;overflow:auto}",
				".swm-live-box[data-kind='tool']{background:color-mix(in srgb,#d97706 8%,var(--dsw-alias-bg-layer-2));border-left-color:#d97706;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px}",
				".swm-live-box[data-kind='error']{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,var(--dsw-alias-bg-layer-2));border-left-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}",
				".swm-live-box[data-kind='done']{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,var(--dsw-alias-bg-layer-2));border-left-color:var(--dsw-alias-state-success-primary)}",
				".swm-card-foot{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}",
				".swm-card-metrics{font-size:10.5px;color:var(--dsw-alias-label-tertiary);display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-variant-numeric:tabular-nums}",
				".swm-speed{color:var(--dsw-alias-label-secondary);font-weight:500;font-variant-numeric:tabular-nums}",
				".swm-card-actions{display:flex;align-items:center;gap:4px;margin-left:auto}",
				// Inspector view
				".swm-switcher{flex:none;display:flex;align-items:center;gap:5px;padding:7px 14px;border-bottom:.5px solid var(--dsw-alias-border-l3);overflow-x:auto}",
				".swm-sw-pill{flex:none;appearance:none;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:3px 9px;font-size:11.5px;cursor:pointer;display:inline-flex;align-items:center;gap:5px}",
				".swm-sw-pill[data-selected='true']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);color:var(--dsw-alias-state-business-primary);font-weight:600}",
				".swm-insp-meta{flex:none;padding:8px 14px;border-bottom:.5px solid var(--dsw-alias-border-l3);display:flex;flex-direction:column;gap:6px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 50%,transparent)}",
				".swm-insp-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}",
				".swm-select{font:inherit;font-size:11px;padding:3px 6px;border-radius:6px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);max-width:190px}",
				// Transcript blocks
				".swm-tx-list{flex:1;min-height:0;overflow:auto;padding:10px 14px;display:flex;flex-direction:column;gap:9px}",
				".swm-tx-wrap{position:relative;flex:1;min-height:0;display:flex;flex-direction:column}",
				".swm-tx-older-btn{align-self:center;margin-bottom:2px}",
				".swm-jump-latest{position:absolute;right:16px;bottom:10px;z-index:5;box-shadow:0 3px 12px rgba(0,0,0,.18)}",
				".swm-tx-user{border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-2);border-radius:9px;padding:6px 9px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}",
				".swm-tx-user summary{cursor:pointer;font-weight:500;color:var(--dsw-alias-label-primary)}",
				".swm-tx-pre{margin:6px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font-family:inherit;font-size:12px;line-height:1.5}",
				".swm-tx-mono{margin:6px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1.45;max-height:260px;overflow:auto;padding:6px 8px;border-radius:6px;background:var(--dsw-alias-bg-module-platform)}",
				".swm-tx-think{border:.5px solid color-mix(in srgb,#6366f1 35%,var(--dsw-alias-border-l3));background:color-mix(in srgb,#6366f1 6%,var(--dsw-alias-bg-layer-1));border-radius:10px;padding:7px 10px}",
				".swm-tx-think summary{cursor:pointer;font-size:11.5px;font-weight:600;color:#6366f1;display:flex;align-items:center;gap:6px;list-style:none}",
				".swm-tx-think-body{margin:6px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary);max-height:360px;overflow:auto}",
				".swm-tx-think[data-live='true']{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,var(--dsw-alias-bg-layer-1))}",
				".swm-tx-think[data-live='true'] summary{color:var(--dsw-alias-state-business-primary)}",
				".swm-cursor{display:inline-block;width:6px;height:12px;margin-left:3px;vertical-align:text-bottom;background:var(--dsw-alias-state-business-primary);animation:swmBlink .9s steps(2) infinite}",
				".swm-tx-tool{border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);border-radius:9px;padding:6px 9px;font-size:11.5px}",
				".swm-tx-tool[data-status='running']{border-color:color-mix(in srgb,#d97706 45%,transparent)}",
				".swm-tx-tool[data-status='error']{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent)}",
				".swm-tx-tool summary{cursor:pointer;display:flex;align-items:center;gap:6px;min-width:0}",
				".swm-tool-name{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-weight:600;font-size:11px;color:var(--dsw-alias-label-primary);flex:none}",
				".swm-tool-args{color:var(--dsw-alias-label-tertiary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}",
				".swm-tool-dur{font-size:10px;color:var(--dsw-alias-label-tertiary);flex:none;font-variant-numeric:tabular-nums}",
				".swm-tx-asst{border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);border-radius:10px;padding:9px 11px}",
				".swm-tx-asst-head{display:flex;align-items:center;justify-content:space-between;font-size:10.5px;color:var(--dsw-alias-label-tertiary);margin-bottom:4px}",
				".swm-tx-err{border:.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent);color:var(--dsw-alias-state-error-primary);border-radius:9px;padding:8px 10px;font-size:12px}",
				// Screenshots timeline
				".swm-shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px}",
				".swm-shot{border:.5px solid var(--dsw-alias-border-l3);border-radius:9px;overflow:hidden;background:var(--dsw-alias-bg-layer-1);cursor:pointer;display:flex;flex-direction:column}",
				".swm-shot img{width:100%;height:96px;object-fit:cover;display:block;background:var(--dsw-alias-bg-layer-2)}",
				".swm-shot-cap{padding:5px 7px;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
				".swm-lightbox{position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.76);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;gap:10px}",
				".swm-lightbox img{max-width:92vw;max-height:82vh;border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,.45)}",
				".swm-lightbox-cap{color:#fff;font-size:13px}",
				// Board
				".swm-filters{flex:none;display:flex;align-items:center;gap:5px;padding:7px 14px 4px;overflow-x:auto}",
				".swm-chip{flex:none;appearance:none;border:.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);border-radius:999px;padding:2px 9px;font-size:11px;cursor:pointer;display:inline-flex;align-items:center;gap:4px}",
				".swm-chip[data-selected='true']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent);color:var(--dsw-alias-state-business-primary);font-weight:500}",
				".swm-board{flex:1;min-height:0;overflow:auto;padding:8px 14px 12px;display:flex;flex-direction:column;gap:8px}",
				".swm-post{border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);border-radius:11px;padding:9px 11px;display:flex;flex-direction:column;gap:5px;transition:box-shadow .25s,border-color .25s}",
				".swm-post[data-kind='brief']{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent)}",
				".swm-post[data-done='true']{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent)}",
				".swm-post[data-kind='system']{background:var(--dsw-alias-bg-layer-2);opacity:.9}",
				".swm-post[data-kind='monitor']{border-color:color-mix(in srgb,#d97706 45%,transparent)}",
				".swm-post[data-highlight='true']{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 32%,transparent)}",
				".swm-post-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:11px}",
				".swm-post-id{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}",
				".swm-author-btn{font:inherit;font-weight:600;color:var(--dsw-alias-label-primary);background:0 0;border:0;padding:0;cursor:pointer}",
				".swm-author-btn:hover{color:var(--dsw-alias-state-business-primary);text-decoration:underline}",
				".swm-mention-pill{appearance:none;border:0;font:inherit;font-size:10px;padding:0 5px;border-radius:5px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary);cursor:pointer}",
				".swm-mention-pill:hover{filter:brightness(1.08);text-decoration:underline}",
				".swm-done-pill{font-size:10px;padding:0 5px;border-radius:5px;background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 16%,transparent);color:var(--dsw-alias-state-success-primary);font-weight:600}",
				".swm-post-time{margin-left:auto;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}",
				".swm-post-body{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-family:inherit;font-size:12.5px;line-height:1.5;color:var(--dsw-alias-label-primary)}",
				".swm-inline-link{appearance:none;border:0;background:transparent;padding:0;font:inherit;color:var(--dsw-alias-state-business-primary);cursor:pointer;font-weight:500}",
				".swm-inline-link:hover{text-decoration:underline}",
				// Composer
				".swm-composer{flex:none;border-top:.5px solid var(--dsw-alias-border-l3);padding:9px 14px;display:flex;flex-direction:column;gap:6px;background:var(--dsw-alias-bg-layer-1)}",
				".swm-mention-bar{display:flex;align-items:center;gap:4px;overflow-x:auto}",
				".swm-textarea{box-sizing:border-box;width:100%;min-height:48px;max-height:130px;resize:vertical;padding:7px 10px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;outline:none}",
				".swm-textarea:focus-visible{border-color:var(--dsw-alias-state-business-primary)}",
				".swm-composer-foot{display:flex;align-items:center;justify-content:space-between;gap:8px}",
				".swm-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
				".swm-err{font-size:11px;color:var(--dsw-alias-state-error-primary)}",
				".swm-warn-notice{font-size:11px;color:#d97706;display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}",
				".swm-ok-notice{font-size:11px;color:var(--dsw-alias-state-success-primary)}",
				// Empty state
				".swm-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center}",
				".swm-empty-icon{color:var(--dsw-alias-label-tertiary);opacity:.7}",
				".swm-empty h4{margin:0;font-size:14px;font-weight:600}",
				".swm-empty p{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary);max-width:310px}",
				".swm-start-box{width:100%;max-width:340px;display:flex;flex-direction:column;gap:8px}",
				".swm-title-icon{flex:none;color:var(--dsw-alias-label-secondary)}",
				// Composer toolbar Swarm mode toggle button (`conversation.input.left`)
				".swm-composer-toggle{appearance:none;height:28px;padding:0 9px;border-radius:999px;border:.5px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;font-weight:500;display:inline-flex;align-items:center;gap:5px;cursor:pointer;white-space:nowrap;transition:background .12s,color .12s,border-color .12s}",
				".swm-composer-toggle:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
				".swm-composer-toggle[data-state='armed']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 15%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 42%,transparent);color:var(--dsw-alias-state-business-primary)}",
				".swm-composer-toggle[data-state='active']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 13%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent);color:var(--dsw-alias-state-business-primary)}",
				".swm-composer-toggle-cnt{font-size:10.5px;font-variant-numeric:tabular-nums;opacity:.9}"
			].join("");

		// ── Bilingual Copy ──
		const zh = {
			tabTitle: "Swarm 看板",
			guideTitle: "Swarm 多智能体看板",
			guideDesc: "查看实时运行状态、成员思考过程、工具调用与共享消息板",
			islandTitle: "Swarm 成员",
			active: "运行中",
			inactive: "已停止",
			tabOverview: "概览",
			tabLive: "思考追踪",
			tabBoard: "消息板",
			all: "全部",
			stop: "停止",
			clear: "清理",
			confirmClear: "确认清理？",
			kill: "终止",
			confirmKill: "确认终止？",
			cancel: "中断",
			inspect: "思考详情",
			nativeChat: "原生窗口",
			mention: "@提及",
			expand: "展开",
			collapse: "收起",
			coordinatorRole: "协调者",
			viewingRole: "当前会话",
			restartPlaceholder: "输入新目标以重新启动 Swarm…",
			postedWoken: "已发布 #{id} · 已唤醒 {woken}",
			postedNoWake: "已发布 #{id} · 未 @提及成员（无人被唤醒）",
			pingCoordinator: "唤醒 @coordinator",
			monitorOn: "巡检:开",
			monitorOff: "巡检:关",
			phaseThinking: "深度思考中",
			phaseResponding: "生成回复中",
			phaseTool: "调用工具",
			phaseIdle: "休眠待命",
			phaseDone: "已完成",
			phaseStopped: "已离线",
			phaseKilled: "已终止",
			phaseError: "出错暂停",
			thinkingBlock: "思考过程",
			liveThinkingBlock: "正在深度思考…",
			liveRespondingBlock: "正在实时输出…",
			incomingMsg: "收到消息",
			assistantReply: "回复",
			stepLabel: "第 {n} 步",
			runningCount: "{n} 运行中",
			doneCount: "{n} 已完成",
			postsCount: "{n} 条消息",
			shotsTitle: "视觉进度时间线",
			unassignedGroup: "其他成员",
			allMembersGroup: "团队成员",
			modelSwitch: "切换模型…",
			nudgePlaceholder: "给 @{name} 发消息（Enter 立即唤醒/插话）…",
			emptyTitle: "当前会话尚未开启 Swarm",
			emptyDesc: "在聊天框输入 /swarm（可自由搭配 /engineer 等任意 skill）、点击输入框下方 Swarm 按钮，或在下方直接输入目标启动。",
			composerToggleOff: "点击开启 Swarm 模式（下一条消息可自由搭配 /engineer 等任意 skill）",
			composerToggleArmed: "已预约 Swarm 模式：下一条消息将自动启动多智能体协作（点击取消）",
			composerToggleActive: "Swarm 运行中 — 点击展开右侧 Swarm 看板",
			goalPlaceholder: "输入要协作完成的目标（将自动唤醒 Coordinator 拆解并派工）…",
			startBtn: "启动 Swarm",
			starting: "启动中…",
			composerPlaceholder: "向消息板发帖，使用 @成员名 或 @all 唤醒对应成员（Enter 发送）…",
			composerHint: "未提及成员保持零消耗休眠 · 点击成员卡片可实时查看思考内容",
			send: "发布",
			sending: "发布中…",
			noPosts: "消息板暂无记录。",
			noTranscript: "该成员尚无对话记录，等待任务唤醒后将实时显示思考与工具调用。",
			showOlder: "展开更早 {n} 条记录",
			jumpLatest: "↓ 最新思考",
			noSession: "未检测到当前会话。",
			loading: "加载中…",
			argsLabel: "参数",
			outputLabel: "输出",
			speedAvg: "平均输出速度: {tps} t/s",
			speedLastStep: "最近一步: {tps} t/s",
			speedEstimated: "实时估算输出速度: ~{tps} t/s（本步完成后切换为精确值）",
			speedDecoded: "累计输出 {tok} / {dur}"
		};
		const en = {
			tabTitle: "Swarm",
			guideTitle: "Swarm Live Board",
			guideDesc: "Live worker activity, streaming thinking, tool calls, and shared board",
			islandTitle: "Swarm",
			active: "Active",
			inactive: "Stopped",
			tabOverview: "Overview",
			tabLive: "Live Trace",
			tabBoard: "Board",
			all: "All",
			stop: "Stop",
			clear: "Clear",
			confirmClear: "Confirm Clear?",
			kill: "Kill",
			confirmKill: "Confirm?",
			cancel: "Interrupt",
			inspect: "Trace",
			nativeChat: "Native Chat",
			mention: "@Mention",
			expand: "Expand",
			collapse: "Collapse",
			coordinatorRole: "Coordinator",
			viewingRole: "Viewing",
			restartPlaceholder: "Enter a new goal to restart Swarm…",
			postedWoken: "Posted #{id} · Woken {woken}",
			postedNoWake: "Posted #{id} · No @mention (nobody woken)",
			pingCoordinator: "Ping @coordinator",
			monitorOn: "Monitor: On",
			monitorOff: "Monitor: Off",
			phaseThinking: "Thinking",
			phaseResponding: "Responding",
			phaseTool: "Tool",
			phaseIdle: "Idle (0 tok)",
			phaseDone: "Done",
			phaseStopped: "Stopped",
			phaseKilled: "Killed",
			phaseError: "Error",
			thinkingBlock: "Thinking",
			liveThinkingBlock: "Thinking live…",
			liveRespondingBlock: "Streaming response…",
			incomingMsg: "Incoming",
			assistantReply: "Reply",
			stepLabel: "Step {n}",
			runningCount: "{n} running",
			doneCount: "{n} done",
			postsCount: "{n} posts",
			shotsTitle: "Visual Timeline",
			unassignedGroup: "Other Members",
			allMembersGroup: "Swarm Roster",
			modelSwitch: "Switch model…",
			nudgePlaceholder: "Message @{name} on board (Enter to wake/steer)…",
			emptyTitle: "No active Swarm in this session",
			emptyDesc: "Type /swarm (freely composable with /engineer or any /skill), toggle Swarm in the composer bar, or enter a goal below.",
			composerToggleOff: "Enable Swarm mode for next prompt (freely composable with any /skill)",
			composerToggleArmed: "Swarm armed: your next prompt will launch multi-agent orchestration (click to cancel)",
			composerToggleActive: "Swarm active — click to open the Swarm Board",
			goalPlaceholder: "Describe the goal for the swarm to orchestrate…",
			startBtn: "Start Swarm",
			starting: "Starting…",
			composerPlaceholder: "Post to the shared board with @name or @all to wake members (Enter to send)…",
			composerHint: "Unmentioned workers sleep at 0 tokens · Click any card to watch live thinking",
			send: "Post",
			sending: "Posting…",
			noPosts: "No posts on the message board yet.",
			noTranscript: "No transcript events yet. Live thinking and tool calls will stream here once active.",
			showOlder: "Show {n} earlier items",
			jumpLatest: "↓ Latest",
			noSession: "No active session selected.",
			loading: "Loading…",
			argsLabel: "Arguments",
			outputLabel: "Output",
			speedAvg: "Average output speed: {tps} t/s",
			speedLastStep: "Last step: {tps} t/s",
			speedEstimated: "Live estimated speed: ~{tps} t/s (switches to exact after step completes)",
			speedDecoded: "Decoded {tok} in {dur}"
		};

		// ── Formatting Helpers ──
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

		// ── Composer Left-Toolbar 1-Click Swarm Mode Toggle (`conversation.input.left`) ──
		function SwarmComposerToggle({ sessionId, t, openSwarmTab, useSession }) {
			const isSubagentSession = typeof useSession === "function" ? Boolean(useSession((s) => s?.subagent)) : false;
			const isRemovedSession = typeof useSession === "function" ? Boolean(useSession((s) => s?.removed)) : false;
			const [, setTick] = react.useState(0);
			const [activeHub, setActiveHub] = react.useState(null);
			const [pending, setPending] = react.useState(false);

			react.useEffect(() => {
				if (!sessionId || isSubagentSession || isRemovedSession) {
					setActiveHub(null);
					return undefined;
				}
				const h = getSessionHub(sessionId);
				setActiveHub(h);
				return h.subscribe(() => setTick((v) => v + 1));
			}, [sessionId, isSubagentSession, isRemovedSession]);

			if (!sessionId || isSubagentSession || isRemovedSession) return null;
			const hub = activeHub && activeHub.sessionId === sessionId ? activeHub : (sessionHubs.get(sessionId) ?? null);
			if (hub?.viewingMember && hub.viewingMember !== "coordinator") return null;

			const sw = hub?.swarm ?? null;
			const isActive = Boolean(sw?.active);
			const isArmed = !isActive && Boolean(hub?.armed);
			const members = Array.isArray(sw?.members) ? sw.members : [];
			const alive = members.filter((m) => m.status !== "killed").length;
			const running = members.filter((m) => {
				const lv = hub?.liveByMember?.[m.name] ?? m.live;
				return m.status === "working" || Boolean(lv?.turnStartedAt);
			}).length;

			const state = isActive ? "active" : isArmed ? "armed" : "off";
			const title = isActive
				? t("composerToggleActive")
				: isArmed
					? t("composerToggleArmed")
					: t("composerToggleOff");

			const onClick = async () => {
				if (pending) return;
				if (isActive) {
					openSwarmTab?.(sessionId);
					return;
				}
				setPending(true);
				const nextArmed = !isArmed;
				try {
					const res = await fetch("/dsh-plugin-swarm/api/arm", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ sessionId, armed: nextArmed })
					});
					const data = await res.json().catch(() => null);
					if (res.ok && data?.ok && hub) hub.applyArmed(data.armed);
				} catch {} finally {
					setPending(false);
				}
			};

			return jsx.jsxs("button", {
				type: "button",
				className: "swm-composer-toggle",
				"data-state": state,
				"aria-pressed": isActive || isArmed ? "true" : "false",
				title,
				disabled: pending,
				onMouseDown: (e) => e.preventDefault(),
				onClick: () => { void onClick(); },
				children: [
					jsx.jsx(SwarmGlyph, { size: 14 }),
					jsx.jsx("span", { children: isArmed ? "Swarm ✓" : "Swarm" }),
					isActive && alive > 0
						? jsx.jsx("span", { className: "swm-composer-toggle-cnt", children: `${running}/${alive}` })
						: null
				]
			});
		}

		function shortTime(isoOrMs) {
			if (!isoOrMs) return "";
			try {
				const d = new Date(isoOrMs);
				if (Number.isNaN(d.getTime())) return "";
				return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
			} catch {
				return "";
			}
		}

		/**
		 * User-preserving `<details>` wrapper so 120ms live updates never hijack manual user toggles,
		 * while still allowing programmatic `defaultOpen` `false -> true` transitions (e.g. when a
		 * reasoning block becomes the latest after a streaming -> committed transition).
		 */
		function CollapsibleDetails({ defaultOpen = false, className, children, ...rest }) {
			const [isOpen, setIsOpen] = react.useState(Boolean(defaultOpen));
			const userToggledRef = react.useRef(false);
			const prevDefaultRef = react.useRef(Boolean(defaultOpen));

			react.useEffect(() => {
				const nextDefault = Boolean(defaultOpen);
				if (nextDefault !== prevDefaultRef.current) {
					prevDefaultRef.current = nextDefault;
					if (!userToggledRef.current && nextDefault) {
						setIsOpen(true);
					}
				}
			}, [defaultOpen]);

			return jsx.jsx("details", {
				...rest,
				className,
				open: isOpen,
				onToggle: (e) => {
					const next = e.currentTarget.open;
					if (next !== isOpen) {
						userToggledRef.current = true;
						setIsOpen(next);
					}
				},
				children
			});
		}

		function formatTokens(n) {
			if (!Number.isFinite(n) || n <= 0) return "";
			if (n < 1000) return `${n} tok`;
			if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k tok`;
			return `${(n / 1_000_000).toFixed(2)}M tok`;
		}

		function formatTpsValue(tps) {
			if (!Number.isFinite(tps) || tps <= 0) return "";
			return tps >= 10 ? String(Math.round(tps)) : String(Math.round(tps * 10) / 10);
		}

		function formatSpeed(speed) {
			const val = formatTpsValue(speed?.tps);
			if (!val) return "";
			return speed?.estimated ? `~${val} t/s` : `${val} t/s`;
		}

		function formatSpeedTooltip(speed, t) {
			const val = formatTpsValue(speed?.tps);
			if (!val) return "";
			if (speed?.estimated) return t("speedEstimated", { tps: val });
			const parts = [t("speedAvg", { tps: val })];
			const lastVal = formatTpsValue(speed?.lastStepTps);
			if (lastVal && lastVal !== val) parts.push(t("speedLastStep", { tps: lastVal }));
			if (speed?.decodeTokens > 0 && speed?.decodeMs > 0) {
				const sec = speed.decodeMs / 1000;
				const dur = sec < 60 ? `${sec.toFixed(1)}s` : formatDuration(speed.decodeMs);
				parts.push(t("speedDecoded", { tok: formatTokens(speed.decodeTokens), dur }));
			}
			return parts.join(" · ");
		}

		function formatDuration(ms) {
			if (!Number.isFinite(ms) || ms < 0) return "";
			const sec = Math.floor(ms / 1000);
			if (sec < 60) return `${sec}s`;
			const m = Math.floor(sec / 60);
			const s = sec % 60;
			if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`;
			const h = Math.floor(m / 60);
			return `${h}h ${String(m % 60).padStart(2, "0")}m`;
		}

		function formatModelShort(provider, model) {
			if (!model) return "default";
			if (!provider || model.startsWith(`${provider}/`)) return model;
			return `${provider}/${model}`;
		}

		/** Derive effective visual phase for a member (combining durable status + live telemetry + done state). */
		function resolveVisualPhase(member, live) {
			if (member.status === "killed") return "killed";
			if (member.status === "stopped") return live?.phase === "error" ? "error" : "stopped";
			if (live?.phase === "error") return "error";
			if (member.status === "working" || live?.turnStartedAt) {
				if (live?.activeTools?.length > 0 || live?.phase === "tool") return "tool";
				if (live?.phase === "responding") return "responding";
				return "thinking";
			}
			if (member.donePostId) return "done";
			return "idle";
		}

		function phaseLabel(phase, live, now, t) {
			const elapsed = live?.turnStartedAt ? formatDuration(Math.max(0, now - live.turnStartedAt)) : "";
			if (phase === "thinking") return elapsed ? `${t("phaseThinking")} · ${elapsed}` : t("phaseThinking");
			if (phase === "responding") return elapsed ? `${t("phaseResponding")} · ${elapsed}` : t("phaseResponding");
			if (phase === "tool") {
				const toolName = live?.activeTools?.[0]?.name || "";
				const base = toolName ? `${t("phaseTool")}: ${toolName}` : t("phaseTool");
				return elapsed ? `${base} · ${elapsed}` : base;
			}
			if (phase === "done") return t("phaseDone");
			if (phase === "stopped") return t("phaseStopped");
			if (phase === "killed") return t("phaseKilled");
			if (phase === "error") return t("phaseError");
			return t("phaseIdle");
		}

		// ── Main Swarm Panel Component ──
		function SwarmBody({ sessionId, t, openNativeChat, canOpenNativeChat, useTabInfo, useDocumentPortal }) {
			const tabInfo = typeof useTabInfo === "function" ? useTabInfo() : null;
			const DocumentPortal = typeof useDocumentPortal === "function" ? useDocumentPortal() : null;

			const [, setTick] = react.useState(0);
			const [activeHub, setActiveHub] = react.useState(null);
			const [now, setNow] = react.useState(() => Date.now());
			const [activeTab, setActiveTab] = react.useState("overview"); // overview | live | board
			const [selectedMember, setSelectedMember] = react.useState("coordinator");
			const [filterMember, setFilterMember] = react.useState("all");
			const [filterChannel, setFilterChannel] = react.useState("all");
			const [draft, setDraft] = react.useState("");
			const [nudgeDraft, setNudgeDraft] = react.useState("");
			const [goalDraft, setGoalDraft] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const [error, setError] = react.useState("");
			const [postNotice, setPostNotice] = react.useState(null); // { postId, woken, body }
			const [confirmKill, setConfirmKill] = react.useState(null);
			const [confirmClear, setConfirmClear] = react.useState(false);
			const [expandedCards, setExpandedCards] = react.useState(() => ({}));
			const [highlightPostId, setHighlightPostId] = react.useState(null);
			const [transcript, setTranscript] = react.useState(null);
			const [txLoading, setTxLoading] = react.useState(false);
			const [showAllHistory, setShowAllHistory] = react.useState(false);
			const [showJumpLatest, setShowJumpLatest] = react.useState(false);
			const [models, setModels] = react.useState([]);
			const [lightbox, setLightbox] = react.useState(null);

			const boardRef = react.useRef(null);
			const txRef = react.useRef(null);
			const liveThinkRef = react.useRef(null);
			const txPinBottomRef = react.useRef(true);
			const liveThinkPinBottomRef = react.useRef(true);
			const txProgrammaticScrollRef = react.useRef(false);
			const olderScrollSnapRef = react.useRef(null);
			const boardPinBottomRef = react.useRef(true);
			const useIsoLayoutEffect = react.useLayoutEffect || react.useEffect;
			const composerRef = react.useRef(null);
			const confirmKillTimerRef = react.useRef(null);
			const confirmClearTimerRef = react.useRef(null);
			const focusTimerRef = react.useRef(null);
			const highlightTimerRef = react.useRef(null);
			const noticeTimerRef = react.useRef(null);
			const viewingSeededRef = react.useRef("");

			// Clean up all timers on unmount.
			react.useEffect(() => () => {
				if (confirmKillTimerRef.current) clearTimeout(confirmKillTimerRef.current);
				if (confirmClearTimerRef.current) clearTimeout(confirmClearTimerRef.current);
				if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
				if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
				if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
			}, []);

			// Reset cross-session local UI state & subscribe to live hub strictly inside useEffect (React 19 StrictMode safe).
			react.useEffect(() => {
				setSelectedMember("coordinator");
				setFilterMember("all");
				setFilterChannel("all");
				setTranscript(null);
				setTxLoading(false);
				setShowAllHistory(false);
				setShowJumpLatest(false);
				txPinBottomRef.current = true;
				boardPinBottomRef.current = true;
				setDraft("");
				setNudgeDraft("");
				setGoalDraft("");
				setError("");
				setPostNotice(null);
				setConfirmKill(null);
				setConfirmClear(false);
				setExpandedCards({});
				setHighlightPostId(null);
				setLightbox(null);
				viewingSeededRef.current = "";

				if (!sessionId) {
					setActiveHub(null);
					return undefined;
				}
				const h = getSessionHub(sessionId);
				setActiveHub(h);
				return h.subscribe(() => setTick((v) => v + 1));
			}, [sessionId]);

			// Close Lightbox on Escape key.
			react.useEffect(() => {
				if (!lightbox || typeof window === "undefined") return undefined;
				const onKey = (e) => {
					if (e.key === "Escape") setLightbox(null);
				};
				window.addEventListener("keydown", onKey);
				return () => window.removeEventListener("keydown", onKey);
			}, [lightbox]);

			// Listen for external jump-to-member requests (e.g. clicking a worker in DSH's top Session Island).
			react.useEffect(() => {
				if (!sessionId) return undefined;
				if (lastPendingFocus && lastPendingFocus.sessionId === sessionId && Date.now() - lastPendingFocus.at < 3000) {
					setSelectedMember(lastPendingFocus.memberName);
					setActiveTab("live");
					lastPendingFocus = null;
				}
				const onFocus = (targetSid, memberName) => {
					if (targetSid !== sessionId || !memberName) return;
					setSelectedMember(memberName);
					setActiveTab("live");
					lastPendingFocus = null;
				};
				pendingFocusListeners.add(onFocus);
				return () => { pendingFocusListeners.delete(onFocus); };
			}, [sessionId]);

			// Read hub safely (SSR fallback peeks existing hub without mutating sessionHubs during render).
			const hub = activeHub && activeHub.sessionId === sessionId ? activeHub : (sessionId ? sessionHubs.get(sessionId) ?? null : null);
			const swarm = hub?.swarm ?? null;
			const viewingMember = hub?.viewingMember ?? null;
			const members = Array.isArray(swarm?.members) ? swarm.members : [];
			const memberNamesKey = members.map((m) => m.name).join("\0");
			const posts = Array.isArray(swarm?.board) ? swarm.board : [];
			const channels = Array.isArray(swarm?.channels) ? swarm.channels : [];
			const screenshots = Array.isArray(swarm?.screenshots) ? swarm.screenshots : [];

			// Default selectedMember to viewingMember when opening a worker's own session.
			react.useEffect(() => {
				if (!sessionId || !viewingMember || viewingMember === "coordinator") return;
				if (viewingSeededRef.current === `${sessionId}:${viewingMember}`) return;
				if (members.some((m) => m.name === viewingMember)) {
					viewingSeededRef.current = `${sessionId}:${viewingMember}`;
					setSelectedMember(viewingMember);
				}
			}, [sessionId, viewingMember, memberNamesKey]);

			const workingMembers = members.filter((m) => {
				const live = hub?.liveByMember?.[m.name] ?? m.live;
				return m.status === "working" || Boolean(live?.turnStartedAt);
			});

			// Live 1s clock while ANY member is working.
			react.useEffect(() => {
				if (workingMembers.length === 0) return undefined;
				const timer = setInterval(() => setNow(Date.now()), 1000);
				return () => clearInterval(timer);
			}, [workingMembers.length]);

			// Keep selectedMember valid when roster changes (by name list, not just length).
			react.useEffect(() => {
				if (members.length === 0) return;
				if (!members.some((m) => m.name === selectedMember)) {
					const firstWorker = members.find((m) => m.name !== "coordinator" && m.status !== "killed");
					setSelectedMember(firstWorker ? firstWorker.name : members[0].name);
				}
			}, [memberNamesKey, selectedMember]);

			// Fetch model catalog once when entering Live Inspector.
			react.useEffect(() => {
				if (activeTab !== "live" || models.length > 0) return;
				let cancelled = false;
				fetch("/dsh-plugin-swarm/api/models", { cache: "no-store" })
					.then((r) => (r.ok ? r.json().catch(() => null) : null))
					.then((data) => {
						if (!cancelled && data?.ok && Array.isArray(data.models)) setModels(data.models);
					})
					.catch(() => {});
				return () => { cancelled = true; };
			}, [activeTab, models.length]);

			// Fetch member transcript whenever in Live Inspector or when member commits a new step/turn.
			const selectedCommitRev = hub?.commitRevByMember?.[selectedMember] ?? 0;
			react.useEffect(() => {
				if (activeTab !== "live" || !sessionId || !selectedMember || !swarm) {
					setTxLoading(false);
					return undefined;
				}
				let cancelled = false;
				const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
				if (!transcript || transcript.memberName !== selectedMember) setTxLoading(true);
				fetch(
					`/dsh-plugin-swarm/api/transcript?sessionId=${encodeURIComponent(sessionId)}&member=${encodeURIComponent(selectedMember)}`,
					{ cache: "no-store", ...(ac ? { signal: ac.signal } : {}) }
				)
					.then((r) => (r.ok ? r.json().catch(() => null) : null))
					.then((data) => {
						if (cancelled) return;
						if (data?.ok) setTranscript(data.transcript);
						else setTranscript(null);
					})
					.catch(() => {})
					.finally(() => {
						if (!cancelled) setTxLoading(false);
					});
				return () => {
					cancelled = true;
					setTxLoading(false);
					try { ac?.abort(); } catch {}
				};
			}, [activeTab, sessionId, selectedMember, selectedCommitRev, Boolean(swarm)]);

			// Pin to latest thinking whenever entering Live Trace or switching members.
			react.useEffect(() => {
				if (activeTab !== "live") return;
				txPinBottomRef.current = true;
				liveThinkPinBottomRef.current = true;
				olderScrollSnapRef.current = null;
				setShowAllHistory(false);
				setShowJumpLatest(false);
			}, [activeTab, selectedMember, sessionId]);

			// Pin Board to bottom when entering Board tab (do NOT re-pin when highlightPostId expires!).
			react.useEffect(() => {
				if (activeTab !== "board") return;
				if (highlightPostId == null) {
					boardPinBottomRef.current = true;
				}
			}, [activeTab, sessionId]);

			// Preserve user scroll offset when expanding older history above the viewport.
			useIsoLayoutEffect(() => {
				if (!showAllHistory || !olderScrollSnapRef.current) return;
				const snap = olderScrollSnapRef.current;
				olderScrollSnapRef.current = null;
				const el = txRef.current;
				if (el) {
					const delta = Math.max(0, el.scrollHeight - snap.scrollHeight);
					txProgrammaticScrollRef.current = true;
					el.scrollTop = snap.scrollTop + delta;
					if (typeof requestAnimationFrame === "function") {
						requestAnimationFrame(() => { txProgrammaticScrollRef.current = false; });
					} else {
						txProgrammaticScrollRef.current = false;
					}
				}
			}, [showAllHistory]);

			// Scope transcript & streaming metrics strictly to `selectedMember` so stale member data never leaks.
			const activeTx = transcript?.memberName === selectedMember ? transcript : null;
			const liveStreamForSelected = hub?.streamByMember?.[selectedMember] ?? activeTx?.streaming ?? null;
			const liveThinkLen = liveStreamForSelected?.thinking?.length ?? 0;
			const liveStreamKey = `${liveStreamForSelected?.turn ?? 0}:${liveStreamForSelected?.step ?? 0}`;
			const streamLen = liveThinkLen + (liveStreamForSelected?.text?.length ?? 0);
			const txItemCount = activeTx?.items?.length ?? 0;
			const lastTxId = txItemCount > 0 ? activeTx.items[txItemCount - 1]?.id : "";

			// Reset inner live-thinking pin when a brand-new streaming step starts.
			react.useEffect(() => {
				liveThinkPinBottomRef.current = true;
			}, [selectedMember, liveStreamKey]);

			// Auto-scroll outer transcript to bottom on open, member switch, new committed items, or live streaming.
			// Intentionally excludes `showAllHistory` so clicking "展开更早" never yanks the user back to the bottom!
			useIsoLayoutEffect(() => {
				if (activeTab !== "live") return;
				const scrollOuterToBottom = () => {
					const el = txRef.current;
					if (el && txPinBottomRef.current) {
						txProgrammaticScrollRef.current = true;
						el.scrollTop = el.scrollHeight;
					}
				};
				scrollOuterToBottom();
				if (typeof requestAnimationFrame === "function") {
					const raf = requestAnimationFrame(() => {
						scrollOuterToBottom();
						txProgrammaticScrollRef.current = false;
					});
					return () => {
						cancelAnimationFrame(raf);
						txProgrammaticScrollRef.current = false;
					};
				}
				txProgrammaticScrollRef.current = false;
				return undefined;
			}, [activeTab, txItemCount, lastTxId, streamLen, selectedMember, txLoading]);

			// Auto-scroll inner live-thinking box ONLY when its own inner pin is at the bottom (never fights user scroll).
			useIsoLayoutEffect(() => {
				if (activeTab !== "live" || liveThinkLen <= 0) return;
				const thinkEl = liveThinkRef.current;
				if (thinkEl && liveThinkPinBottomRef.current) {
					thinkEl.scrollTop = thinkEl.scrollHeight;
				}
			}, [activeTab, liveThinkLen, selectedMember]);

			// Auto-scroll board to bottom on open or new posts (only when pinned; clearing highlight never snaps!).
			react.useEffect(() => {
				if (activeTab !== "board" || highlightPostId != null) return;
				const el = boardRef.current;
				if (!el) return;
				if (boardPinBottomRef.current) {
					el.scrollTop = el.scrollHeight;
				}
			}, [activeTab, posts.length]);

			const openInspector = (memberName) => {
				txPinBottomRef.current = true;
				liveThinkPinBottomRef.current = true;
				olderScrollSnapRef.current = null;
				setShowAllHistory(false);
				setShowJumpLatest(false);
				setSelectedMember(memberName);
				setActiveTab("live");
			};

			const jumpToPost = (postId) => {
				const target = posts.find((p) => p.id === postId);
				if (!target) return;
				if (filterChannel !== "all" && (target.channel || "main") !== filterChannel) setFilterChannel("all");
				if (filterMember !== "all" && target.author !== filterMember && !(target.mentions ?? []).includes(filterMember)) {
					setFilterMember("all");
				}
				boardPinBottomRef.current = false;
				setActiveTab("board");
				setHighlightPostId(postId);
				if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
				highlightTimerRef.current = setTimeout(() => {
					const el = boardRef.current?.querySelector(`[data-post-id="${postId}"]`);
					el?.scrollIntoView?.({ behavior: "smooth", block: "center" });
					highlightTimerRef.current = setTimeout(() => setHighlightPostId(null), 2200);
				}, 50);
			};

			const handleOpenNativeChat = (member) => {
				if (!member || !swarm) return;
				setError("");
				const parentSessionId =
					members.find((x) => x.name === member.addedBy)?.sessionId || swarm.rootSessionId;
				const q = new URLSearchParams({ parent: parentSessionId, mode: "continuable" });
				const addr = `dsh-resource://subagentchat/session/${encodeURIComponent(member.sessionId)}?${q}`;
				try {
					if (typeof tabInfo?.tab?.actions?.openResource === "function") {
						tabInfo.tab.actions.openResource(addr, { preferNewPane: true });
						return;
					}
					if (typeof openNativeChat === "function") {
						openNativeChat(parentSessionId, member.sessionId);
					}
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				}
			};

			const nativeChatEnabled =
				typeof tabInfo?.tab?.actions?.openResource === "function" || Boolean(canOpenNativeChat?.());

			const insertMention = (name) => {
				const token = `@${name} `;
				setDraft((prev) => (prev.includes(token) ? prev : `${prev}${prev && !prev.endsWith(" ") ? " " : ""}${token}`));
				setActiveTab("board");
				if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
				focusTimerRef.current = setTimeout(() => composerRef.current?.focus(), 30);
			};

			const apiPost = async (path, body) => {
				const res = await fetch(path, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body)
				});
				const data = await res.json().catch(() => null);
				if (!res.ok || !data?.ok) throw new Error(data?.message || `HTTP ${res.status}`);
				return data;
			};

			const handleStart = async () => {
				const goal = goalDraft.trim();
				if (!goal || !sessionId || busy) return;
				setBusy(true);
				setError("");
				try {
					const data = await apiPost("/dsh-plugin-swarm/api/start", { sessionId, goal });
					setGoalDraft("");
					if (data.swarm && hub) hub.applySnapshot(data.swarm, "coordinator", false);
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				} finally {
					setBusy(false);
				}
			};

			const handlePost = async (customText) => {
				const message = (customText ?? draft).trim();
				if (!message || !sessionId || busy) return;
				setBusy(true);
				setError("");
				setPostNotice(null);
				try {
					const data = await apiPost("/dsh-plugin-swarm/api/post", {
						sessionId,
						message,
						...(filterChannel !== "all" ? { channel: filterChannel } : {})
					});
					if (customText === undefined) setDraft("");
					else setNudgeDraft("");
					const woken = Array.isArray(data.woken) ? data.woken : [];
					if (data.post?.id) {
						setPostNotice({ postId: data.post.id, woken });
						if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
						noticeTimerRef.current = setTimeout(() => setPostNotice(null), 6000);
					}
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				} finally {
					setBusy(false);
				}
			};

			const handleKill = async (workerName) => {
				if (confirmKill !== workerName) {
					setConfirmKill(workerName);
					if (confirmKillTimerRef.current) clearTimeout(confirmKillTimerRef.current);
					confirmKillTimerRef.current = setTimeout(() => setConfirmKill((cur) => (cur === workerName ? null : cur)), 3500);
					return;
				}
				if (confirmKillTimerRef.current) clearTimeout(confirmKillTimerRef.current);
				setConfirmKill(null);
				setError("");
				try {
					await apiPost("/dsh-plugin-swarm/api/kill", { sessionId, name: workerName });
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				}
			};

			const handleCancel = async (memberName) => {
				setError("");
				try {
					await apiPost("/dsh-plugin-swarm/api/cancel", { sessionId, name: memberName });
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				}
			};

			const handleSwitchModel = async (memberName, route) => {
				if (!route) return;
				setError("");
				try {
					await apiPost("/dsh-plugin-swarm/api/model", { sessionId, name: memberName, model: route });
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				}
			};

			const handleToggleMonitor = async () => {
				if (!swarm) return;
				try {
					await apiPost("/dsh-plugin-swarm/api/monitor", { sessionId, enabled: !swarm.monitorEnabled });
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				}
			};

			const handleStop = async (clear) => {
				if (!sessionId || busy) return;
				if (clear && !confirmClear) {
					setConfirmClear(true);
					if (confirmClearTimerRef.current) clearTimeout(confirmClearTimerRef.current);
					confirmClearTimerRef.current = setTimeout(() => setConfirmClear(false), 3500);
					return;
				}
				if (confirmClearTimerRef.current) clearTimeout(confirmClearTimerRef.current);
				setConfirmClear(false);
				setBusy(true);
				setError("");
				try {
					const data = await apiPost("/dsh-plugin-swarm/api/stop", { sessionId, clear });
					if (data.swarm && hub) hub.applySnapshot(data.swarm, hub.viewingMember, false);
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

			// Compute aggregate stats
			const aliveCount = members.filter((m) => m.status !== "killed").length;
			const doneCount = members.filter((m) => m.name !== "coordinator" && m.donePostId).length;
			let totalTokens = 0;
			for (const m of members) {
				const lv = hub?.liveByMember?.[m.name] ?? m.live;
				totalTokens += Number(lv?.tokens?.total ?? 0);
			}

			// Render text with clickable `#seq` post jumps and `@member` inspector links.
			const memberNameSet = new Set(members.map((m) => m.name));
			const postIdSet = new Set(posts.map((p) => p.id));
			const renderLinkedBody = (text) => {
				const str = String(text ?? "");
				const re = /(#[1-9]\d*|@[a-z0-9][a-z0-9_-]{0,23})/gi;
				const nodes = [];
				let last = 0;
				let match;
				while ((match = re.exec(str)) !== null) {
					const tok = match[0];
					const idx = match.index;
					if (idx > last) nodes.push(str.slice(last, idx));
					if (tok.startsWith("#")) {
						const pid = Number(tok.slice(1));
						if (postIdSet.has(pid)) {
							nodes.push(
								jsx.jsx(
									"button",
									{
										type: "button",
										className: "swm-inline-link",
										onClick: (e) => {
											e.stopPropagation();
											jumpToPost(pid);
										},
										children: tok
									},
									`p-${idx}-${pid}`
								)
							);
						} else {
							nodes.push(tok);
						}
					} else {
						const mName = tok.slice(1).toLowerCase();
						if (memberNameSet.has(mName)) {
							nodes.push(
								jsx.jsx(
									"button",
									{
										type: "button",
										className: "swm-inline-link",
										onClick: (e) => {
											e.stopPropagation();
											openInspector(mName);
										},
										children: tok
									},
									`m-${idx}-${mName}`
								)
							);
						} else {
							nodes.push(tok);
						}
					}
					last = idx + tok.length;
				}
				if (last < str.length) nodes.push(str.slice(last));
				return nodes.length > 0 ? nodes : str;
			};

			// ── Render one rich Live Member Card (used in Overview) ──
			const renderMemberCard = (m) => {
				const live = hub?.liveByMember?.[m.name] ?? m.live;
				const streamBuf = hub?.streamByMember?.[m.name] ?? null;
				const phase = resolveVisualPhase(m, live);
				const isRunning = phase === "thinking" || phase === "responding" || phase === "tool";
				const isExpanded = Boolean(expandedCards[m.name]);
				const modelShort = formatModelShort(m.provider, m.model);
				const wsLabel = m.workspaceMode === "share" ? "worktree" : m.workspaceMode === "branch" ? "clone" : "inherit";
				const taskLabel = swarm.plan?.tasks?.[m.name] || (m.name === "coordinator" ? swarm.plan?.goal?.line || swarm.goal : m.brief);
				const tokStr = formatTokens(live?.tokens?.total ?? 0);
				const speedStr = formatSpeed(live?.speed);
				const speedTitle = speedStr ? formatSpeedTooltip(live?.speed, t) : "";
				const activeMs = (live?.totalActiveMs ?? 0) + (live?.turnStartedAt ? Math.max(0, now - live.turnStartedAt) : 0);
				const durStr = activeMs >= 1000 ? formatDuration(activeMs) : "";

				// Determine the most informative live preview line!
				let previewKind = null;
				let previewText = "";
				let expandableText = "";
				if (phase === "error" && live?.lastError) {
					previewKind = "error";
					previewText = `⚠ ${live.lastError}`;
				} else if (phase === "tool" && live?.activeTools?.length > 0) {
					const tool = live.activeTools[0];
					previewKind = "tool";
					previewText = `🔧 ${tool.name}${tool.argsPreview ? `(${tool.argsPreview})` : ""}`;
				} else if (phase === "thinking" && (streamBuf?.thinking || live?.thinkingPreview)) {
					previewKind = "thinking";
					expandableText = streamBuf?.thinking || live?.thinkingPreview || "";
					previewText = `💭 ${isExpanded ? expandableText : (live?.thinkingPreview || expandableText)}`;
				} else if (phase === "responding" && (streamBuf?.text || live?.textPreview)) {
					previewKind = "thinking";
					expandableText = streamBuf?.text || live?.textPreview || "";
					previewText = `💬 ${isExpanded ? expandableText : (live?.textPreview || expandableText)}`;
				} else if (m.donePostId && m.doneSummary) {
					previewKind = "done";
					previewText = `✓ #${m.donePostId} ${m.doneSummary}`;
				} else if (live?.thinkingPreview) {
					previewKind = "thinking";
					expandableText = live.thinkingPreview;
					previewText = `💭 ${live.thinkingPreview}`;
				} else if (live?.lastAction) {
					previewKind = "thinking";
					previewText = live.lastAction;
				}

				const canExpand = Boolean(expandableText && expandableText.length > 90);

				return jsx.jsxs(
					"div",
					{
						className: "swm-card",
						"data-running": isRunning ? "true" : "false",
						"data-viewing": viewingMember === m.name ? "true" : "false",
						"data-phase": phase,
						"data-status": m.status,
						onClick: () => openInspector(m.name),
						children: [
							jsx.jsxs("div", {
								className: "swm-card-top",
								children: [
									jsx.jsx("span", { className: "swm-dot", "data-phase": phase }),
									jsx.jsx("span", { className: "swm-name", children: `@${m.name}` }),
									m.name === "coordinator"
										? jsx.jsx("span", { className: "swm-coord-badge", children: t("coordinatorRole") })
										: null,
									viewingMember === m.name && viewingMember !== "coordinator"
										? jsx.jsx("span", { className: "swm-view-badge", children: t("viewingRole") })
										: null,
									jsx.jsx("span", {
										className: "swm-phase-pill",
										"data-phase": phase,
										children: phaseLabel(phase, live, now, t)
									}),
									jsx.jsx("span", { className: "swm-badge", title: modelShort, children: modelShort }),
									m.workspaceMode !== "inherit"
										? jsx.jsx("span", { className: "swm-badge", title: m.branchName || m.workspacePath, children: wsLabel })
										: null
								]
							}),
							taskLabel
								? jsx.jsx("div", { className: "swm-card-task", title: taskLabel, children: taskLabel })
								: null,
							previewText
								? jsx.jsx("div", {
										className: "swm-live-box",
										"data-kind": previewKind,
										"data-expanded": isExpanded ? "true" : "false",
										onClick:
											previewKind === "done" && m.donePostId
												? (e) => {
														e.stopPropagation();
														jumpToPost(m.donePostId);
													}
												: undefined,
										children: previewText
									})
								: null,
							jsx.jsxs("div", {
								className: "swm-card-foot",
								children: [
									jsx.jsxs("div", {
										className: "swm-card-metrics",
										children: [
											live?.step > 0 ? jsx.jsx("span", { children: t("stepLabel", { n: live.step }) }) : null,
											tokStr ? jsx.jsx("span", { children: tokStr }) : null,
											speedStr ? jsx.jsx("span", { className: "swm-speed", title: speedTitle, children: speedStr }) : null,
											durStr ? jsx.jsx("span", { children: durStr }) : null,
											m.branchName ? jsx.jsx("span", { title: m.workspacePath, children: m.branchName }) : null
										]
									}),
									jsx.jsxs("div", {
										className: "swm-card-actions",
										onClick: (e) => e.stopPropagation(),
										children: [
											canExpand
												? jsx.jsx("button", {
														type: "button",
														className: "swm-btn swm-btn-sm",
														onClick: () =>
															setExpandedCards((prev) => ({ ...prev, [m.name]: !prev[m.name] })),
														children: isExpanded ? t("collapse") : t("expand")
													})
												: null,
											jsx.jsx("button", {
												type: "button",
												className: "swm-btn swm-btn-sm",
												onClick: () => openInspector(m.name),
												children: t("inspect")
											}),
											m.name !== "coordinator" && nativeChatEnabled
												? jsx.jsx("button", {
														type: "button",
														className: "swm-btn swm-btn-sm",
														onClick: () => handleOpenNativeChat(m),
														children: t("nativeChat")
													})
												: null,
											jsx.jsx("button", {
												type: "button",
												className: "swm-btn swm-btn-sm",
												onClick: () => insertMention(m.name),
												children: t("mention")
											}),
											m.name !== "coordinator" && m.status !== "killed"
												? jsx.jsx("button", {
														type: "button",
														className: "swm-btn swm-btn-sm swm-btn-danger",
														onClick: () => { void handleKill(m.name); },
														children: confirmKill === m.name ? t("confirmKill") : t("kill")
													})
												: null
										]
									})
								]
							})
						]
					},
					m.name
				);
			};

			// ── TAB 1: Overview (Antigravity `swarm_pane` + Live Cards + Screenshot Timeline) ──
			const renderOverview = () => {
				const plan = swarm.plan;
				const threads = Array.isArray(plan?.threads) && plan.threads.length > 0 ? plan.threads : null;
				const assigned = new Set();
				const memberMap = Object.fromEntries(members.map((m) => [m.name, m]));

				return jsx.jsxs("div", {
					className: "swm-scroll",
					children: [
						// Goal Summary Card
						jsx.jsxs("div", {
							className: "swm-goal-card",
							children: [
								jsx.jsxs("div", {
									className: "swm-goal-head",
									children: [
										jsx.jsx("span", { className: "swm-goal-title", children: plan?.goal?.title || swarm.title || "Swarm" }),
										jsx.jsx("button", {
											type: "button",
											className: "swm-btn swm-btn-sm",
											onClick: () => { void handleToggleMonitor(); },
											children: swarm.monitorEnabled ? t("monitorOn") : t("monitorOff")
										})
									]
								}),
								(plan?.goal?.line || swarm.goal)
									? jsx.jsx("div", { className: "swm-goal-line", children: plan?.goal?.line || swarm.goal })
									: null,
								jsx.jsxs("div", {
									className: "swm-stats-row",
									children: [
										jsx.jsx("span", {
											className: workingMembers.length > 0 ? "swm-stat-chip swm-sub-live" : "swm-stat-chip",
											children: t("runningCount", { n: workingMembers.length })
										}),
										jsx.jsx("span", { className: "swm-stat-chip", children: t("doneCount", { n: doneCount }) }),
										jsx.jsx("span", { className: "swm-stat-chip", children: t("postsCount", { n: posts.length }) }),
										totalTokens > 0 ? jsx.jsx("span", { className: "swm-stat-chip", children: formatTokens(totalTokens) }) : null
									]
								})
							]
						}),

						// Threads (Outcome Groups) or Default Roster
						threads
							? jsx.jsxs(jsx.Fragment, {
									children: [
										// Always show coordinator card first if not inside a thread
										memberMap.coordinator && !threads.some((th) => (th.tasks ?? []).includes("coordinator"))
											? renderMemberCard(memberMap.coordinator)
											: null,
										threads.map((th) => {
											const groupMembers = (th.tasks ?? [])
												.map((name) => {
													assigned.add(name);
													return memberMap[name];
												})
												.filter(Boolean);
											if (groupMembers.length === 0) return null;
											return jsx.jsxs(
												"div",
												{
													className: "swm-thread",
													children: [
														jsx.jsxs("div", {
															className: "swm-thread-head",
															children: [
																jsx.jsx("span", { className: "swm-thread-title", children: th.title }),
																th.goal ? jsx.jsx("span", { className: "swm-thread-goal", title: th.goal, children: th.goal }) : null
															]
														}),
														jsx.jsx("div", { className: "swm-member-grid", children: groupMembers.map(renderMemberCard) })
													]
												},
												th.id || th.title
											);
										}),
										(() => {
											const leftovers = members.filter((m) => m.name !== "coordinator" && !assigned.has(m.name));
											if (leftovers.length === 0) return null;
											return jsx.jsxs("div", {
												className: "swm-thread",
												children: [
													jsx.jsx("div", { className: "swm-thread-head", children: jsx.jsx("span", { className: "swm-thread-title", children: t("unassignedGroup") }) }),
													jsx.jsx("div", { className: "swm-member-grid", children: leftovers.map(renderMemberCard) })
												]
											});
										})()
									]
								})
							: jsx.jsxs(jsx.Fragment, {
									children: [
										memberMap.coordinator ? renderMemberCard(memberMap.coordinator) : null,
										(() => {
											const workerList = members.filter((m) => m.name !== "coordinator");
											if (workerList.length === 0) return null;
											return jsx.jsxs("div", {
												className: "swm-thread",
												children: [
													jsx.jsx("div", {
														className: "swm-thread-head",
														children: jsx.jsx("span", { className: "swm-thread-title", children: `${t("allMembersGroup")} (${workerList.length})` })
													}),
													jsx.jsx("div", { className: "swm-member-grid", children: workerList.map(renderMemberCard) })
												]
											});
										})()
									]
								}),

						// Screenshot / Visual Timeline
						screenshots.length > 0
							? jsx.jsxs("div", {
									className: "swm-thread",
									children: [
										jsx.jsx("div", { className: "swm-thread-head", children: jsx.jsx("span", { className: "swm-thread-title", children: `${t("shotsTitle")} (${screenshots.length})` }) }),
										jsx.jsx("div", {
											className: "swm-shots",
											children: screenshots.map((s) => {
												const src = `/dsh-plugin-swarm/api/artifact?sessionId=${encodeURIComponent(sessionId)}&id=${encodeURIComponent(s.id)}`;
												return jsx.jsxs(
													"div",
													{
														className: "swm-shot",
														onClick: () => setLightbox({ src, caption: s.caption }),
														children: [
															jsx.jsx("img", { src, alt: s.caption, loading: "lazy" }),
															jsx.jsx("div", { className: "swm-shot-cap", title: s.caption, children: s.caption })
														]
													},
													s.id
												);
											})
										})
									]
								})
							: null
					]
				});
			};

			// ── TAB 2: Live Member Inspector (Full Real-Time Thinking + Tool Calls + Replies!) ──
			const renderInspector = () => {
				const member = members.find((m) => m.name === selectedMember) ?? members[0];
				if (!member) return null;
				const live = hub?.liveByMember?.[member.name] ?? member.live;
				const phase = resolveVisualPhase(member, live);
				const isRunning = phase === "thinking" || phase === "responding" || phase === "tool";
				const currentRoute = formatModelShort(member.provider, member.model);
				const allItems = transcript && transcript.memberName === member.name ? transcript.items ?? [] : [];
				const RECENT_WINDOW = 25;
				const hiddenOlderCount = !showAllHistory && allItems.length > RECENT_WINDOW ? allItems.length - RECENT_WINDOW : 0;
				const items = hiddenOlderCount > 0 ? allItems.slice(-RECENT_WINDOW) : allItems;
				const streaming = hub?.streamByMember?.[member.name] ?? (transcript?.memberName === member.name ? transcript.streaming : null);
				const lastReasoningIdx = (() => {
					for (let i = items.length - 1; i >= 0; i--) {
						if (items[i].kind === "reasoning") return i;
					}
					return -1;
				})();

				return jsx.jsxs(jsx.Fragment, {
					children: [
						// Horizontal Member Switcher
						jsx.jsx("div", {
							className: "swm-switcher",
							children: members.map((m) => {
								const ml = hub?.liveByMember?.[m.name] ?? m.live;
								const mp = resolveVisualPhase(m, ml);
								return jsx.jsxs(
									"button",
									{
										type: "button",
										className: "swm-sw-pill",
										"data-selected": m.name === member.name ? "true" : "false",
										onClick: () => setSelectedMember(m.name),
										children: [
											jsx.jsx("span", { className: "swm-dot", "data-phase": mp }),
											`@${m.name}`
										]
									},
									m.name
								);
							})
						}),

						// Selected Member Controls & Stats
						jsx.jsxs("div", {
							className: "swm-insp-meta",
							children: [
								jsx.jsxs("div", {
									className: "swm-insp-row",
									children: [
										jsx.jsx("span", { className: "swm-phase-pill", "data-phase": phase, children: phaseLabel(phase, live, now, t) }),
										live?.tokens?.total > 0
											? jsx.jsx("span", { className: "swm-badge", children: formatTokens(live.tokens.total) })
											: null,
										formatSpeed(live?.speed)
											? jsx.jsx("span", {
													className: "swm-badge swm-speed",
													title: formatSpeedTooltip(live?.speed, t),
													children: formatSpeed(live?.speed)
												})
											: null,
										member.workspaceMode !== "inherit"
											? jsx.jsx("span", { className: "swm-badge", title: member.workspacePath, children: member.branchName || member.workspaceMode })
											: null,
										jsx.jsx("div", { style: { flex: 1 } }),
										isRunning
											? jsx.jsx("button", {
													type: "button",
													className: "swm-btn swm-btn-sm swm-btn-warn",
													onClick: () => { void handleCancel(member.name); },
													children: t("cancel")
												})
											: null,
										member.name !== "coordinator" && nativeChatEnabled
											? jsx.jsx("button", {
													type: "button",
													className: "swm-btn swm-btn-sm",
													onClick: () => handleOpenNativeChat(member),
													children: t("nativeChat")
												})
											: null,
										member.name !== "coordinator" && member.status !== "killed"
											? jsx.jsx("button", {
													type: "button",
													className: "swm-btn swm-btn-sm swm-btn-danger",
													onClick: () => { void handleKill(member.name); },
													children: confirmKill === member.name ? t("confirmKill") : t("kill")
												})
											: null
									]
								}),
								jsx.jsxs("div", {
									className: "swm-insp-row",
									children: [
										jsx.jsx("span", { className: "swm-badge", title: currentRoute, children: currentRoute }),
										member.status !== "killed" && models.length > 0
											? jsx.jsxs("select", {
													className: "swm-select",
													value: "",
													onChange: (e) => {
														const v = e.target.value;
														if (v) void handleSwitchModel(member.name, v);
													},
													children: [
														jsx.jsx("option", { value: "", children: t("modelSwitch") }),
														models.map((m) =>
															jsx.jsx("option", { value: m.route, children: m.route }, m.route)
														)
													]
												})
											: null
									]
								})
							]
						}),

						// Real-Time Transcript Stream (defaults to latest thinking + recent tail)
						jsx.jsxs("div", {
							className: "swm-tx-wrap",
							children: [
								jsx.jsxs("div", {
									className: "swm-tx-list",
									ref: txRef,
									onScroll: (e) => {
										if (txProgrammaticScrollRef.current) return;
										const el = e.currentTarget;
										const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
										txPinBottomRef.current = atBottom;
										setShowJumpLatest(!atBottom);
									},
									children: [
										hiddenOlderCount > 0
											? jsx.jsx("button", {
													type: "button",
													className: "swm-btn swm-btn-sm swm-tx-older-btn",
													onClick: () => {
														txPinBottomRef.current = false;
														if (txRef.current) {
															olderScrollSnapRef.current = {
																scrollHeight: txRef.current.scrollHeight,
																scrollTop: txRef.current.scrollTop
															};
														}
														setShowAllHistory(true);
													},
													children: t("showOlder", { n: hiddenOlderCount })
												})
											: null,
										txLoading && items.length === 0
											? jsx.jsx("div", { className: "swm-empty", children: jsx.jsx("p", { children: t("loading") }) })
											: null,
										!txLoading && items.length === 0 && !streaming
											? jsx.jsx("div", { className: "swm-empty", children: jsx.jsx("p", { children: t("noTranscript") }) })
											: null,
										items.map((item, idx) => {
											if (item.kind === "user") {
												return jsx.jsxs(
													CollapsibleDetails,
													{
														className: "swm-tx-user",
														defaultOpen: false,
														children: [
															jsx.jsx("summary", {
																children: `📨 ${item.summary || t("incomingMsg")} · ${shortTime(item.time)}`
															}),
															jsx.jsx("pre", { className: "swm-tx-pre", children: item.text })
														]
													},
													item.id
												);
											}
											if (item.kind === "reasoning") {
												const autoOpen = idx === lastReasoningIdx && !streaming?.thinking;
												return jsx.jsxs(
													CollapsibleDetails,
													{
														className: "swm-tx-think",
														defaultOpen: autoOpen,
														children: [
															jsx.jsx("summary", {
																children: `💭 ${t("thinkingBlock")} · ${item.chars || item.text.length} chars${item.step ? ` · ${t("stepLabel", { n: item.step })}` : ""}`
															}),
															jsx.jsx("pre", { className: "swm-tx-think-body", children: item.text })
														]
													},
													item.id
												);
											}
											if (item.kind === "tool") {
												const icon = item.status === "running" ? "⏳" : item.isError ? "✗" : item.status === "aborted" ? "⏹" : "✓";
												return jsx.jsxs(
													CollapsibleDetails,
													{
														className: "swm-tx-tool",
														"data-status": item.status,
														defaultOpen: item.isError,
														children: [
															jsx.jsxs("summary", {
																children: [
																	jsx.jsx("span", { children: icon }),
																	jsx.jsx("span", { className: "swm-tool-name", children: item.name }),
																	jsx.jsx("span", { className: "swm-tool-args", title: item.argsPreview, children: item.argsPreview }),
																	item.durationMs != null
																		? jsx.jsx("span", { className: "swm-tool-dur", children: `${item.durationMs}ms` })
																		: null
																]
															}),
															item.argsFormatted
																? jsx.jsx("pre", { className: "swm-tx-mono", children: `${t("argsLabel")}:\n${item.argsFormatted}` })
																: null,
															item.output
																? jsx.jsx("pre", { className: "swm-tx-mono", children: `${t("outputLabel")}:\n${item.output}` })
																: null
														]
													},
													item.id
												);
											}
											if (item.kind === "assistant") {
												return jsx.jsxs(
													"div",
													{
														className: "swm-tx-asst",
														children: [
															jsx.jsxs("div", {
																className: "swm-tx-asst-head",
																children: [
																	jsx.jsx("span", {
																		children: `💬 ${t("assistantReply")}${item.model ? ` · ${item.model}` : ""}${item.tps ? ` · ${formatTpsValue(item.tps)} t/s` : ""}`
																	}),
																	jsx.jsx("span", { children: shortTime(item.time) })
																]
															}),
															jsx.jsx("pre", { className: "swm-tx-pre", children: item.text })
														]
													},
													item.id
												);
											}
											if (item.kind === "error") {
												return jsx.jsx("div", { className: "swm-tx-err", children: `⚠ ${item.text}` }, item.id);
											}
											return null;
										}),

										// Live In-Flight Streaming Thinking / Tool Calls / Text!
										streaming?.thinking
											? jsx.jsxs(
													CollapsibleDetails,
													{
														className: "swm-tx-think",
														"data-live": "true",
														defaultOpen: true,
														children: [
															jsx.jsx("summary", { children: `💭 ${t("liveThinkingBlock")} (${streaming.thinking.length} chars)` }),
															jsx.jsxs("pre", {
																ref: liveThinkRef,
																className: "swm-tx-think-body",
																onScroll: (e) => {
																	const el = e.currentTarget;
																	liveThinkPinBottomRef.current =
																		el.scrollHeight - el.scrollTop - el.clientHeight < 40;
																},
																children: [streaming.thinking, jsx.jsx("span", { className: "swm-cursor" })]
															})
														]
													},
													`live-think-${member.name}-${streaming.turn ?? 0}-${streaming.step ?? 0}`
												)
											: null,
										streaming?.toolCalls?.length > 0
											? streaming.toolCalls.map((tc) =>
													jsx.jsxs(
														"div",
														{
															className: "swm-tx-tool",
															"data-status": "running",
															children: [
																jsx.jsx("span", { children: "⏳ " }),
																jsx.jsx("span", { className: "swm-tool-name", children: tc.name }),
																tc.argsPreview ? jsx.jsx("span", { className: "swm-tool-args", children: ` ${tc.argsPreview}` }) : null
															]
														},
														`live-tc-${tc.id}`
													)
												)
											: null,
										streaming?.text
											? jsx.jsxs("div", {
													className: "swm-tx-asst",
													children: [
														jsx.jsx("div", { className: "swm-tx-asst-head", children: jsx.jsx("span", { children: `💬 ${t("liveRespondingBlock")}` }) }),
														jsx.jsxs("pre", {
															className: "swm-tx-pre",
															children: [streaming.text, jsx.jsx("span", { className: "swm-cursor" })]
														})
													]
												})
											: null
									]
								}),
								showJumpLatest
									? jsx.jsx("button", {
											type: "button",
											className: "swm-btn swm-btn-sm swm-btn-primary swm-jump-latest",
											onClick: () => {
												txPinBottomRef.current = true;
												liveThinkPinBottomRef.current = true;
												setShowJumpLatest(false);
												if (txRef.current) {
													txProgrammaticScrollRef.current = true;
													txRef.current.scrollTop = txRef.current.scrollHeight;
													if (typeof requestAnimationFrame === "function") {
														requestAnimationFrame(() => { txProgrammaticScrollRef.current = false; });
													} else {
														txProgrammaticScrollRef.current = false;
													}
												}
												if (liveThinkRef.current) liveThinkRef.current.scrollTop = liveThinkRef.current.scrollHeight;
											},
											children: t("jumpLatest")
										})
									: null
							]
						}),

						// Quick direct message / nudge composer for this member
						jsx.jsxs("div", {
							className: "swm-composer",
							children: [
								jsx.jsx("textarea", {
									className: "swm-textarea",
									style: { minHeight: 40 },
									value: nudgeDraft,
									disabled: !swarm.active || busy || member.status === "killed",
									placeholder: t("nudgePlaceholder", { name: member.name }),
									onChange: (e) => setNudgeDraft(e.target.value),
									onKeyDown: (e) => {
										if (e.key === "Enter" && !e.shiftKey) {
											e.preventDefault();
											const text = nudgeDraft.trim();
											if (text) void handlePost(text.includes(`@${member.name}`) ? text : `@${member.name} ${text}`);
										}
									}
								}),
								jsx.jsxs("div", {
									className: "swm-composer-foot",
									children: [
										error
											? jsx.jsx("span", { className: "swm-err", children: error })
											: jsx.jsx("span", { className: "swm-hint", children: `@${member.name}` }),
										jsx.jsx("button", {
											type: "button",
											className: "swm-btn swm-btn-primary",
											disabled: !swarm.active || busy || !nudgeDraft.trim() || member.status === "killed",
											onClick: () => {
												const text = nudgeDraft.trim();
												if (text) void handlePost(text.includes(`@${member.name}`) ? text : `@${member.name} ${text}`);
											},
											children: busy ? t("sending") : t("send")
										})
									]
								})
							]
						})
					]
				});
			};

			// ── TAB 3: Shared Message Board (with Channels & Filters) ──
			const renderBoard = () => {
				const visiblePosts = posts.filter((p) => {
					if (filterChannel !== "all" && (p.channel || "main") !== filterChannel) return false;
					if (filterMember !== "all" && p.author !== filterMember && !(p.mentions ?? []).includes(filterMember)) return false;
					return true;
				});

				return jsx.jsxs(jsx.Fragment, {
					children: [
						channels.length > 1
							? jsx.jsxs("div", {
									className: "swm-filters",
									children: [
										jsx.jsx("button", {
											type: "button",
											className: "swm-chip",
											"data-selected": filterChannel === "all" ? "true" : "false",
											onClick: () => setFilterChannel("all"),
											children: `#${t("all")}`
										}),
										channels.map((ch) =>
											jsx.jsx(
												"button",
												{
													type: "button",
													className: "swm-chip",
													"data-selected": filterChannel === ch.name ? "true" : "false",
													onClick: () => setFilterChannel(ch.name),
													children: `#${ch.name}`
												},
												ch.name
											)
										)
									]
								})
							: null,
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
								members.map((m) => {
									const ml = hub?.liveByMember?.[m.name] ?? m.live;
									const mp = resolveVisualPhase(m, ml);
									return jsx.jsxs(
										"button",
										{
											type: "button",
											className: "swm-chip",
											"data-selected": filterMember === m.name ? "true" : "false",
											onClick: () => setFilterMember(m.name),
											children: [
												jsx.jsx("span", { className: "swm-dot", "data-phase": mp, style: { width: 6, height: 6 } }),
												`@${m.name}`
											]
										},
										m.name
									);
								})
							]
						}),
						jsx.jsx("div", {
							className: "swm-board",
							ref: boardRef,
							onScroll: (e) => {
								const el = e.currentTarget;
								boardPinBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
							},
							children:
								visiblePosts.length === 0
									? jsx.jsx("div", { className: "swm-empty", children: jsx.jsx("p", { children: t("noPosts") }) })
									: visiblePosts.map((post) =>
											jsx.jsxs(
												"div",
												{
													className: "swm-post",
													"data-post-id": String(post.id),
													"data-kind": post.kind || "post",
													"data-done": post.isDone ? "true" : "false",
													"data-highlight": highlightPostId === post.id ? "true" : "false",
													children: [
														jsx.jsxs("div", {
															className: "swm-post-head",
															children: [
																jsx.jsx("span", { className: "swm-post-id", children: `#${post.id}` }),
																post.channel && post.channel !== "main"
																	? jsx.jsx("span", { className: "swm-badge", children: `#${post.channel}` })
																	: null,
																members.some((m) => m.name === post.author)
																	? jsx.jsx("button", {
																			type: "button",
																			className: "swm-author-btn",
																			onClick: () => openInspector(post.author),
																			children: `@${post.author}`
																		})
																	: jsx.jsx("span", { className: "swm-name", children: `@${post.author}` }),
																post.isDone ? jsx.jsx("span", { className: "swm-done-pill", children: "DONE" }) : null,
																...(post.mentions ?? []).map((m) =>
																	jsx.jsx(
																		"button",
																		{
																			type: "button",
																			className: "swm-mention-pill",
																			onClick: () => {
																				if (members.some((x) => x.name === m)) openInspector(m);
																			},
																			children: `@${m}`
																		},
																		m
																	)
																),
																...(post.channelMentions ?? []).map((c) =>
																	jsx.jsx(
																		"button",
																		{
																			type: "button",
																			className: "swm-mention-pill",
																			onClick: () => setFilterChannel(c),
																			children: `@#${c}`
																		},
																		`ch-${c}`
																	)
																),
																jsx.jsx("span", { className: "swm-post-time", children: shortTime(post.timestamp) })
															]
														}),
														jsx.jsx("pre", { className: "swm-post-body", children: renderLinkedBody(post.body) })
													]
												},
												post.id
											)
										)
						}),
						jsx.jsxs("div", {
							className: "swm-composer",
							children: [
								jsx.jsxs("div", {
									className: "swm-mention-bar",
									children: [
										jsx.jsx("button", {
											type: "button",
											className: "swm-chip",
											onClick: () => insertMention("all"),
											children: "@all"
										}),
										members
											.filter((m) => m.status !== "killed")
											.map((m) =>
												jsx.jsx(
													"button",
													{
														type: "button",
														className: "swm-chip",
														onClick: () => insertMention(m.name),
														children: `@${m.name}`
													},
													`ins-${m.name}`
												)
											)
									]
								}),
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
											: postNotice
												? postNotice.woken.length > 0
													? jsx.jsx("span", {
															className: "swm-ok-notice",
															children: t("postedWoken", {
																id: postNotice.postId,
																woken: postNotice.woken.map((w) => `@${w}`).join(", ")
															})
														})
													: jsx.jsxs("span", {
															className: "swm-warn-notice",
															children: [
																t("postedNoWake", { id: postNotice.postId }),
																jsx.jsx("button", {
																	type: "button",
																	className: "swm-btn swm-btn-sm",
																	disabled: busy,
																	onClick: () => {
																		void handlePost(`@coordinator See #${postNotice.postId}`);
																	},
																	children: t("pingCoordinator")
																})
															]
														})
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
			};

			return jsx.jsxs("div", {
				className: "swm-root",
				children: [
					// ── Top Header ──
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
									jsx.jsxs("div", {
										className: "swm-sub",
										children: [
											jsx.jsx("span", {
												className: workingMembers.length > 0 ? "swm-sub-live" : "",
												children: `${workingMembers.length}/${aliveCount} ${t("active")}`
											}),
											jsx.jsx("span", { children: "·" }),
											jsx.jsx("span", { children: t("postsCount", { n: posts.length }) }),
											totalTokens > 0 ? jsx.jsx("span", { children: `· ${formatTokens(totalTokens)}` }) : null
										]
									})
								]
							}),
							jsx.jsxs("div", {
								className: "swm-head-actions",
								children: [
									swarm.active
										? jsx.jsx("button", {
												type: "button",
												className: "swm-btn swm-btn-sm",
												disabled: busy,
												onClick: () => { void handleStop(false); },
												children: t("stop")
											})
										: null,
									jsx.jsx("button", {
										type: "button",
										className: "swm-btn swm-btn-sm swm-btn-danger",
										disabled: busy,
										onClick: () => { void handleStop(true); },
										children: confirmClear ? t("confirmClear") : t("clear")
									})
								]
							})
						]
					}),

					// ── Compact Restart Bar when Swarm is Stopped/Cleared (so user is never locked out) ──
					!swarm.active && (!viewingMember || viewingMember === "coordinator")
						? jsx.jsxs("div", {
								className: "swm-restart-bar",
								children: [
									jsx.jsx("input", {
										type: "text",
										className: "swm-restart-input",
										value: goalDraft,
										disabled: busy,
										placeholder: t("restartPlaceholder"),
										onChange: (e) => setGoalDraft(e.target.value),
										onKeyDown: (e) => {
											if (e.key === "Enter") {
												e.preventDefault();
												void handleStart();
											}
										}
									}),
									jsx.jsx("button", {
										type: "button",
										className: "swm-btn swm-btn-sm swm-btn-primary",
										disabled: busy || !goalDraft.trim(),
										onClick: () => { void handleStart(); },
										children: busy ? t("starting") : t("startBtn")
									})
								]
							})
						: null,

					// ── 3-Tab Navigation (Overview / Live Trace / Board) ──
					jsx.jsxs("div", {
						className: "swm-nav",
						children: [
							jsx.jsxs("button", {
								type: "button",
								className: "swm-nav-tab",
								"data-active": activeTab === "overview" ? "true" : "false",
								onClick: () => setActiveTab("overview"),
								children: [
									t("tabOverview"),
									jsx.jsx("span", {
										className: "swm-nav-badge",
										"data-live": workingMembers.length > 0 ? "true" : "false",
										children: `${workingMembers.length}/${aliveCount}`
									})
								]
							}),
							jsx.jsxs("button", {
								type: "button",
								className: "swm-nav-tab",
								"data-active": activeTab === "live" ? "true" : "false",
								onClick: () => setActiveTab("live"),
								children: [
									t("tabLive"),
									workingMembers.length > 0
										? jsx.jsx("span", { className: "swm-dot", "data-phase": "thinking", style: { width: 6, height: 6 } })
										: null
								]
							}),
							jsx.jsxs("button", {
								type: "button",
								className: "swm-nav-tab",
								"data-active": activeTab === "board" ? "true" : "false",
								onClick: () => setActiveTab("board"),
								children: [
									t("tabBoard"),
									jsx.jsx("span", { className: "swm-nav-badge", children: posts.length })
								]
							})
						]
					}),

					// ── Active Tab View ──
					activeTab === "overview" ? renderOverview() : activeTab === "live" ? renderInspector() : renderBoard(),

					// ── Screenshot Lightbox (rendered in document portal when available to escape docked pane z-index) ──
					lightbox
						? (() => {
								const node = jsx.jsxs("div", {
									className: "swm-lightbox",
									onClick: () => setLightbox(null),
									children: [
										jsx.jsx("img", { src: lightbox.src, alt: lightbox.caption }),
										jsx.jsx("div", { className: "swm-lightbox-cap", children: lightbox.caption })
									]
								});
								return DocumentPortal ? jsx.jsx(DocumentPortal, { children: node }) : node;
							})()
						: null
				]
			});
		}

		// ── Cordis Client Entry ──
		const inject = ["slots", "locale", "sidebarRightTabs"];

		function apply(ctx) {
			const t = ctx.locale.bind(NS);
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-plugin-swarm: locale");

			// Inject & clean up panel CSS via ctx.effect (prevents stale CSS across HMR/plugin reloads).
			ctx.effect(() => {
				if (typeof document === "undefined") return undefined;
				const existing = document.querySelector('style[data-plugin-css="' + CSS_ID + '"]');
				if (existing) existing.remove();
				const tag = document.createElement("style");
				tag.dataset.plugin = PLUGIN_ID;
				tag.dataset.pluginCss = CSS_ID;
				tag.textContent = PANEL_CSS;
				document.head.appendChild(tag);
				return () => {
					try { tag.remove(); } catch {}
				};
			}, "dsh-plugin-swarm: styles");

			// Optional native `sidebarRight` integration: opens Swarm tab on activation & opens native subagent chats!
			let sidebarRightSvc = null;
			const openSwarmTabSafe = (sessionId) => {
				if (!sidebarRightSvc) return;
				try {
					const mountedSid = sidebarRightSvc.mounted?.getSnapshot?.();
					if (mountedSid && sessionId && mountedSid === sessionId && typeof sidebarRightSvc.openTab === "function") {
						sidebarRightSvc.openTab(TAB_KIND);
					} else if (typeof sidebarRightSvc.openTabIn === "function" && sessionId) {
						sidebarRightSvc.openTabIn(sessionId, TAB_KIND);
					} else if ((!mountedSid || !sessionId || mountedSid === sessionId) && typeof sidebarRightSvc.openTab === "function") {
						sidebarRightSvc.openTab(TAB_KIND);
					}
				} catch {}
			};

			ctx.effect(() => {
				onSwarmActivated = (sid) => openSwarmTabSafe(sid);
				return () => {
					onSwarmActivated = null;
				};
			}, "dsh-plugin-swarm: auto-open on activation");

			if (typeof ctx.inject === "function") {
				ctx.inject(["sidebarRight"], (srCtx) => {
					sidebarRightSvc = srCtx.sidebarRight;
					srCtx.effect(() => () => {
						if (sidebarRightSvc === srCtx.sidebarRight) sidebarRightSvc = null;
					}, "dsh-plugin-swarm: sidebarRight ref");
				});

				// Optional top-bar Session Panel / Island integration: shows live running Swarm workers even when sidebar is closed!
				ctx.inject(["sessionPanelActivities"], (spCtx) => {
					spCtx.effect(
						() =>
							spCtx.sessionPanelActivities.register({
								id: "swarm-workers",
								order: 190,
								showOnIsland: true,
								title: () => t("islandTitle"),
								observe: (sessionId) => {
									const hub = getSessionHub(sessionId);
									/** Cache per-member action objects so Session Panel's `left.onClick === right.onClick` dedup stays stable. */
									const actionCache = new Map();
									const getMemberAction = (memberName) => {
										let act = actionCache.get(memberName);
										if (!act) {
											act = {
												kind: "goto",
												onClick: () => {
													openSwarmTabSafe(sessionId);
													requestInspectMember(sessionId, memberName);
												}
											};
											actionCache.set(memberName, act);
										}
										return act;
									};
									const compute = () => {
										const sw = hub.swarm;
										if (!sw || !sw.active || !Array.isArray(sw.members)) return [];
										return sw.members
											.filter((m) => m.name !== "coordinator" && m.status !== "killed")
											.map((m) => {
												const lv = hub.liveByMember?.[m.name] ?? m.live;
												const phase = resolveVisualPhase(m, lv);
												const isRunning = phase === "thinking" || phase === "responding" || phase === "tool";
												const status =
													isRunning ? "running" : phase === "error" ? "failed" : phase === "done" ? "done" : "waiting";
												const sub =
													phase === "tool" && lv?.activeTools?.[0]?.name
														? `${t("phaseTool")}: ${lv.activeTools[0].name}`
														: phase === "thinking"
															? t("phaseThinking")
															: phase === "responding"
																? t("phaseResponding")
																: phase === "done"
																	? t("phaseDone")
																	: phase === "error"
																		? t("phaseError")
																		: t("phaseIdle");
												const speedStr = formatSpeed(lv?.speed);
												const statusWithSpeed = speedStr ? `${sub} · ${speedStr}` : sub;
												const parsedAt = Date.parse(m.lastActiveAt || m.createdAt || "");
												const time = Number.isFinite(lv?.turnStartedAt)
													? lv.turnStartedAt
													: Number.isFinite(parsedAt)
														? parsedAt
														: null;
												return {
													id: `swarm:${m.name}`,
													status,
													text: `@${m.name} · ${sub}`,
													time,
													action: getMemberAction(m.name),
													details: {
														title: `@${m.name}`,
														statusText: statusWithSpeed,
														description: [
															lv?.thinkingPreview || lv?.lastAction || m.brief || ""
														].filter(Boolean),
														usage:
															lv?.tokens?.total > 0
																? { tokens: lv.tokens.total, durationMs: lv.totalActiveMs || undefined }
																: undefined
													}
												};
											});
									};
									let cached = compute();
									return {
										getSnapshot: () => cached,
										subscribe: (listener) => {
											const refresh = () => {
												cached = compute();
												listener();
											};
											const unsubHub = hub.subscribe(refresh);
											const unsubLocale =
												typeof ctx.locale?.subscribe === "function" ? ctx.locale.subscribe(refresh) : null;
											cached = compute();
											return () => {
												unsubHub();
												try { unsubLocale?.(); } catch {}
											};
										}
									};
								}
							}),
						"dsh-plugin-swarm: session panel activity"
					);
				});

				// Register our Swarm glyph in the Session Island icon slot.
				ctx.effect(
					() =>
						ctx.slots.inject("conversation.session.panel.activity.icon", () =>
							ctx.slots.register(
								{
									name: "conversation.session.panel.activity.icon",
									key: "swarm-workers"
								},
								() => jsx.jsx(SwarmGlyph, { size: 16 })
							)
						),
					"dsh-plugin-swarm: session island icon"
				);
			}

			const canOpenNativeChat = () => {
				if (!sidebarRightSvc?.openResource) return false;
				if (typeof ctx.sidebarRightTabs?.get === "function") {
					return Boolean(ctx.sidebarRightTabs.get("subagentchat"));
				}
				return true;
			};

			const openNativeChat = (parentSessionId, workerSessionId) => {
				if (!sidebarRightSvc?.openResource || !parentSessionId || !workerSessionId) return;
				const q = new URLSearchParams({ parent: parentSessionId, mode: "continuable" });
				const addr = `dsh-resource://subagentchat/session/${encodeURIComponent(workerSessionId)}?${q}`;
				sidebarRightSvc.openResource(addr, { kind: "subagentchat", preferNewPane: true });
			};

			ctx.effect(
				() =>
					ctx.sidebarRightTabs.register({
						id: PLUGIN_ID,
						kind: TAB_KIND,
						priority: "extension",
						title: () => t("tabTitle"),
						guide: [
							{
								id: "board",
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
								inject: () => ({ openNativeChat, canOpenNativeChat })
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
			ctx.effect(
				() =>
					ctx.slots.inject("conversation.input.left", () =>
						ctx.slots.register(
							{
								name: "conversation.input.left",
								id: PLUGIN_ID,
								locale: NS,
								inject: () => ({ openSwarmTab: openSwarmTabSafe })
							},
							SwarmComposerToggle
						)
					),
				"dsh-plugin-swarm: composer toolbar toggle"
			);
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
