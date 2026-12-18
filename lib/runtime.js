// @ts-check
/**
 * Swarm runtime engine for DeepSeek Harness (dsh):
 * - Spawns & cold-resumes named workers via `ctx.agents.create` / `ctx.agents.resume`
 * - Registers workers in native DSH `subagent/catalog` so native sidebar chat works out of the box
 * - Isolates worker workspaces (`inherit` / `share` git worktree / `branch` git clone)
 * - Supports `fork` from coordinator or any other worker's completed-turn prefix
 * - Live model switching via DSH 0.2.2+'s `agent.model.select()`
 * - Real-time streaming telemetry (thinking, text, tool calls, tokens, elapsed time) via `SwarmTelemetry`
 * - Public message board + channels (`#main`, `#area`) + `@mention` / `@#channel` zero-token sleep/wakeup
 * - Overview Plan (`swarm_pane`) & Screenshot timeline tracking
 * - Auto-relay safety net + automatic model fallback on balance/quota/rate-limit errors
 * - Smart stall monitor matching Antigravity's `swarm_monitor` semantics
 */

import { randomUUID } from "node:crypto";
import {
	appendDelegatedPolicyOverrides,
	appendSubagentCatalogEntry,
	applyChildComposition,
	boundSummary,
	captureDelegatedPolicyOverrides,
	finalAssistantOutput,
	formatModelRoute,
	makeSubagentDescriptor,
	makeUserMessage,
	parentAgentOptionsForDelegation,
	resolveChildAgentOptions,
	resolveChildDepth,
	selectAgentModel
} from "./dsh-compat.js";
import {
	assertValidChannelName,
	assertValidWorkerName,
	extractChannelMentions,
	extractMentions
} from "./state.js";
import { SwarmTelemetry } from "./telemetry.js";
import { cleanupWorkspace, provisionWorkspace } from "./workspace.js";

/** Match quota / balance / rate-limit / overload errors eligible for automatic model fallback. */
export function isFallbackEligibleError(error) {
	const msg = error instanceof Error ? error.message : String(error ?? "");
	const code = typeof error?.code === "string" ? error.code.toUpperCase() : "";
	if (["RATE_LIMIT", "PAYMENT_REQUIRED", "QUOTA_EXCEEDED", "INSUFFICIENT_BALANCE", "OVERLOADED"].includes(code)) {
		return true;
	}
	return /insufficient\s+balance|quota|rate[\s_-]*limit|\b402\b|\b429\b|billing|credit|overloaded|exhausted/i.test(msg);
}

/** Slice a live agent's session log up to its last completed turn (for `fork`). */
function completedTurnPrefix(agent) {
	if (!agent?.session?.snapshotEvents) return [];
	const events = agent.session.snapshotEvents();
	const lastEnd = events.findLast((e) => e.type === "turn/end");
	if (!lastEnd) return [];
	return events.slice(0, lastEnd.seq + 1);
}

/** Extract plain text from ContentBlock[]. */
function blocksToText(blocks) {
	if (!Array.isArray(blocks)) return "";
	return blocks
		.filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

/** Build the system prompt section injected into every spawned swarm worker. */
function buildWorkerSystemPrompt({ swarm, member }) {
	const wsLine =
		member.workspaceMode === "inherit"
			? `Workspace: shared with ${member.addedBy} (${member.workspacePath || "inherited cwd"}). Avoid conflicting edits with other workers.`
			: `Workspace: isolated ${member.workspaceMode === "share" ? "git worktree" : "git clone"} at "${member.workspacePath}" on branch "${member.branchName}". Commit your changes on this branch so @${member.addedBy} / @coordinator can review or merge them before killing you.`;

	const chList = Array.isArray(member.channels) && member.channels.length > 0 ? member.channels : ["main"];
	const defaultCh = chList.find((c) => c !== "main") ?? "main";

	return [
		`# Swarm Worker Identity`,
		`You are worker **${member.name}** in an active multi-agent swarm ("${swarm.title}").`,
		`- Your roster name: \`${member.name}\``,
		`- You were added by: \`${member.addedBy}\``,
		`- Channels: ${chList.map((c) => `#${c}`).join(", ")} (default post channel: #${defaultCh})`,
		`- ${wsLine}`,
		``,
		`## Shared Message Board Protocol`,
		`- All teammates coordinate through the public message board using \`swarm_board\`.`,
		`- When your deliverable is finished, post with \`[done]\` right after the \`@mention\`: e.g. \`swarm_board({ action: "post", message: "@${member.addedBy} [done] <concise summary of files changed, branch/commit, and verification results>" })\`.`,
		`- For interim blockers or peer handoffs, mention only the exact teammate(s) who act next (\`@name\`). Unmentioned teammates sleep at zero token cost.`,
		`- Refer to earlier board posts by \`#id\` rather than copy-pasting long outputs.`,
		`- If you capture UI/visual verification screenshots, flag each on its own line of your board post as: \`Screenshot: <absolute path> | <what changed, <=10 words>\`.`,
		`- NEVER poll or busy-wait in a loop. Once you post your update or hand off work, end your turn and sleep until mentioned again.`,
		`- You may call \`swarm({ action: "status" })\`, or \`swarm({ action: "add", ... })\` to spawn helpers for your own sub-tasks (omit \`model\` to inherit the active model; you may only \`kill\` or \`model\` helpers you added).`
	].join("\n");
}

/** Format a board post delivered into a member's inbox with role-aware guidance. */
function formatBoardDelivery(post, recipientName, recipientMember) {
	const chTag = post.channel && post.channel !== "main" ? ` in #${post.channel}` : "";
	const mentionsList = [
		...(post.mentions ?? []).map((m) => `@${m}`),
		...(post.channelMentions ?? []).map((c) => `@#${c}`)
	];
	let guidance;
	if (recipientName === "coordinator") {
		if (post.author === "monitor" || post.author === "system") {
			guidance =
				'(You are @coordinator. Do NOT reply to @monitor/@system on the board. Act on the issue directly — inspect `swarm({ action: "status" })`, reassign, switch a failing model, or wrap up with `[done]` — or update the user in chat.)';
		} else if (post.author === "user") {
			guidance =
				'(You are @coordinator. Delegate work to workers on the board with `@name`, or answer the user directly in chat.)';
		} else {
			guidance =
				'(You are @coordinator. Do NOT `@mention` a finished worker just to say thanks/received — `@mention` wakes it and burns tokens. Only `@mention` a worker to assign new work; otherwise synthesize/report directly to the user in chat, and post a closing `[done]` with no `@mention` once the whole goal is complete.)';
		}
	} else {
		const reportTarget = recipientMember?.addedBy || "coordinator";
		if (post.author === "monitor" || post.author === "system") {
			guidance = `(You are @${recipientName}. Do NOT reply to @monitor/@system. Report your status or completion to @${reportTarget} via swarm_board({ action: "post", message: "@${reportTarget} ..." }) — prefix final completion posts with [done].)`;
		} else {
			guidance = `(You are @${recipientName}. Reply on the shared board with swarm_board({ action: "post", message: "@${post.author} ..." }) when done — put [done] right after the @mention on final completion posts.)`;
		}
	}
	return [
		`[Swarm Board #${post.id}${chTag}] from @${post.author} (mentioned: ${mentionsList.join(", ") || "none"})`,
		``,
		post.body,
		``,
		guidance
	].join("\n");
}

export class SwarmRuntime {
	/**
	 * @param {import("@deepseek-ai/cordis").Context} ctx
	 * @param {import("./state.js").SwarmStore} store
	 * @param {SwarmTelemetry} [telemetry]
	 */
	constructor(ctx, store, telemetry = new SwarmTelemetry(ctx)) {
		this.ctx = ctx;
		this.store = store;
		this.telemetry = telemetry;
		this.store.setTelemetry(telemetry);

		/** Dedicated Cordis fiber owning all spawned worker AgentHandles. */
		this.ownerScope = ctx.plugin({
			name: "swarm-worker-owner",
			inject: ["agents"],
			apply() {}
		});
		this.ownerCtx = this.ownerScope.ctx;

		/** @type {Map<string, { handle: any, turnStartSeq: number, postedInTurn: boolean, lastAutoRelayedSeq: number, disposeTelemetry: () => void }>} */
		this.liveWorkers = new Map();

		/** @type {Map<string, { disposers: Array<() => void> }>} rootSessionId -> coordinator bindings */
		this.coordinatorBindings = new Map();

		/** @type {Map<string, { postId: number, count: number, repingedMembers: Set<string> }>} */
		this.monitorState = new Map();
		this.monitorRunning = false;

		/** @type {Map<string, Set<string>>} rootSessionId -> in-flight reserved worker names */
		this.reservedNames = new Map();

		/** @type {Map<string, Set<string>>} parentSessionId -> reserved subagent/catalog slugs */
		this.reservedCatalogNames = new Map();

		/** @type {Map<string, Promise<any>>} sessionId -> per-session lifecycle lock tail */
		this.sessionLocks = new Map();

		/** @type {Set<string>} sessionIds armed via the Composer toolbar Swarm toggle for the next prompt */
		this.armedSessions = new Set();

		/** @type {Set<(sessionId: string, armed: boolean) => void>} listeners notified when armed state changes */
		this.armListeners = new Set();

		/** @type {Map<string, { kind: string, goal: string, hasAttachments?: boolean }>} pending `/swarm` intents captured at inbox/claimed before systemPrompt.assemble */
		this.pendingIntents = new Map();

		/** @type {Map<string, number>} rootSessionId -> monotonic lifecycle epoch bumped on teardown/stop */
		this.rootEpochs = new Map();

		this.monitorTimer = setInterval(() => {
			void this.runMonitorTick();
		}, 30_000);
		this.monitorTimer.unref?.();

		// Clean up when coordinator or worker agents leave the registry.
		this.disposers = [
			ctx.on("agent/disposed", ({ agent }) => {
				if (!agent?.id) return;
				this.pendingIntents.delete(agent.id);
				this.reservedCatalogNames.delete(agent.id);
				this.monitorState.delete(agent.id);
				if (this.armedSessions.has(agent.id)) {
					this.setSessionArmed(agent.id, false);
				}
				if (this.coordinatorBindings.has(agent.id)) {
					this._bumpRootEpoch(agent.id);
					this.unbindCoordinator(agent.id);
					const swarm = this.store.loadIfExists(agent.id);
					if (swarm?.members?.coordinator && swarm.members.coordinator.status === "working") {
						this.store.updateMember(swarm, "coordinator", { status: "waiting" });
					}
					void this.disposeAllWorkersForRoot(agent.id);
				}
				const resolved = this.store.resolveBySessionId(agent.id);
				if (resolved && resolved.memberName !== "coordinator") {
					const live = this.liveWorkers.get(agent.id);
					live?.disposeTelemetry?.();
					this.liveWorkers.delete(agent.id);
					const rec = resolved.swarm.members[resolved.memberName];
					if (rec && rec.status !== "killed") {
						this.telemetry.markTerminal(agent.id, "stopped");
						this.store.updateMember(resolved.swarm, resolved.memberName, { status: "stopped" });
					}
				}
			})
		];
	}

	/** Current monotonic epoch for a root swarm (bumped whenever coordinator disposes or swarm stops). */
	_rootEpoch(rootSessionId) {
		return this.rootEpochs.get(rootSessionId) ?? 0;
	}

	/** Bump the lifecycle epoch for a root swarm so in-flight spawns/resumes abort cleanly. */
	_bumpRootEpoch(rootSessionId) {
		const next = (this.rootEpochs.get(rootSessionId) ?? 0) + 1;
		this.rootEpochs.set(rootSessionId, next);
		return next;
	}

	/** Resolve the current working directory of an agent via DSH's `workingDirectory` service (falling back to header.cwd). */
	resolveAgentCwd(agent) {
		try {
			const wd = this.ctx.get("workingDirectory");
			const liveCwd = typeof wd?.get === "function" && agent?.session ? wd.get(agent.session) : "";
			if (typeof liveCwd === "string" && liveCwd.trim()) return liveCwd.trim();
		} catch {}
		return agent?.session?.header?.cwd ?? "";
	}

	/** Serialize lifecycle operations (cold-resume / kill / dispose / fallback) per worker sessionId. */
	_withSessionLock(sessionId, fn) {
		const prev = this.sessionLocks.get(sessionId) ?? Promise.resolve();
		const run = prev.catch(() => void 0).then(fn);
		const cleanup = () => {
			if (this.sessionLocks.get(sessionId) === tail) {
				this.sessionLocks.delete(sessionId);
			}
		};
		// Swallow rejection on the lock tail itself so rejected lifecycle calls never cause UnhandledPromiseRejection.
		const tail = run.then(cleanup, cleanup);
		this.sessionLocks.set(sessionId, tail);
		return run;
	}

	/** Get or create the in-flight catalog slug reservation set for a parent session. */
	_catalogReservedSet(parentSessionId) {
		let set = this.reservedCatalogNames.get(parentSessionId);
		if (!set) {
			set = new Set();
			this.reservedCatalogNames.set(parentSessionId, set);
		}
		return set;
	}

	/** Tear down the entire runtime (called on Cordis plugin unload). */
	async dispose() {
		clearInterval(this.monitorTimer);
		for (const d of this.disposers) {
			try {
				d();
			} catch {}
		}
		for (const rootId of [...this.coordinatorBindings.keys()]) {
			this._bumpRootEpoch(rootId);
			this.unbindCoordinator(rootId);
		}
		const entries = [...this.liveWorkers.values()];
		this.liveWorkers.clear();
		for (const e of entries) {
			try {
				e.disposeTelemetry?.();
			} catch {}
		}
		await Promise.allSettled(entries.map((w) => w.handle?.dispose?.()));
		this.armedSessions.clear();
		this.armListeners.clear();
		this.pendingIntents.clear();
		this.reservedNames.clear();
		this.reservedCatalogNames.clear();
		this.monitorState.clear();
		this.rootEpochs.clear();
		this.telemetry.dispose();
		try {
			await this.ownerScope.dispose();
		} catch {}
	}

	/** Bind live status, model sync, and real-time streaming telemetry onto a live coordinator agent. */
	bindCoordinator(coordinatorAgent, swarm) {
		if (!coordinatorAgent?.id) return;
		if (this.coordinatorBindings.has(coordinatorAgent.id)) return;

		const disposers = [];
		disposers.push(this.telemetry.observeAgent(swarm, "coordinator", coordinatorAgent));

		disposers.push(
			coordinatorAgent.ctx.on("agent/status", ({ status }) => {
				const mapped = status === "running" ? "working" : "waiting";
				const currentRoute = parentAgentOptionsForDelegation(coordinatorAgent);
				this.store.updateMember(swarm, "coordinator", {
					status: mapped,
					...(currentRoute.provider ? { provider: currentRoute.provider } : {}),
					...(currentRoute.model ? { model: currentRoute.model } : {}),
					lastActiveAt: new Date().toISOString()
				});
			})
		);

		// Keep coordinator's displayed model route synced when the user switches models in the chat UI.
		disposers.push(
			coordinatorAgent.ctx.on("session/event", (session, event) => {
				if (session?.id && session.id !== coordinatorAgent.id) return;
				if (event?.type === "model/selection" && event.data?.provider && event.data?.model) {
					this.store.updateMember(swarm, "coordinator", {
						provider: event.data.provider,
						model: event.data.model,
						reasoningEffort: event.data.reasoningEffort ? String(event.data.reasoningEffort) : ""
					});
				}
			})
		);

		this.coordinatorBindings.set(coordinatorAgent.id, { disposers });

		// Sync live coordinator status & model route immediately on attach (prevents stale "working" after restart).
		const liveStatus = coordinatorAgent.status === "running" ? "working" : "waiting";
		const liveRoute = parentAgentOptionsForDelegation(coordinatorAgent);
		const coordRec = swarm.members?.coordinator;
		if (
			coordRec &&
			(coordRec.status !== liveStatus ||
				(liveRoute.provider && coordRec.provider !== liveRoute.provider) ||
				(liveRoute.model && coordRec.model !== liveRoute.model))
		) {
			this.store.updateMember(swarm, "coordinator", {
				status: liveStatus,
				...(liveRoute.provider ? { provider: liveRoute.provider } : {}),
				...(liveRoute.model ? { model: liveRoute.model } : {})
			});
		}
	}

	unbindCoordinator(rootSessionId) {
		const binding = this.coordinatorBindings.get(rootSessionId);
		if (!binding) return;
		this.coordinatorBindings.delete(rootSessionId);
		for (const d of binding.disposers) {
			try {
				d();
			} catch {}
		}
	}

	/** Subscribe to composer-armed state changes across sessions. */
	subscribeArmed(listener) {
		this.armListeners.add(listener);
		return () => {
			this.armListeners.delete(listener);
		};
	}

	/** Check whether a session is armed to activate Swarm on its next user message. */
	isSessionArmed(sessionId) {
		return Boolean(sessionId && this.armedSessions.has(sessionId));
	}

	/** Record pending `/swarm` intent captured at `agent/inbox/claimed` (before `systemPrompt.assemble`). */
	setPendingIntent(sessionId, intent) {
		if (!sessionId || !intent) return;
		this.pendingIntents.set(sessionId, intent);
	}

	/** Read pending `/swarm` intent for a session (used by `registerCoordinatorPrompt`). */
	getPendingIntent(sessionId) {
		return sessionId ? (this.pendingIntents.get(sessionId) ?? null) : null;
	}

	/** Clear pending `/swarm` intent once `agent/pre-step` settles. */
	clearPendingIntent(sessionId) {
		if (sessionId) this.pendingIntents.delete(sessionId);
	}

	/** Arm or disarm a session from the Composer toolbar Swarm toggle (LRU capped at 256). */
	setSessionArmed(sessionId, armed) {
		if (!sessionId) return false;
		const next = Boolean(armed);
		const had = this.armedSessions.has(sessionId);
		if (next) {
			this.armedSessions.delete(sessionId);
			this.armedSessions.add(sessionId);
			if (this.armedSessions.size > 256) {
				const oldest = this.armedSessions.values().next().value;
				if (oldest !== undefined) this.armedSessions.delete(oldest);
			}
		} else {
			this.armedSessions.delete(sessionId);
		}
		if (had !== next) {
			for (const fn of this.armListeners) {
				try {
					fn(sessionId, next);
				} catch {}
			}
		}
		return next;
	}

	/** Atomically consume an armed flag (returns true if it was armed). */
	consumeArmed(sessionId) {
		if (!this.isSessionArmed(sessionId)) return false;
		this.setSessionArmed(sessionId, false);
		return true;
	}

	/** Activate (or re-activate) swarm mode on a root coordinator session. */
	activateSwarm(coordinatorAgent, { goal = "", title = "" } = {}) {
		const opts = parentAgentOptionsForDelegation(coordinatorAgent);
		const cwd = this.resolveAgentCwd(coordinatorAgent);
		this.monitorState.delete(coordinatorAgent.id);
		this.setSessionArmed(coordinatorAgent.id, false);
		const swarm = this.store.ensureSwarm(coordinatorAgent.id, {
			goal,
			title: String(title ?? "").trim(),
			provider: opts.provider ?? "",
			model: opts.model ?? "",
			reasoningEffort: opts.reasoningEffort ? String(opts.reasoningEffort) : "",
			workspacePath: cwd
		});
		this.bindCoordinator(coordinatorAgent, swarm);
		return swarm;
	}

	/** Resolve caller identity inside an active swarm, throwing if not in one. */
	requireSwarmContext(callerAgent) {
		if (!callerAgent?.id) {
			throw new Error("Swarm operations require an active calling agent.");
		}
		const resolved = this.store.resolveBySessionId(callerAgent.id);
		if (!resolved || !resolved.swarm.active) {
			throw new Error(
				"This session does not have an active swarm. Ask the user to invoke `/swarm <goal>` first before calling swarm tools."
			);
		}
		if (resolved.memberName === "coordinator") {
			this.bindCoordinator(callerAgent, resolved.swarm);
		}
		return resolved;
	}

	/** Discover available models from `ctx.llm`. */
	async listAvailableModels(all = false) {
		const llm = this.ctx.get("llm");
		if (!llm) return [];
		const providers = llm.listProviders();
		const rows = [];
		for (const p of providers) {
			let models = [];
			try {
				models = await llm.listModels(p.id);
			} catch {
				models = [];
			}
			for (const m of models) {
				rows.push({
					route: formatModelRoute(p.id, m.id),
					provider: p.id,
					providerName: p.name ?? p.id,
					model: m.id,
					displayName: m.name ?? m.id,
					description: m.description ?? ""
				});
			}
		}
		return all ? rows : rows.slice(0, 30);
	}

	/** Resolve a model string (route `provider/model`, model id, or display name) against `ctx.llm`. */
	async resolveModelSpec(spec, fallbackRoute, signal) {
		const trimmed = String(spec ?? "").trim();
		if (!trimmed) {
			return fallbackRoute;
		}

		const llm = this.ctx.get("llm");
		const catalog = await this.listAvailableModels(true);
		const lower = trimmed.toLowerCase();
		const preferredProvider = fallbackRoute?.provider?.toLowerCase() ?? "";

		const pickPreferred = (matches) => {
			if (matches.length === 0) return undefined;
			if (matches.length === 1 || !preferredProvider) return matches[0];
			return matches.find((r) => r.provider.toLowerCase() === preferredProvider) ?? matches[0];
		};

		let hit = pickPreferred(catalog.filter((r) => r.route.toLowerCase() === lower));
		if (!hit) hit = pickPreferred(catalog.filter((r) => r.model.toLowerCase() === lower));
		if (!hit) hit = pickPreferred(catalog.filter((r) => r.displayName.toLowerCase() === lower));
		if (!hit) {
			const partials = catalog.filter(
				(r) => r.route.toLowerCase().includes(lower) || r.displayName.toLowerCase().includes(lower)
			);
			const sameProvider = preferredProvider
				? partials.filter((r) => r.provider.toLowerCase() === preferredProvider)
				: [];
			if (sameProvider.length === 1) hit = sameProvider[0];
			else if (partials.length === 1) hit = partials[0];
		}

		if (hit) {
			return { provider: hit.provider, model: hit.model };
		}

		if (llm) {
			const providers = llm.listProviders().map((p) => p.id);
			const slashIdx = trimmed.indexOf("/");
			if (slashIdx > 0) {
				const maybeProvider = trimmed.slice(0, slashIdx);
				const maybeModel = trimmed.slice(slashIdx + 1);
				if (providers.includes(maybeProvider) && maybeModel) {
					await llm.resolveCallConfig({ provider: maybeProvider, model: maybeModel }, signal);
					return { provider: maybeProvider, model: maybeModel };
				}
			}
			if (fallbackRoute?.provider && providers.includes(fallbackRoute.provider)) {
				try {
					await llm.resolveCallConfig({ provider: fallbackRoute.provider, model: trimmed }, signal);
					return { provider: fallbackRoute.provider, model: trimmed };
				} catch {
					// Fall through to error below.
				}
			}
		}

		const sample = catalog
			.slice(0, 12)
			.map((r) => r.route)
			.join(", ");
		throw new Error(
			`Unknown model "${trimmed}". Call swarm({ action: "models", all: true }) to inspect available routes.` +
				(sample ? ` Examples: ${sample}` : "")
		);
	}

	/**
	 * Spawn one or more workers (`add` action).
	 * Supports single worker (`name`), homogeneous copies (`n > 1`), sharded tasks (`tasks`),
	 * `fork`, `workspace`, and `channels`.
	 */
	async addWorkers(callerAgent, params, signal) {
		const { swarm, memberName: callerName } = this.requireSwarmContext(callerAgent);
		const baseName = String(params.name ?? "").trim();
		const sharedBrief = String(params.brief ?? "").trim();
		if (!baseName) throw new Error('`name` is required for action "add".');
		if (!sharedBrief) throw new Error('`brief` is required for action "add".');

		const workspaceMode = params.workspace ?? "inherit";
		if (!["inherit", "share", "branch"].includes(workspaceMode)) {
			throw new Error(`Invalid workspace "${workspaceMode}". Expected "inherit", "share", or "branch".`);
		}

		const tasks = Array.isArray(params.tasks) && params.tasks.length > 0 ? params.tasks : null;
		const count = tasks ? tasks.length : Math.max(1, Math.trunc(Number(params.n ?? 1)));
		if (!Number.isFinite(count) || count < 1 || count > 20) {
			throw new Error("`n` must be an integer between 1 and 20.");
		}

		// Resolve channels (always includes "main"; inherits caller's channels if omitted).
		const callerChannels = swarm.members[callerName]?.channels ?? ["main"];
		const assignedChannels = new Set(["main"]);
		if (Array.isArray(params.channels) && params.channels.length > 0) {
			for (const rawCh of params.channels) {
				const ch = assertValidChannelName(rawCh);
				if (!swarm.channels?.[ch]) {
					throw new Error(`Channel "#${ch}" does not exist. Create it first with swarm({ action: "channel", op: "create", channel: "${ch}" }).`);
				}
				if (swarm.channels[ch].archived) {
					throw new Error(`Channel "#${ch}" is archived.`);
				}
				assignedChannels.add(ch);
			}
		} else {
			for (const ch of callerChannels) {
				if (ch && swarm.channels?.[ch] && !swarm.channels[ch].archived) assignedChannels.add(ch);
			}
		}
		const channelsArr = [...assignedChannels];
		const postChannel = channelsArr.find((c) => c !== "main") ?? "main";

		// Validate and synchronously reserve all target roster names before any await (prevents TOCTOU collisions).
		let reservedSet = this.reservedNames.get(swarm.rootSessionId);
		if (!reservedSet) {
			reservedSet = new Set();
			this.reservedNames.set(swarm.rootSessionId, reservedSet);
		}
		const specs = [];
		const newlyReserved = [];
		try {
			for (let i = 0; i < count; i++) {
				const workerName = count === 1 && !tasks ? baseName : `${baseName}-${i + 1}`;
				assertValidWorkerName(workerName);
				if (swarm.members[workerName]) {
					throw new Error(
						`Worker "${workerName}" already exists in this swarm (status: ${swarm.members[workerName].status}).`
					);
				}
				if (reservedSet.has(workerName)) {
					throw new Error(`Worker "${workerName}" is already being spawned concurrently.`);
				}
				reservedSet.add(workerName);
				newlyReserved.push(workerName);
				const briefText = tasks ? `${sharedBrief}\n\n### Assigned Target\n${String(tasks[i])}` : sharedBrief;
				specs.push({ workerName, briefText });
			}

			// Resolve fork seed if requested.
			let forkSeed;
			let forkSourceSessionId = "";
			if (params.fork) {
				const forkTarget = String(params.fork).trim().toLowerCase();
				const forkMember = swarm.members[forkTarget];
				if (!forkMember) {
					throw new Error(`Cannot fork from unknown member "${params.fork}".`);
				}
				const sourceAgent = this.ctx.agents.get(forkMember.sessionId);
				if (!sourceAgent) {
					throw new Error(
						`Member "${forkTarget}" is not currently loaded, so its conversation cannot be forked.`
					);
				}
				forkSeed = completedTurnPrefix(sourceAgent);
				forkSourceSessionId = sourceAgent.id;
			}

			// Resolve model route (defaults to caller's active route) and optional fallback chain.
			const callerRoute = parentAgentOptionsForDelegation(callerAgent);
			const targetRoute = await this.resolveModelSpec(params.model, callerRoute, signal);
			const fallbackRoutes = [];
			if (Array.isArray(params.fallbacks)) {
				for (const fb of params.fallbacks) {
					try {
						const resolvedFb = await this.resolveModelSpec(fb, callerRoute, signal);
						if (resolvedFb?.provider && resolvedFb?.model) {
							fallbackRoutes.push({ provider: resolvedFb.provider, model: resolvedFb.model });
						}
					} catch {
						// Ignore invalid optional fallback entries at spawn time.
					}
				}
			}

			const created = [];
			const baseCwd = this.resolveAgentCwd(callerAgent) || swarm.members.coordinator?.workspacePath || "";
			const spawnEpoch = this._rootEpoch(swarm.rootSessionId);

			for (const spec of specs) {
				if (signal?.aborted) {
					throw new Error("Worker spawn was cancelled.");
				}
				if (!swarm.active || this._rootEpoch(swarm.rootSessionId) !== spawnEpoch) {
					throw new Error("Swarm was stopped before worker spawning completed.");
				}
				const ws = await provisionWorkspace({
					mode: workspaceMode,
					baseCwd,
					rootSessionId: swarm.rootSessionId,
					workerName: spec.workerName
				});

				const workerSessionId = randomUUID();
				const now = new Date().toISOString();
				const memberRecord = {
					name: spec.workerName,
					sessionId: workerSessionId,
					addedBy: callerName,
					workspaceMode: ws.workspaceMode,
					workspacePath: ws.workspacePath,
					worktreeRoot: ws.worktreeRoot ?? "",
					workspacesBaseDir: ws.workspacesBaseDir ?? "",
					branchName: ws.branchName,
					repoRoot: ws.repoRoot,
					provider: targetRoute?.provider ?? callerRoute.provider ?? "",
					model: targetRoute?.model ?? callerRoute.model ?? "",
					reasoningEffort:
						!params.model && callerRoute.reasoningEffort ? String(callerRoute.reasoningEffort) : "",
					fallbackRoutes,
					triedRoutes: [],
					channels: channelsArr,
					status: "working",
					brief: spec.briefText,
					donePostId: null,
					doneSummary: "",
					helpers: [],
					createdAt: now,
					lastActiveAt: now,
					killedAt: null
				};

				if (signal?.aborted || !swarm.active || this._rootEpoch(swarm.rootSessionId) !== spawnEpoch) {
					await cleanupWorkspace(memberRecord);
					throw new Error(signal?.aborted ? "Worker spawn was cancelled." : "Swarm was stopped while provisioning workspace.");
				}

				let handle;
				try {
					handle = await this.materializeWorker({
						swarm,
						member: memberRecord,
						creatorAgent: callerAgent,
						seed: forkSeed,
						forkSourceSessionId,
						resume: false,
						signal
					});
				} catch (err) {
					await cleanupWorkspace(memberRecord);
					throw err;
				}

				if (signal?.aborted || !swarm.active || this._rootEpoch(swarm.rootSessionId) !== spawnEpoch) {
					const live = this.liveWorkers.get(workerSessionId);
					this.liveWorkers.delete(workerSessionId);
					live?.disposeTelemetry?.();
					this.telemetry.markTerminal(workerSessionId, "killed");
					try {
						handle?.agent?.cancel?.({ kind: "parent" }, { keepInbox: false });
					} catch {}
					try {
						await handle?.dispose?.();
					} catch {}
					await cleanupWorkspace(memberRecord);
					throw new Error(signal?.aborted ? "Worker spawn was cancelled." : "Swarm was stopped while spawning worker.");
				}

				this.store.addMember(swarm, memberRecord);

				// Post brief publicly on the shared message board with @mention of the new worker.
				const existingMentions = extractMentions(spec.briefText, [spec.workerName]);
				const publicBrief = existingMentions.includes(spec.workerName)
					? spec.briefText
					: `@${spec.workerName} ${spec.briefText}`;
				const post = this.store.appendPost(swarm, {
					author: callerName,
					body: publicBrief,
					kind: "brief",
					channel: postChannel,
					mentions: [spec.workerName]
				});

				await this.deliverPostToMember(swarm, spec.workerName, post, signal);
				created.push(memberRecord);
			}

			return created;
		} finally {
			for (const n of newlyReserved) reservedSet.delete(n);
			if (reservedSet.size === 0) this.reservedNames.delete(swarm.rootSessionId);
		}
	}

	/**
	 * Materialize a new or cold-resumed worker agent via `ctx.agents.create` / `resume`.
	 */
	async materializeWorker({ swarm, member, creatorAgent, seed, forkSourceSessionId, resume, signal }) {
		const parentAgent = creatorAgent ?? this.ctx.agents.get(swarm.rootSessionId);

		if (!parentAgent) {
			throw new Error("Cannot materialize swarm worker: coordinator agent is not live.");
		}

		const childDepth = resolveChildDepth(parentAgent, 6);
		const requestedOptions = {
			...(member.provider ? { provider: member.provider } : {}),
			...(member.model ? { model: member.model } : {}),
			...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {})
		};
		const agentOptions = resolveChildAgentOptions(parentAgent, requestedOptions, childDepth);
		const delegatedPolicies = captureDelegatedPolicyOverrides(parentAgent);

		const liveState = {
			handle: null,
			turnStartSeq: 0,
			postedInTurn: false,
			lastAutoRelayedSeq: -1,
			disposeTelemetry: () => {}
		};

		const descriptor = makeSubagentDescriptor({
			provider: "swarm",
			label: `@${member.name}`,
			...(agentOptions.provider ? { agentProvider: agentOptions.provider } : {}),
			...(agentOptions.model ? { agentModel: agentOptions.model } : {}),
			...(agentOptions.reasoningEffort ? { agentReasoningEffort: agentOptions.reasoningEffort } : {})
		});

		const setup = async (childCtx, child) => {
			if (!resume) {
				try {
					child.session.append("subagent/descriptor", descriptor);
				} catch {
					// Non-fatal if descriptor schema evolves.
				}
				appendDelegatedPolicyOverrides(child.session, delegatedPolicies);
				// Explicitly pin model selection in log so forked workers don't silently reuse fork source's old request/header model.
				if (agentOptions.provider && agentOptions.model) {
					try {
						child.session.append("model/selection", {
							provider: agentOptions.provider,
							model: agentOptions.model,
							...(agentOptions.reasoningEffort ? { reasoningEffort: agentOptions.reasoningEffort } : {})
						});
					} catch {}
				}
				// Explicitly set workingDirectory so forked workers with `share`/`branch` don't inherit parent's `workspace-root/change`.
				const wd = childCtx.get("workingDirectory");
				if (member.workspacePath && typeof wd?.set === "function") {
					try {
						await wd.set(child, member.workspacePath, signal);
					} catch {}
				}
			}
			applyChildComposition(childCtx, parentAgent);
			const childPrompt = childCtx.get("systemPrompt");
			if (childPrompt?.section) {
				childPrompt.section({
					name: "swarm:worker-role",
					order: 610,
					interpolate: false,
					text: () => buildWorkerSystemPrompt({ swarm, member })
				});
			}

			// Attach live telemetry (thinking, streaming text, tool calls, tokens, transcript).
			liveState.disposeTelemetry = this.telemetry.observeAgent(swarm, member.name, child);

			// Drive per-turn tracking & silent-turn auto-relay from turn/start & turn/end events
			// (handles back-to-back queued turns and avoids relaying cancelled/aborted/errored turns).
			childCtx.on("session/event", (session, event) => {
				if (session?.id && session.id !== child.id) return;
				const rec = swarm.members[member.name];
				if (!rec || rec.status === "killed") return;
				if (event?.type === "turn/start") {
					liveState.turnStartSeq = typeof event.seq === "number" ? event.seq : Number(child.session.seq ?? 0);
					liveState.postedInTurn = false;
					if (rec.donePostId) {
						this.store.updateMember(swarm, member.name, { donePostId: null, doneSummary: "" });
					}
				} else if (event?.type === "turn/end") {
					const reasonKind = event.data?.reason?.kind;
					if (
						!liveState.postedInTurn &&
						(reasonKind === "completed" || reasonKind === "max-tokens")
					) {
						const turnStart = liveState.turnStartSeq;
						const turnEndSeq = typeof event.seq === "number" ? event.seq : Number(child.session.seq ?? 0);
						void this.autoRelaySilentWorkerTurn(swarm, member.name, child, liveState, turnStart, turnEndSeq);
					}
				}
			});

			childCtx.on("agent/status", ({ status }) => {
				const rec = swarm.members[member.name];
				if (!rec || rec.status === "killed") return;
				if (status === "running") {
					liveState.turnStartSeq = Number(child.session.seq ?? 0);
					liveState.postedInTurn = false;
					this.store.updateMember(swarm, member.name, {
						status: "working",
						...(rec.donePostId ? { donePostId: null, doneSummary: "" } : {}),
						lastActiveAt: new Date().toISOString()
					});
				} else {
					this.store.updateMember(swarm, member.name, {
						status: "waiting",
						lastActiveAt: new Date().toISOString()
					});
					// Fallback for mock/legacy agents that never emit `turn/end`.
					if (!liveState.postedInTurn) {
						const currentSeq = Number(child.session.seq ?? 0);
						const evs = child.session.snapshotEvents?.(liveState.turnStartSeq) ?? [];
						const lastTurnEnd = [...evs].reverse().find((e) => e?.type === "turn/end");
						if (!lastTurnEnd) {
							void this.autoRelaySilentWorkerTurn(
								swarm,
								member.name,
								child,
								liveState,
								liveState.turnStartSeq,
								currentSeq
							);
						}
					}
				}
			});

			childCtx.on("agent/error", ({ error }) => {
				const rec = swarm.members[member.name];
				if (!rec || rec.status === "killed") return;
				liveState.postedInTurn = true;
				this.store.updateMember(swarm, member.name, {
					status: "waiting",
					lastActiveAt: new Date().toISOString()
				});
				void this.handleWorkerError(swarm, member.name, liveState, error);
			});
		};

		const agentPreset = parentAgent.ctx.get("agentPresets")?.composedPreset(parentAgent.ctx);
		const hasSeed = Array.isArray(seed) && seed.length > 0;
		const handle = resume
			? await this.ownerCtx.agents.resume({
					resumeSessionId: member.sessionId,
					parentAgent,
					agentOptions,
					signal,
					setup
				})
			: await this.ownerCtx.agents.create({
					sessionId: member.sessionId,
					parentAgent,
					meta: {
						...(member.workspacePath ? { cwd: member.workspacePath } : {}),
						...(agentPreset ? { agentPreset } : {}),
						parentSession: parentAgent.id,
						isSeeded: hasSeed,
						origin: "subagent",
						delegationDepth: childDepth
					},
					...(hasSeed
						? {
								seed,
								inheritedEventCount: seed.length,
								...(forkSourceSessionId
									? { parentSource: { sessionId: forkSourceSessionId, endSeq: seed.length } }
									: {})
							}
						: { inheritedEventCount: 0 }),
					agentOptions,
					signal,
					setup
				});

		// Register worker in parent's native DSH subagent/catalog so DSH's native
		// `subagentchat` sidebar tab and Session Panel can open this worker seamlessly!
		// Label matches `subagent/descriptor.label` (`@${member.name}`) per DSH v4 migration checks.
		if (!resume && handle?.agent?.session?.header) {
			appendSubagentCatalogEntry(
				parentAgent.session,
				handle.agent.session.header,
				member.name,
				`@${member.name}`,
				this._catalogReservedSet(parentAgent.id)
			);
		}

		// Ensure durable model selection matches member record when resuming after a model switch.
		if (resume && member.provider && member.model && handle?.agent) {
			selectAgentModel(handle.agent, {
				provider: member.provider,
				model: member.model,
				...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {})
			});
		}

		liveState.handle = handle;
		this.liveWorkers.set(member.sessionId, liveState);
		return handle;
	}

	/**
	 * Handle a worker runtime/LLM error: on balance/quota/rate-limit errors,
	 * automatically switch via `agent.model.select()` to the next untried fallback
	 * route (including the coordinator's active working model) and resume transparently.
	 *
	 * Awaits `liveAgent.whenIdle()` BEFORE delivering the resume message because
	 * `dsh-agent-loop` emits `agent/error` synchronously while `phase.kind === "running"` —
	 * delivering immediately would call `steer()` while errored and strand the message
	 * in `inbox["next-step"]` instead of waking a fresh turn on the fallback model.
	 */
	async handleWorkerError(swarm, workerName, liveState, error) {
		const initialRec = swarm.members[workerName];
		if (!initialRec?.sessionId) return;
		try {
			await this._withSessionLock(initialRec.sessionId, async () => {
				const rec = swarm.members[workerName];
				if (!rec || rec.status === "killed" || !swarm.active) return;
				const errMsg = error instanceof Error ? error.message : String(error ?? "unknown error");

				if (isFallbackEligibleError(error)) {
					const routeKey = (p, m) => `${p}\0${m}`;
					const currentKey = routeKey(rec.provider ?? "", rec.model ?? "");
					const tried = new Set(Array.isArray(rec.triedRoutes) ? rec.triedRoutes : []);
					tried.add(currentKey);

					const candidates = [];
					if (Array.isArray(rec.fallbackRoutes)) {
						for (const fb of rec.fallbackRoutes) {
							if (fb?.provider && fb?.model) candidates.push(fb);
						}
					}
					const coordAgent = this.ctx.agents.get(swarm.rootSessionId);
					const coordRoute = coordAgent
						? parentAgentOptionsForDelegation(coordAgent)
						: { provider: swarm.members.coordinator?.provider, model: swarm.members.coordinator?.model };
					if (coordRoute?.provider && coordRoute?.model) {
						candidates.push({ provider: coordRoute.provider, model: coordRoute.model });
					}

					const nextRoute = candidates.find((c) => !tried.has(routeKey(c.provider, c.model)));
					if (nextRoute && tried.size <= 3) {
						const oldLabel = formatModelRoute(rec.provider, rec.model);
						const newLabel = formatModelRoute(nextRoute.provider, nextRoute.model);

						const liveAgent = liveState?.handle?.agent ?? this.ctx.agents.get(rec.sessionId);
						// Wait for ReactLoopAgent.kick() to finish transitioning phase -> "idle" before followup().
						if (typeof liveAgent?.whenIdle === "function") {
							await Promise.race([
								liveAgent.whenIdle().catch(() => void 0),
								new Promise((r) => {
									const t = setTimeout(r, 2000);
									t.unref?.();
								})
							]);
						}
						if (!swarm.active || swarm.members[workerName]?.status === "killed") return;

						this.store.updateMember(swarm, workerName, {
							provider: nextRoute.provider,
							model: nextRoute.model,
							reasoningEffort: "",
							triedRoutes: [...tried]
						});
						selectAgentModel(liveAgent, {
							provider: nextRoute.provider,
							model: nextRoute.model
						});

						const post = this.store.appendPost(swarm, {
							author: "system",
							body: `@${workerName} Auto-fallback: \`${oldLabel}\` failed (${errMsg}). Switched to \`${newLabel}\` — please resume your assignment and report back to @${rec.addedBy || "coordinator"}.`,
							kind: "system",
							mentions: [workerName]
						});
						await this.deliverPostToMember(swarm, workerName, post);
						return;
					}
				}

				await this.postToBoard(
					swarm,
					"system",
					`@${rec.addedBy || "coordinator"} Worker \`@${workerName}\` encountered an error and paused: ${errMsg}`,
					{ kind: "system" }
				);
			});
		} catch {
			// Best-effort error handling.
		}
	}

	/** Auto-relay a worker's final assistant output onto the board if it forgot to call `swarm_board`. */
	async autoRelaySilentWorkerTurn(swarm, workerName, childAgent, liveState, turnStartSeq, turnEndSeq) {
		try {
			const rec = swarm.members[workerName];
			if (!rec || rec.status === "killed" || !swarm.active) return;
			const startSeq = Number(turnStartSeq ?? liveState.turnStartSeq ?? 0);
			const endSeq = Number(turnEndSeq ?? childAgent.session.seq ?? 0);
			if (endSeq <= startSeq || endSeq <= liveState.lastAutoRelayedSeq) return;
			liveState.lastAutoRelayedSeq = endSeq;

			const events = childAgent.session.snapshotEvents(startSeq, endSeq + 1);
			const finalBlocks = finalAssistantOutput(events);
			const text = blocksToText(finalBlocks);
			if (!text) return;

			const mentions = extractMentions(text, Object.keys(swarm.members));
			const replyTarget = rec.addedBy || "coordinator";
			const body = mentions.length > 0 ? text : `@${replyTarget} ${text}`;
			const postCh = (rec.channels ?? ["main"]).find((c) => c !== "main") ?? "main";

			await this.postToBoard(swarm, workerName, body, {
				kind: "post",
				channel: postCh,
				isAutoRelay: true
			});
		} catch {
			// Best-effort safety net.
		}
	}

	/** Ensure a target member has a live Agent (cold-resuming stopped workers on demand, single-flight per session). */
	async ensureMemberLive(swarm, memberName, signal) {
		if (!swarm.active) {
			throw new Error("Swarm is no longer active.");
		}
		const member = swarm.members[memberName];
		if (!member) throw new Error(`Unknown swarm member "${memberName}".`);
		if (member.status === "killed") {
			throw new Error(`Worker "${memberName}" has been killed permanently and cannot be revived.`);
		}

		if (memberName === "coordinator") {
			const existing = this.ctx.agents.get(member.sessionId);
			if (existing) return existing;
			throw new Error("Coordinator agent is not currently live in this process.");
		}

		const liveEntry = this.liveWorkers.get(member.sessionId);
		const existing = this.ctx.agents.get(member.sessionId);
		if (existing && liveEntry) return existing;

		const resumeEpoch = this._rootEpoch(swarm.rootSessionId);
		return this._withSessionLock(member.sessionId, async () => {
			const cur = swarm.members[memberName];
			if (!cur || cur.status === "killed" || !swarm.active || this._rootEpoch(swarm.rootSessionId) !== resumeEpoch) {
				throw new Error(`Worker "${memberName}" has been killed or swarm is inactive.`);
			}
			const alreadyLive = this.ctx.agents.get(cur.sessionId);
			if (alreadyLive && this.liveWorkers.has(cur.sessionId)) return alreadyLive;

			const handle = await this.materializeWorker({
				swarm,
				member: cur,
				creatorAgent: this.ctx.agents.get(swarm.rootSessionId),
				resume: true,
				signal
			});

			// Re-check kill/stop/epoch state in case killWorker/disposeAll ran during cold-resume.
			if (!swarm.active || cur.status === "killed" || this._rootEpoch(swarm.rootSessionId) !== resumeEpoch) {
				const live = this.liveWorkers.get(cur.sessionId);
				this.liveWorkers.delete(cur.sessionId);
				live?.disposeTelemetry?.();
				this.telemetry.markTerminal(cur.sessionId, "killed");
				try {
					handle?.agent?.cancel?.({ kind: "parent" }, { keepInbox: false });
				} catch {}
				try {
					await handle?.dispose?.();
				} catch {}
				throw new Error(`Worker "${memberName}" was killed during cold-resume.`);
			}

			this.store.updateMember(swarm, memberName, {
				status: "waiting",
				lastActiveAt: new Date().toISOString()
			});
			return handle.agent;
		});
	}

	/** Deliver one board post to a specific member's inbox (steer if working, followup if waiting). */
	async deliverPostToMember(swarm, memberName, post, signal) {
		if (!swarm.active) return false;
		const member = swarm.members[memberName];
		if (!member || member.status === "killed") return false;
		const agent = await this.ensureMemberLive(swarm, memberName, signal);
		// Re-verify liveness after async cold-resume so we never deliver into a tearing-down worker.
		const latestMember = swarm.members[memberName];
		if (!swarm.active || !latestMember || latestMember.status === "killed") return false;
		if (memberName !== "coordinator" && !this.liveWorkers.has(latestMember.sessionId)) return false;
		if (memberName === "coordinator") {
			this.bindCoordinator(agent, swarm);
		}
		const text = formatBoardDelivery(post, memberName, latestMember);
		const msg = makeUserMessage({
			content: [{ type: "text", text }],
			source: {
				kind: "swarm-board",
				form: "notice",
				summary: boundSummary(`Swarm 消息板 #${post.id} (@${post.author})`)
			}
		});
		if (agent.status === "running") {
			agent.steer(msg);
		} else {
			agent.followup(msg);
		}
		return true;
	}

	/**
	 * Post a message to the shared board (optionally in a channel) and wake every
	 * `@mentioned` member and `@#channel` subscriber. Unmentioned members sleep at 0 tokens.
	 */
	async postToBoard(swarm, authorName, body, { kind = "post", channel, signal, isAutoRelay = false } = {}) {
		const trimmed = String(body ?? "").trim();
		if (!trimmed) throw new Error("Board message cannot be empty.");

		// Resolve posting channel: explicit -> author's non-main channel -> main.
		let targetChannel = "main";
		if (channel) {
			targetChannel = assertValidChannelName(channel);
			if (!swarm.channels?.[targetChannel]) {
				throw new Error(`Unknown channel "#${targetChannel}".`);
			}
			if (swarm.channels[targetChannel].archived) {
				throw new Error(`Channel "#${targetChannel}" is archived and no longer accepts posts.`);
			}
		} else if (authorName && swarm.members[authorName]) {
			const authorChs = swarm.members[authorName].channels ?? ["main"];
			const nonMain = authorChs.find((c) => c !== "main" && swarm.channels?.[c] && !swarm.channels[c].archived);
			if (nonMain) targetChannel = nonMain;
		}

		// Mark that this worker explicitly posted during its current turn (skip for async auto-relay).
		if (!isAutoRelay) {
			const authorMember = swarm.members[authorName];
			if (authorMember && authorMember.sessionId) {
				const live = this.liveWorkers.get(authorMember.sessionId);
				if (live) live.postedInTurn = true;
			}
		}

		const mentions = extractMentions(trimmed, Object.keys(swarm.members));
		const channelMentions = extractChannelMentions(trimmed, Object.keys(swarm.channels ?? { main: true }));
		const post = this.store.appendPost(swarm, {
			author: authorName,
			body: trimmed,
			kind,
			channel: targetChannel,
			mentions,
			channelMentions
		});

		// Reset stall monitor counter on fresh non-monitor human/agent activity.
		if (kind !== "monitor") {
			this.monitorState.delete(swarm.rootSessionId);
		}

		const recipients = new Set();
		for (const m of mentions) {
			if (m === "all") {
				for (const candidate of Object.values(swarm.members)) {
					if (candidate.name !== authorName && candidate.status !== "killed") {
						recipients.add(candidate.name);
					}
				}
			} else if (m !== authorName && swarm.members[m] && swarm.members[m].status !== "killed") {
				recipients.add(m);
			}
		}
		// `@#channel` wakes every subscriber of that channel (plus coordinator).
		for (const ch of channelMentions) {
			if (!swarm.channels?.[ch] || swarm.channels[ch].archived) continue;
			for (const candidate of Object.values(swarm.members)) {
				if (candidate.name === authorName || candidate.status === "killed") continue;
				if (candidate.name === "coordinator" || (candidate.channels ?? []).includes(ch)) {
					recipients.add(candidate.name);
				}
			}
		}

		const woken = [];
		const errors = [];
		for (const targetName of recipients) {
			try {
				const ok = await this.deliverPostToMember(swarm, targetName, post, signal);
				if (ok) woken.push(targetName);
			} catch (err) {
				errors.push(`${targetName}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		return { post, woken, errors };
	}

	/** Manage swarm channels (`create`, `list`, `subscribe`, `unsubscribe`, `archive`). */
	manageChannel(callerAgent, params) {
		const { swarm, memberName: callerName } = this.requireSwarmContext(callerAgent);
		const op = String(params.op ?? "list").trim().toLowerCase();
		if (!swarm.channels) {
			swarm.channels = {
				main: { name: "main", topic: "Shared swarm coordination channel", createdBy: "system", archived: false }
			};
		}

		if (op === "list") {
			const snap = this.store.snapshot(swarm);
			return snap.channels
				.map(
					(c) =>
						`- #${c.name}${c.archived ? " [archived]" : ""} (${c.memberCount} members) — ${c.topic || "(no topic)"}`
				)
				.join("\n");
		}

		const chName = assertValidChannelName(params.channel);

		if (op === "create") {
			if (chName === "main") throw new Error('Channel "#main" already exists.');
			if (swarm.channels[chName]) throw new Error(`Channel "#${chName}" already exists.`);
			swarm.channels[chName] = {
				name: chName,
				topic: String(params.topic ?? "").trim(),
				createdBy: callerName,
				archived: false,
				createdAt: new Date().toISOString()
			};
			this.store.updateSwarm(swarm, { channels: swarm.channels });
			return `Created channel #${chName}${params.topic ? ` ("${params.topic}")` : ""}.`;
		}

		const channelObj = swarm.channels[chName];
		if (!channelObj) throw new Error(`Channel "#${chName}" does not exist.`);

		if (op === "archive") {
			if (chName === "main") throw new Error('Cannot archive "#main".');
			if (callerName !== "coordinator") throw new Error("Only the coordinator may archive channels.");
			channelObj.archived = true;
			this.store.updateSwarm(swarm, { channels: swarm.channels });
			return `Archived channel #${chName}.`;
		}

		if (op === "subscribe" || op === "unsubscribe") {
			if (chName === "main") throw new Error('Every member is always subscribed to "#main".');
			const targetName = String(params.name ?? callerName).trim().toLowerCase();
			const target = swarm.members[targetName];
			if (!target) throw new Error(`Unknown swarm member "${targetName}".`);
			if (callerName !== "coordinator" && targetName !== callerName && target.addedBy !== callerName) {
				throw new Error(`Worker "${callerName}" may only move itself or its own helpers.`);
			}
			const nextSet = new Set(target.channels ?? ["main"]);
			nextSet.add("main");
			if (op === "subscribe") nextSet.add(chName);
			else nextSet.delete(chName);
			this.store.updateMember(swarm, targetName, { channels: [...nextSet] });
			return op === "subscribe"
				? `Subscribed @${targetName} to #${chName}.`
				: `Unsubscribed @${targetName} from #${chName}.`;
		}

		throw new Error(`Unknown channel op "${op}". Expected create, list, subscribe, unsubscribe, or archive.`);
	}

	/** Set Overview Plan (`goal`, `tasks`, `threads` — matching Antigravity `swarm_pane`). */
	setPlan(callerAgent, params) {
		const { swarm, memberName } = this.requireSwarmContext(callerAgent);
		if (memberName !== "coordinator") {
			throw new Error("Only the coordinator may update the swarm Overview plan.");
		}
		const goalTitle = String(params.goal_title ?? params.goal?.title ?? swarm.title ?? "Swarm").trim();
		const goalLine = String(params.goal_line ?? params.goal?.line ?? swarm.goal ?? "").trim();
		const tasks = {};
		if (Array.isArray(params.plan_tasks)) {
			for (const entry of params.plan_tasks) {
				if (entry && typeof entry === "object" && entry.name) {
					tasks[String(entry.name).trim().toLowerCase()] = String(entry.label ?? "").trim();
				}
			}
		} else if (params.plan_tasks && typeof params.plan_tasks === "object") {
			for (const [k, v] of Object.entries(params.plan_tasks)) {
				tasks[String(k).toLowerCase()] = String(v ?? "").trim();
			}
		} else if (params.tasks && typeof params.tasks === "object" && !Array.isArray(params.tasks)) {
			for (const [k, v] of Object.entries(params.tasks)) {
				tasks[String(k).toLowerCase()] = String(v ?? "").trim();
			}
		}
		const threads = Array.isArray(params.threads)
			? params.threads.slice(0, 8).map((th, idx) => ({
					id: String(th?.id || `t-${idx + 1}`),
					title: String(th?.title || `Group ${idx + 1}`).trim(),
					goal: String(th?.goal || "").trim(),
					tasks: Array.isArray(th?.tasks) ? th.tasks.map((n) => String(n).toLowerCase()) : []
				}))
			: [];

		const plan = {
			goal: { title: goalTitle, line: goalLine },
			tasks,
			threads,
			updatedAt: new Date().toISOString()
		};
		this.store.setPlan(swarm, plan);
		return `Updated Swarm Overview plan ("${goalTitle}", ${threads.length} group(s), ${Object.keys(tasks).length} task(s)).`;
	}

	/** Switch model for a member (`action: "model"` or UI action), keeping full conversation history. */
	async switchMemberModel(callerAgentOrRootId, { name, model, reason = "" }, signal, { asUser = false } = {}) {
		let swarm;
		let callerName = "user";
		let callerAgent = null;
		if (asUser) {
			swarm = this.store.loadIfExists(callerAgentOrRootId);
			if (!swarm) throw new Error("Swarm not found.");
		} else {
			callerAgent = callerAgentOrRootId;
			const ctx = this.requireSwarmContext(callerAgentOrRootId);
			swarm = ctx.swarm;
			callerName = ctx.memberName;
		}

		const targetName = String(name ?? callerName).trim().toLowerCase() || callerName;
		const target = swarm.members[targetName];
		if (!target) throw new Error(`Unknown swarm member "${targetName}".`);
		if (target.status === "killed") throw new Error(`Worker "${targetName}" is killed and cannot switch models.`);

		if (!asUser && callerName !== "coordinator" && targetName !== callerName && target.addedBy !== callerName) {
			throw new Error(`Worker "${callerName}" may only switch models for itself or workers it added.`);
		}

		// When `model` is omitted, default to caller's (or coordinator's) active working route.
		const coordAgent = this.ctx.agents.get(swarm.rootSessionId);
		const defaultRoute = callerAgent
			? parentAgentOptionsForDelegation(callerAgent)
			: coordAgent
				? parentAgentOptionsForDelegation(coordAgent)
				: { provider: swarm.members.coordinator?.provider, model: swarm.members.coordinator?.model };
		const fallback =
			defaultRoute?.provider && defaultRoute?.model
				? { provider: defaultRoute.provider, model: defaultRoute.model }
				: { provider: target.provider, model: target.model };

		const resolved = await this.resolveModelSpec(model, fallback, signal);
		if (!resolved?.provider || !resolved?.model) {
			throw new Error('A valid `model` is required for action "model".');
		}

		const prevLive = this.telemetry.getMemberLive(target.sessionId, target.status);
		const wasErroredOrPaused = target.status !== "working" || prevLive?.phase === "error";

		this.store.updateMember(swarm, targetName, {
			provider: resolved.provider,
			model: resolved.model,
			reasoningEffort: "",
			triedRoutes: []
		});
		this.telemetry.clearError(target.sessionId);

		const liveAgent = this.ctx.agents.get(target.sessionId);
		if (liveAgent) {
			selectAgentModel(liveAgent, { provider: resolved.provider, model: resolved.model });
		}

		const routeLabel = formatModelRoute(resolved.provider, resolved.model);
		const noticeText =
			`@${targetName} Model switched to \`${routeLabel}\`` +
			(reason ? ` (${reason})` : "") +
			`. Continue any unfinished work on this model.`;

		const post = this.store.appendPost(swarm, {
			author: "system",
			body: noticeText,
			kind: "system",
			mentions: [targetName]
		});

		// Wake target worker when switched by another member OR when user switches a paused/errored worker from UI.
		if (
			swarm.active &&
			((!asUser && targetName !== callerName) || (asUser && targetName !== "coordinator" && wasErroredOrPaused))
		) {
			await this.deliverPostToMember(swarm, targetName, post, signal).catch(() => void 0);
		}

		return {
			member: targetName,
			provider: resolved.provider,
			model: resolved.model,
			route: routeLabel,
			postId: post.id
		};
	}

	/** Cancel / interrupt a currently running member without killing it. */
	cancelMember(rootSessionId, memberName) {
		const swarm = this.store.loadIfExists(rootSessionId);
		if (!swarm) throw new Error("Swarm not found.");
		const targetName = String(memberName ?? "").trim().toLowerCase();
		const target = swarm.members[targetName];
		if (!target) throw new Error(`Unknown swarm member "${targetName}".`);
		const liveAgent = this.ctx.agents.get(target.sessionId);
		if (!liveAgent) throw new Error(`Member "@${targetName}" is not currently live.`);
		const liveState = this.liveWorkers.get(target.sessionId);
		if (liveState) liveState.postedInTurn = true;
		liveAgent.cancel?.({ kind: "user" }, { keepInbox: false });
		this.store.appendPost(swarm, {
			author: "system",
			body: `Interrupted current turn for \`@${targetName}\` (member stays alive & waiting).`,
			kind: "system",
			mentions: []
		});
		return { member: targetName, interrupted: true };
	}

	/** Get structured live transcript (thinking, tool calls, replies, live stream) for any member. */
	async getMemberTranscript(rootSessionId, memberName) {
		const swarm = this.store.loadIfExists(rootSessionId);
		if (!swarm) return null;
		const targetName = String(memberName ?? "").trim().toLowerCase();
		const member = swarm.members[targetName];
		if (!member) return null;
		const liveAgent = this.ctx.agents.get(member.sessionId);
		return this.telemetry.getMemberTranscript(swarm, targetName, liveAgent);
	}

	/** Permanently kill a worker (or a numbered group `<base>-1..k`) and remove isolated workspaces. */
	async killWorker(callerAgentOrRootId, targetNameRaw, { asUser = false } = {}) {
		let swarm;
		let callerName = "user";
		if (asUser) {
			swarm = this.store.loadIfExists(callerAgentOrRootId);
			if (!swarm) throw new Error("Swarm not found.");
		} else {
			const ctx = this.requireSwarmContext(callerAgentOrRootId);
			swarm = ctx.swarm;
			callerName = ctx.memberName;
		}

		const targetName = String(targetNameRaw ?? "").trim().toLowerCase();
		if (!targetName || targetName === "coordinator") {
			throw new Error("Cannot kill the coordinator. Use `/swarm stop` to end the swarm.");
		}

		// Support killing either a single worker OR a numbered group `<base>-1..k`.
		let targets = [];
		if (swarm.members[targetName]) {
			targets = [swarm.members[targetName]];
		} else {
			const prefixRe = new RegExp(`^${targetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d+$`);
			targets = Object.values(swarm.members).filter((m) => prefixRe.test(m.name) && m.status !== "killed");
			if (targets.length === 0) throw new Error(`Unknown worker "${targetName}".`);
		}

		for (const target of targets) {
			if (!asUser && callerName !== "coordinator" && target.addedBy !== callerName) {
				throw new Error(`Worker "${callerName}" may only kill workers it added.`);
			}
		}

		for (const target of targets) {
			if (target.status === "killed") continue;
			await this._withSessionLock(target.sessionId, async () => {
				if (target.status === "killed") return;
				this.telemetry.markTerminal(target.sessionId, "killed");
				this.store.updateMember(swarm, target.name, {
					status: "killed",
					killedAt: new Date().toISOString()
				});

				const live = this.liveWorkers.get(target.sessionId);
				this.liveWorkers.delete(target.sessionId);
				if (live) {
					try {
						live.disposeTelemetry?.();
					} catch {}
					if (live.handle) {
						try {
							live.handle.agent?.cancel?.({ kind: "parent" }, { keepInbox: false });
						} catch {}
						try {
							await live.handle.dispose();
						} catch {}
					}
				}

				await cleanupWorkspace(target);

				this.store.appendPost(swarm, {
					author: "system",
					body: `Worker \`${target.name}\` was permanently killed by \`${callerName}\`${
						target.workspaceMode !== "inherit" ? ` (cleaned up ${target.workspaceMode} workspace)` : ""
					}.`,
					kind: "system",
					mentions: []
				});
			});
		}

		return targets.length === 1 ? swarm.members[targets[0].name] : targets.map((t) => swarm.members[t.name]);
	}

	/** Dispose all live worker handles belonging to a root swarm (used on teardown or `/swarm stop`). */
	async disposeAllWorkersForRoot(rootSessionId, { cleanupWorkspaces = false, deactivate = false } = {}) {
		this._bumpRootEpoch(rootSessionId);
		const swarm = this.store.loadIfExists(rootSessionId);
		if (!swarm) return;

		if (deactivate) {
			this.store.updateSwarm(swarm, { active: false });
			this.unbindCoordinator(rootSessionId);
		}
		this.setSessionArmed(rootSessionId, false);
		this.monitorState.delete(rootSessionId);

		const workerMembers = Object.values(swarm.members).filter((m) => m.name !== "coordinator");
		const terminal = cleanupWorkspaces ? "killed" : "stopped";
		for (const member of workerMembers) {
			this.telemetry.markTerminal(member.sessionId, terminal);
			if (member.status !== "killed") {
				this.store.updateMember(swarm, member.name, {
					status: terminal,
					...(cleanupWorkspaces ? { killedAt: new Date().toISOString() } : {})
				});
			}
		}

		// Serialize through every worker's session lock FIRST so any in-flight cold-resume/kill settles
		// and child shells release file locks before removing workspaces on Windows.
		await Promise.allSettled(
			workerMembers.map((member) =>
				this._withSessionLock(member.sessionId, async () => {
					const live = this.liveWorkers.get(member.sessionId);
					if (!live) return;
					this.liveWorkers.delete(member.sessionId);
					try {
						live.disposeTelemetry?.();
					} catch {}
					try {
						live.handle?.agent?.cancel?.({ kind: "parent" }, { keepInbox: false });
					} catch {}
					try {
						await live.handle?.dispose?.();
					} catch {}
				})
			)
		);

		if (cleanupWorkspaces) {
			for (const member of workerMembers) {
				await cleanupWorkspace(member);
			}
			// Prune killed workers from roster on clear so standard role names can be reused in the next swarm.
			const prunedIds = this.store.pruneKilledMembers(swarm);
			if (Array.isArray(prunedIds)) {
				for (const sid of prunedIds) {
					this.telemetry.forget(sid);
				}
			}
		}
	}

	/**
	 * Smart stall monitor matching Antigravity's `swarm_monitor`:
	 * - Goes dormant if coordinator posted `[done]` or no live workers remain.
	 * - If everyone (including live agent status) is idle for >90s:
	 *   1. If an unanswered worker is in error state -> escalate directly to `@coordinator [stall]`.
	 *   2. If an unanswered worker is waiting -> re-ping once, then escalate to `@coordinator [stall]`.
	 *   3. Otherwise -> alert `@coordinator [stall]`.
	 * - Anchors state to last non-monitor post so the 3-alert cap and escalation actually hold.
	 */
	async runMonitorTick() {
		if (this.monitorRunning) return;
		this.monitorRunning = true;
		try {
			const STALL_MS = 90_000;
			const MONITOR_COOLDOWN_MS = 180_000;
			const now = Date.now();
			for (const swarm of this.store.swarms.values()) {
				if (!swarm.active || !swarm.monitorEnabled) continue;
				const liveWorkers = Object.values(swarm.members).filter(
					(m) => m.name !== "coordinator" && m.status !== "killed"
				);
				if (liveWorkers.length === 0) continue;

				// Check both persisted status AND live Agent.status so we never fire mid-thought.
				const anyWorking = Object.values(swarm.members).some(
					(m) =>
						m.status !== "killed" &&
						(m.status === "working" || this.ctx.agents.get(m.sessionId)?.status === "running")
				);
				if (anyWorking) continue;

				const lastPost = swarm.board[swarm.board.length - 1];
				if (!lastPost) continue;
				const lastNonMonitorPost = [...swarm.board].reverse().find((p) => p.kind !== "monitor");
				if (!lastNonMonitorPost) continue;

				// Dormant when coordinator explicitly declared `[done]` (even if followed by `system` kill posts).
				if (swarm.members.coordinator?.donePostId) {
					continue;
				}
				if (lastNonMonitorPost.author === "coordinator" && lastNonMonitorPost.isDone) {
					continue;
				}

				const sinceLastActivityMs = now - Date.parse(lastPost.timestamp);
				if (!Number.isFinite(sinceLastActivityMs) || sinceLastActivityMs < STALL_MS) continue;
				if (lastPost.kind === "monitor" && sinceLastActivityMs < MONITOR_COOLDOWN_MS) continue;

				const mState = this.monitorState.get(swarm.rootSessionId) ?? {
					postId: lastNonMonitorPost.id,
					count: 0,
					repingedMembers: new Set()
				};
				if (mState.postId !== lastNonMonitorPost.id) {
					mState.postId = lastNonMonitorPost.id;
					mState.count = 0;
					mState.repingedMembers.clear();
				}
				if (mState.count >= 3) continue;

				const coordAgent = this.ctx.agents.get(swarm.rootSessionId);
				if (!coordAgent) continue;

				// Check if a live worker was addressed (`@name`, `@all`, or `@#channel`) after its own last post.
				let unansweredWorker = null;
				let unansweredPostId = 0;
				let unansweredWorkerError = "";
				for (const w of liveWorkers) {
					const lastOwnPost = [...swarm.board].reverse().find((p) => p.author === w.name);
					const lastOwnId = lastOwnPost?.id ?? 0;
					const wChannels = new Set(w.channels ?? ["main"]);
					const latestMention = [...swarm.board].reverse().find((p) => {
						if (p.id <= lastOwnId || p.author === w.name || p.kind === "monitor") return false;
						const ms = p.mentions ?? [];
						if (ms.includes(w.name) || ms.includes("all")) return true;
						const cms = p.channelMentions ?? [];
						return cms.some((ch) => wChannels.has(ch));
					});
					if (latestMention) {
						unansweredWorker = w.name;
						unansweredPostId = latestMention.id;
						const liveTel = this.telemetry.getMemberLive(w.sessionId, w.status);
						if (liveTel?.phase === "error" || liveTel?.lastError) {
							unansweredWorkerError = liveTel.lastError || "worker error";
						}
						break;
					}
				}

				mState.count += 1;
				this.monitorState.set(swarm.rootSessionId, mState);

				const idleSec = Math.round((now - Date.parse(lastNonMonitorPost.timestamp)) / 1000);
				try {
					if (unansweredWorker && !unansweredWorkerError && !mState.repingedMembers.has(unansweredWorker)) {
						mState.repingedMembers.add(unansweredWorker);
						await this.postToBoard(
							swarm,
							"monitor",
							`@${unansweredWorker} [stall] #${unansweredPostId} is addressed to you and the swarm has been idle for ${idleSec}s. Please resume or report your status to @coordinator.`,
							{ kind: "monitor" }
						);
					} else {
						const hint = unansweredWorkerError
							? `@${unansweredWorker} errored on #${unansweredPostId} (${unansweredWorkerError}) — switch its model or reassign.`
							: unansweredWorker
								? `@${unansweredWorker} has not answered #${unansweredPostId} after re-ping (may need model switch or reassignment).`
								: `Last post #${lastNonMonitorPost.id} (by @${lastNonMonitorPost.author}) has had no follow-up for ${idleSec}s.`;
						await this.postToBoard(
							swarm,
							"monitor",
							`@coordinator [stall] ${hint} Check \`swarm({ action: "status" })\` — unblock the next step, switch a failing worker's model, or wrap up with \`[done]\`.`,
							{ kind: "monitor" }
						);
					}
				} catch {
					// Ignore monitor tick failure.
				}
			}
		} finally {
			this.monitorRunning = false;
		}
	}
}
