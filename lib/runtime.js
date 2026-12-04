// @ts-check
/**
 * Swarm runtime engine for DeepSeek Harness (dsh):
 * - Spawns & cold-resumes named workers via `ctx.agents.create` / `ctx.agents.resume`
 * - Isolates worker workspaces (`inherit` / `share` git worktree / `branch` git clone)
 * - Supports `fork` from coordinator or any other worker's completed-turn prefix
 * - Live model switching via `@deepseek-ai/dsh-agent`'s `installModelSelection`
 * - Public message board + `@mention` event wakeup (idle workers sleep at zero token cost)
 * - Auto-relay safety net when a worker finishes a turn without calling `swarm_board`
 * - Lightweight stall monitor
 */

import { randomUUID } from "node:crypto";
import {
	appendDelegatedPolicyOverrides,
	applyChildComposition,
	boundSummary,
	captureDelegatedPolicyOverrides,
	finalAssistantOutput,
	formatModelRoute,
	makeSubagentDescriptor,
	makeUserMessage,
	parentAgentOptionsForDelegation,
	resolveChildAgentOptions,
	resolveChildDepth
} from "./dsh-compat.js";

/** Match quota / balance / rate-limit / overload errors eligible for automatic model fallback. */
export function isFallbackEligibleError(error) {
	const msg = error instanceof Error ? error.message : String(error ?? "");
	const code = typeof error?.code === "string" ? error.code.toUpperCase() : "";
	if (["RATE_LIMIT", "PAYMENT_REQUIRED", "QUOTA_EXCEEDED", "INSUFFICIENT_BALANCE", "OVERLOADED"].includes(code)) {
		return true;
	}
	return /insufficient\s+balance|quota|rate[\s_-]*limit|\b402\b|\b429\b|billing|credit|overloaded|exhausted/i.test(msg);
}
import { assertValidWorkerName, extractMentions } from "./state.js";
import { cleanupWorkspace, provisionWorkspace } from "./workspace.js";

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

	return [
		`# Swarm Worker Identity`,
		`You are worker **${member.name}** in an active multi-agent swarm ("${swarm.title}").`,
		`- Your roster name: \`${member.name}\``,
		`- You were added by: \`${member.addedBy}\``,
		`- ${wsLine}`,
		``,
		`## Shared Message Board Protocol`,
		`- All teammates coordinate through the public message board using the \`swarm_board\` tool.`,
		`- When you finish your assignment, hit a blocker, or need input, call \`swarm_board({ action: "post", message: "@${member.addedBy} ..." })\` with a clear, self-contained summary (including changed files, branch/commit if applicable, and verification results).`,
		`- Mention teammates by exact \`@name\` (e.g. \`@${member.addedBy}\`, \`@coordinator\`, or another worker's name) to wake them. Idle teammates sleep at zero token cost until mentioned.`,
		`- NEVER poll or busy-wait in a loop. Once you post your update or hand off work, finish your turn and go back to sleep until mentioned again.`,
		`- You may also call \`swarm({ action: "status" })\` to inspect teammates, \`swarm({ action: "models" })\` to view available models, or \`swarm({ action: "add", ... })\` to spawn helpers for your own sub-tasks (you may only \`kill\` or \`model\` helpers you added).`
	].join("\n");
}

/** Format a board post delivered into a member's inbox. */
function formatBoardDelivery(post, recipientName) {
	return [
		`[Swarm Board #${post.id}] from @${post.author} (mentioned: ${post.mentions.map((m) => `@${m}`).join(", ") || "none"})`,
		``,
		post.body,
		``,
		`(You are @${recipientName}. Reply on the shared board with swarm_board({ action: "post", message: "@${post.author} ..." }) when done or when handing off.)`
	].join("\n");
}

export class SwarmRuntime {
	/**
	 * @param {import("@deepseek-ai/cordis").Context} ctx
	 * @param {import("./state.js").SwarmStore} store
	 */
	constructor(ctx, store) {
		this.ctx = ctx;
		this.store = store;

		/** Dedicated Cordis fiber owning all spawned worker AgentHandles. */
		this.ownerScope = ctx.plugin({
			name: "swarm-worker-owner",
			inject: ["agents"],
			apply() {}
		});
		this.ownerCtx = this.ownerScope.ctx;

		/** @type {Map<string, { handle: any, selectionRef: any, turnStartSeq: number, postedInTurn: boolean }>} sessionId -> live worker runtime */
		this.liveWorkers = new Map();

		/** @type {Map<string, { selectionRef: any, disposers: Array<() => void> }>} rootSessionId -> coordinator bindings */
		this.coordinatorBindings = new Map();

		/** @type {Map<string, number>} rootSessionId -> last post id already alerted by monitor */
		this.monitorLastAlertedPost = new Map();

		this.monitorTimer = setInterval(() => {
			void this.runMonitorTick();
		}, 30_000);
		this.monitorTimer.unref?.();

		// Clean up when coordinator or worker agents leave the registry.
		this.disposers = [
			ctx.on("agent/disposed", ({ agent }) => {
				if (!agent?.id) return;
				// If a coordinator is disposed, tear down its live workers gracefully.
				if (this.coordinatorBindings.has(agent.id)) {
					this.unbindCoordinator(agent.id);
					void this.disposeAllWorkersForRoot(agent.id);
				}
				// If a worker is disposed externally, mark stopped (unless already killed).
				const resolved = this.store.resolveBySessionId(agent.id);
				if (resolved && resolved.memberName !== "coordinator") {
					this.liveWorkers.delete(agent.id);
					const rec = resolved.swarm.members[resolved.memberName];
					if (rec && rec.status !== "killed") {
						this.store.updateMember(resolved.swarm, resolved.memberName, { status: "stopped" });
					}
				}
			})
		];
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
			this.unbindCoordinator(rootId);
		}
		const handles = [...this.liveWorkers.values()].map((w) => w.handle);
		this.liveWorkers.clear();
		await Promise.allSettled(handles.map((h) => h.dispose()));
		try {
			await this.ownerScope.dispose();
		} catch {}
	}

	/** Bind status tracking & live model-selection support onto a live coordinator agent. */
	bindCoordinator(coordinatorAgent, swarm) {
		if (!coordinatorAgent?.id) return;
		if (this.coordinatorBindings.has(coordinatorAgent.id)) return;

		const coordOpts = parentAgentOptionsForDelegation(coordinatorAgent);
		const selectionRef = {
			current:
				coordOpts.provider && coordOpts.model
					? {
							provider: coordOpts.provider,
							model: coordOpts.model,
							...(coordOpts.reasoningEffort ? { reasoningEffort: coordOpts.reasoningEffort } : {})
						}
					: undefined,
			assembled: undefined
		};

		const disposers = [];
		disposers.push(
			coordinatorAgent.ctx.on("agent/request", async (_payload, next) => {
				const base = await next();
				if (!selectionRef.current) return base;
				const nextCfg = {
					...base,
					provider: selectionRef.current.provider,
					model: selectionRef.current.model
				};
				if (selectionRef.current.reasoningEffort) {
					nextCfg.reasoningEffort = selectionRef.current.reasoningEffort;
				} else if (
					base.provider !== selectionRef.current.provider ||
					base.model !== selectionRef.current.model
				) {
					delete nextCfg.reasoningEffort;
				}
				return nextCfg;
			})
		);

		disposers.push(
			coordinatorAgent.ctx.on("agent/status", ({ status }) => {
				const mapped = status === "running" ? "working" : "waiting";
				this.store.updateMember(swarm, "coordinator", {
					status: mapped,
					lastActiveAt: new Date().toISOString()
				});
			})
		);

		this.coordinatorBindings.set(coordinatorAgent.id, { selectionRef, disposers });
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

	/** Activate (or re-activate) swarm mode on a root coordinator session. */
	activateSwarm(coordinatorAgent, { goal = "", title = "" } = {}) {
		const opts = parentAgentOptionsForDelegation(coordinatorAgent);
		const cwd = coordinatorAgent.session?.header?.cwd ?? "";
		const swarm = this.store.ensureSwarm(coordinatorAgent.id, {
			goal,
			title: title || (goal ? goal.slice(0, 64) : "Swarm"),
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
					route: `${p.id}/${m.id}`,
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

		// Helper: prefer entries matching caller's active provider when multiple providers share a model name.
		const pickPreferred = (matches) => {
			if (matches.length === 0) return undefined;
			if (matches.length === 1 || !preferredProvider) return matches[0];
			return matches.find((r) => r.provider.toLowerCase() === preferredProvider) ?? matches[0];
		};

		// 1. Exact `provider/model` match in catalog (or exact `model` when model itself includes `provider/`)
		let hit = pickPreferred(catalog.filter((r) => r.route.toLowerCase() === lower));
		// 2. Exact model id match (preferring caller's active provider)
		if (!hit) hit = pickPreferred(catalog.filter((r) => r.model.toLowerCase() === lower));
		// 3. Exact display name match (preferring caller's active provider)
		if (!hit) hit = pickPreferred(catalog.filter((r) => r.displayName.toLowerCase() === lower));
		// 4. Substring match on route or display name (preferring caller's active provider if unique there)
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

		// 5. Try literal `provider/model` where the first segment is a registered provider.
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
			// 6. Try with fallback provider
			if (fallbackRoute?.provider && providers.includes(fallbackRoute.provider)) {
				try {
					await llm.resolveCallConfig({ provider: fallbackRoute.provider, model: trimmed }, signal);
					return { provider: fallbackRoute.provider, model: trimmed };
				} catch {
					// Fall through to helpful error.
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
	 * Supports single worker (`name`), homogeneous copies (`n > 1`), or sharded tasks (`tasks`).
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

		// Compute target roster names and validate all before creating any.
		const specs = [];
		for (let i = 0; i < count; i++) {
			const workerName = count === 1 && !tasks ? baseName : `${baseName}-${i + 1}`;
			assertValidWorkerName(workerName);
			if (swarm.members[workerName]) {
				throw new Error(`Worker "${workerName}" already exists in this swarm (status: ${swarm.members[workerName].status}).`);
			}
			const briefText = tasks
				? `${sharedBrief}\n\n### Assigned Target\n${String(tasks[i])}`
				: sharedBrief;
			specs.push({ workerName, briefText });
		}

		// Resolve fork seed if requested.
		let forkSeed;
		if (params.fork) {
			const forkTarget = String(params.fork).trim().toLowerCase();
			const forkMember = swarm.members[forkTarget];
			if (!forkMember) {
				throw new Error(`Cannot fork from unknown member "${params.fork}".`);
			}
			const sourceAgent = this.ctx.agents.get(forkMember.sessionId);
			if (!sourceAgent) {
				throw new Error(`Member "${forkTarget}" is not currently loaded, so its conversation cannot be forked.`);
			}
			forkSeed = completedTurnPrefix(sourceAgent);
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
		const baseCwd = callerAgent.session?.header?.cwd ?? swarm.members.coordinator?.workspacePath ?? "";

		for (const spec of specs) {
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
				branchName: ws.branchName,
				repoRoot: ws.repoRoot,
				provider: targetRoute?.provider ?? callerRoute.provider ?? "",
				model: targetRoute?.model ?? callerRoute.model ?? "",
				reasoningEffort:
					!params.model && callerRoute.reasoningEffort ? String(callerRoute.reasoningEffort) : "",
				fallbackRoutes,
				triedRoutes: [],
				status: "working",
				brief: spec.briefText,
				helpers: [],
				createdAt: now,
				lastActiveAt: now,
				killedAt: null
			};

			try {
				await this.materializeWorker({
					swarm,
					member: memberRecord,
					creatorAgent: callerAgent,
					seed: forkSeed,
					resume: false,
					signal
				});
			} catch (err) {
				await cleanupWorkspace(memberRecord);
				throw err;
			}

			this.store.addMember(swarm, memberRecord);

			// Post brief publicly on the shared message board with @mention of the new worker
			// (avoid duplicating `@workerName @workerName` if brief already mentions it).
			const existingMentions = extractMentions(spec.briefText, [spec.workerName]);
			const publicBrief = existingMentions.includes(spec.workerName)
				? spec.briefText
				: `@${spec.workerName} ${spec.briefText}`;
			const post = this.store.appendPost(swarm, {
				author: callerName,
				body: publicBrief,
				kind: "brief",
				mentions: [spec.workerName]
			});

			await this.deliverPostToMember(swarm, spec.workerName, post);
			created.push(memberRecord);
		}

		return created;
	}

	/**
	 * Materialize a new or cold-resumed worker agent via `ctx.agents.create` / `resume`.
	 */
	async materializeWorker({ swarm, member, creatorAgent, seed, resume, signal }) {
		const parentAgent =
			creatorAgent ??
			this.ctx.agents.get(swarm.rootSessionId) ??
			[...this.liveWorkers.values()][0]?.handle?.agent;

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

		const selectionRef = {
			current:
				agentOptions.provider && agentOptions.model
					? {
							provider: agentOptions.provider,
							model: agentOptions.model,
							...(agentOptions.reasoningEffort ? { reasoningEffort: agentOptions.reasoningEffort } : {})
						}
					: undefined,
			assembled: undefined
		};

		const liveState = {
			handle: null,
			selectionRef,
			turnStartSeq: 0,
			postedInTurn: false,
			lastAutoRelayedSeq: -1
		};

		const descriptor = makeSubagentDescriptor({
			provider: "swarm",
			label: `swarm:${member.name}`,
			...(agentOptions.provider ? { agentProvider: agentOptions.provider } : {}),
			...(agentOptions.model ? { agentModel: agentOptions.model } : {}),
			...(agentOptions.reasoningEffort ? { agentReasoningEffort: agentOptions.reasoningEffort } : {})
		});

		const setup = (childCtx, child) => {
			if (!resume) {
				try {
					child.session.append("subagent/descriptor", descriptor);
				} catch {
					// Non-fatal if descriptor schema evolves.
				}
				appendDelegatedPolicyOverrides(child.session, delegatedPolicies);
			}
			applyChildComposition(childCtx, parentAgent);
			const childPrompt = childCtx.get("systemPrompt");
			if (childPrompt?.section) {
				childPrompt.section({
					name: "swarm:worker-role",
					order: 610,
					text: () => buildWorkerSystemPrompt({ swarm, member })
				});
			}
			childCtx.on("agent/request", async (_payload, next) => {
				const base = await next();
				if (!selectionRef.current) return base;
				const nextCfg = {
					...base,
					provider: selectionRef.current.provider,
					model: selectionRef.current.model
				};
				if (selectionRef.current.reasoningEffort) {
					nextCfg.reasoningEffort = selectionRef.current.reasoningEffort;
				} else if (
					base.provider !== selectionRef.current.provider ||
					base.model !== selectionRef.current.model
				) {
					delete nextCfg.reasoningEffort;
				}
				return nextCfg;
			});

			childCtx.on("agent/status", ({ status }) => {
				const rec = swarm.members[member.name];
				if (!rec || rec.status === "killed") return;
				if (status === "running") {
					liveState.turnStartSeq = Number(child.session.seq ?? 0);
					liveState.postedInTurn = false;
					this.store.updateMember(swarm, member.name, {
						status: "working",
						lastActiveAt: new Date().toISOString()
					});
				} else {
					this.store.updateMember(swarm, member.name, {
						status: "waiting",
						lastActiveAt: new Date().toISOString()
					});
					// Safety net: if worker completed a turn without calling `swarm_board`,
					// auto-post its final assistant message mentioning its creator so nothing hangs.
					if (!liveState.postedInTurn) {
						void this.autoRelaySilentWorkerTurn(swarm, member.name, child, liveState);
					}
				}
			});

			// Surface worker errors onto the board AND auto-fallback on quota/balance/rate-limit errors!
			childCtx.on("agent/error", ({ error }) => {
				const rec = swarm.members[member.name];
				if (!rec || rec.status === "killed") return;
				liveState.postedInTurn = true;
				void this.handleWorkerError(swarm, member.name, liveState, error);
			});
		};

		const agentPreset = parentAgent.ctx.get("agentPresets")?.composedPreset(parentAgent.ctx);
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
						isSeeded: Array.isArray(seed) && seed.length > 0,
						origin: "subagent",
						delegationDepth: childDepth
					},
					...(Array.isArray(seed) && seed.length > 0
						? { seed, inheritedEventCount: seed.length }
						: { inheritedEventCount: 0 }),
					agentOptions,
					signal,
					setup
				});

		liveState.handle = handle;
		this.liveWorkers.set(member.sessionId, liveState);
		return handle;
	}

	/**
	 * Handle a worker runtime/LLM error: on balance/quota/rate-limit errors,
	 * automatically switch to the next untried fallback route (including the
	 * coordinator's active working model) and resume the worker transparently;
	 * otherwise report the failure to `@<addedBy>` on the board.
	 */
	async handleWorkerError(swarm, workerName, liveState, error) {
		try {
			const rec = swarm.members[workerName];
			if (!rec || rec.status === "killed" || !swarm.active) return;
			const errMsg = error instanceof Error ? error.message : String(error ?? "unknown error");

			if (isFallbackEligibleError(error)) {
				const routeKey = (p, m) => `${p}\0${m}`;
				const currentKey = routeKey(rec.provider ?? "", rec.model ?? "");
				const tried = new Set(Array.isArray(rec.triedRoutes) ? rec.triedRoutes : []);
				tried.add(currentKey);

				// Build candidate fallback chain: explicit `fallbacks` -> coordinator's active working route.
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

					this.store.updateMember(swarm, workerName, {
						provider: nextRoute.provider,
						model: nextRoute.model,
						reasoningEffort: "",
						triedRoutes: [...tried]
					});
					liveState.selectionRef.current = {
						provider: nextRoute.provider,
						model: nextRoute.model
					};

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
		} catch {
			// Best-effort error handling.
		}
	}

	/** Auto-relay a worker's final assistant output onto the board if it forgot to call `swarm_board`. */
	async autoRelaySilentWorkerTurn(swarm, workerName, childAgent, liveState) {
		try {
			const rec = swarm.members[workerName];
			if (!rec || rec.status === "killed" || !swarm.active) return;
			const currentSeq = Number(childAgent.session.seq ?? 0);
			if (currentSeq <= liveState.turnStartSeq || currentSeq === liveState.lastAutoRelayedSeq) return;
			liveState.lastAutoRelayedSeq = currentSeq;

			const events = childAgent.session.snapshotEvents(liveState.turnStartSeq);
			const finalBlocks = finalAssistantOutput(events);
			const text = blocksToText(finalBlocks);
			if (!text) return;

			const mentions = extractMentions(text, Object.keys(swarm.members));
			const replyTarget = rec.addedBy || "coordinator";
			const body =
				mentions.length > 0
					? text
					: `@${replyTarget} ${text}`;

			await this.postToBoard(swarm, workerName, body, { kind: "post" });
		} catch {
			// Best-effort safety net.
		}
	}

	/** Ensure a target member has a live Agent (cold-resuming stopped workers on demand). */
	async ensureMemberLive(swarm, memberName, signal) {
		const member = swarm.members[memberName];
		if (!member) throw new Error(`Unknown swarm member "${memberName}".`);
		if (member.status === "killed") {
			throw new Error(`Worker "${memberName}" has been killed permanently and cannot be revived.`);
		}

		const existing = this.ctx.agents.get(member.sessionId);
		if (existing) return existing;

		if (memberName === "coordinator") {
			throw new Error("Coordinator agent is not currently live in this process.");
		}

		// Cold-resume stopped worker!
		const handle = await this.materializeWorker({
			swarm,
			member,
			creatorAgent: this.ctx.agents.get(swarm.rootSessionId),
			resume: true,
			signal
		});
		this.store.updateMember(swarm, memberName, {
			status: "waiting",
			lastActiveAt: new Date().toISOString()
		});
		return handle.agent;
	}

	/** Deliver one board post to a specific member's inbox (steer if working, followup if waiting). */
	async deliverPostToMember(swarm, memberName, post, signal) {
		const member = swarm.members[memberName];
		if (!member || member.status === "killed") return false;
		const agent = await this.ensureMemberLive(swarm, memberName, signal);
		if (memberName === "coordinator") {
			this.bindCoordinator(agent, swarm);
		}
		const text = formatBoardDelivery(post, memberName);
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
	 * Post a message to the shared board and wake every `@mentioned` member.
	 * Unmentioned members remain asleep at zero token cost.
	 */
	async postToBoard(swarm, authorName, body, { kind = "post", signal } = {}) {
		const trimmed = String(body ?? "").trim();
		if (!trimmed) throw new Error("Board message cannot be empty.");

		// Mark that this worker explicitly posted during its current turn.
		const authorMember = swarm.members[authorName];
		if (authorMember && authorMember.sessionId) {
			const live = this.liveWorkers.get(authorMember.sessionId);
			if (live) live.postedInTurn = true;
		}

		const mentions = extractMentions(trimmed, Object.keys(swarm.members));
		const post = this.store.appendPost(swarm, {
			author: authorName,
			body: trimmed,
			kind,
			mentions
		});

		// Resolve recipients from @mentions (expanding @all to all non-killed members except author).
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

	/** Switch model for a member (`action: "model"`), keeping its full conversation history. */
	async switchMemberModel(callerAgent, { name, model, reason = "" }, signal) {
		const { swarm, memberName: callerName } = this.requireSwarmContext(callerAgent);
		const targetName = String(name ?? callerName).trim().toLowerCase() || callerName;
		const target = swarm.members[targetName];
		if (!target) throw new Error(`Unknown swarm member "${targetName}".`);
		if (target.status === "killed") throw new Error(`Worker "${targetName}" is killed and cannot switch models.`);

		// Authorization: coordinator can switch anyone; worker can switch itself or helpers it added.
		if (callerName !== "coordinator" && targetName !== callerName && target.addedBy !== callerName) {
			throw new Error(`Worker "${callerName}" may only switch models for itself or workers it added.`);
		}

		const fallback = { provider: target.provider, model: target.model };
		const resolved = await this.resolveModelSpec(model, fallback, signal);
		if (!resolved?.provider || !resolved?.model) {
			throw new Error("A valid `model` is required for action \"model\".");
		}

		this.store.updateMember(swarm, targetName, {
			provider: resolved.provider,
			model: resolved.model,
			reasoningEffort: ""
		});

		const nextSelection = { provider: resolved.provider, model: resolved.model };
		if (targetName === "coordinator") {
			const binding = this.coordinatorBindings.get(swarm.rootSessionId);
			if (binding) binding.selectionRef.current = nextSelection;
		} else {
			const live = this.liveWorkers.get(target.sessionId);
			if (live) live.selectionRef.current = nextSelection;
		}

		const noticeText =
			`@${targetName} Model switched to \`${resolved.provider}/${resolved.model}\`` +
			(reason ? ` (${reason})` : "") +
			`. Continue any unfinished work on this model.`;

		const post = this.store.appendPost(swarm, {
			author: "system",
			body: noticeText,
			kind: "system",
			mentions: [targetName]
		});

		// Wake target (except if caller is switching itself mid-turn, it already continues next step).
		if (targetName !== callerName) {
			await this.deliverPostToMember(swarm, targetName, post, signal).catch(() => void 0);
		}

		return {
			member: targetName,
			provider: resolved.provider,
			model: resolved.model,
			postId: post.id
		};
	}

	/** Permanently kill a worker and remove its isolated `share`/`branch` workspace. */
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
		const target = swarm.members[targetName];
		if (!target) throw new Error(`Unknown worker "${targetName}".`);
		if (target.status === "killed") return target;

		if (!asUser && callerName !== "coordinator" && target.addedBy !== callerName) {
			throw new Error(`Worker "${callerName}" may only kill workers it added.`);
		}

		// Mark killed before disposing so agent/disposed listener won't overwrite with "stopped".
		this.store.updateMember(swarm, targetName, {
			status: "killed",
			killedAt: new Date().toISOString()
		});

		const live = this.liveWorkers.get(target.sessionId);
		this.liveWorkers.delete(target.sessionId);
		if (live?.handle) {
			try {
				live.handle.agent?.cancel?.({ kind: "parent" }, { keepInbox: false });
			} catch {}
			try {
				await live.handle.dispose();
			} catch {}
		}

		await cleanupWorkspace(target);

		this.store.appendPost(swarm, {
			author: "system",
			body: `Worker \`${targetName}\` was permanently killed by \`${callerName}\`${
				target.workspaceMode !== "inherit" ? ` (cleaned up ${target.workspaceMode} workspace)` : ""
			}.`,
			kind: "system",
			mentions: []
		});

		return swarm.members[targetName];
	}

	/** Dispose all live worker handles belonging to a root swarm (used on teardown or `/swarm stop`). */
	async disposeAllWorkersForRoot(rootSessionId, { cleanupWorkspaces = false, deactivate = false } = {}) {
		const swarm = this.store.loadIfExists(rootSessionId);
		if (!swarm) return;

		const toDispose = [];
		for (const member of Object.values(swarm.members)) {
			if (member.name === "coordinator") continue;
			const live = this.liveWorkers.get(member.sessionId);
			if (live) {
				this.liveWorkers.delete(member.sessionId);
				toDispose.push({ member, live });
			}
			if (member.status !== "killed") {
				this.store.updateMember(swarm, member.name, {
					status: cleanupWorkspaces ? "killed" : "stopped",
					...(cleanupWorkspaces ? { killedAt: new Date().toISOString() } : {})
				});
			}
			if (cleanupWorkspaces) {
				await cleanupWorkspace(member);
			}
		}

		await Promise.allSettled(
			toDispose.map(async ({ live }) => {
				try {
					live.handle.agent?.cancel?.({ kind: "parent" }, { keepInbox: false });
				} catch {}
				await live.handle.dispose();
			})
		);

		if (deactivate) {
			this.store.updateSwarm(swarm, { active: false });
		}
	}

	/** Lightweight stall monitor: alerts coordinator once if an active swarm stalls for >90s. */
	async runMonitorTick() {
		const STALL_MS = 90_000;
		const now = Date.now();
		for (const swarm of this.store.swarms.values()) {
			if (!swarm.active || !swarm.monitorEnabled) continue;
			const nonKilledWorkers = Object.values(swarm.members).filter(
				(m) => m.name !== "coordinator" && m.status !== "killed"
			);
			if (nonKilledWorkers.length === 0) continue;

			const anyWorking = Object.values(swarm.members).some((m) => m.status === "working");
			if (anyWorking) continue;

			const lastPost = swarm.board[swarm.board.length - 1];
			if (!lastPost || lastPost.kind === "monitor") continue;
			if (this.monitorLastAlertedPost.get(swarm.rootSessionId) === lastPost.id) continue;

			const ageMs = now - Date.parse(lastPost.timestamp);
			if (!Number.isFinite(ageMs) || ageMs < STALL_MS) continue;

			// Only nudge if the last post was authored by a worker (meaning coordinator might have missed waking or stalled)
			// OR if a brief was posted and nobody replied.
			if (lastPost.author === "coordinator" && lastPost.kind === "post" && lastPost.mentions.length === 0) {
				// Coordinator made a closing statement with no mentions -> likely finished, don't nag.
				continue;
			}

			this.monitorLastAlertedPost.set(swarm.rootSessionId, lastPost.id);
			const coordAgent = this.ctx.agents.get(swarm.rootSessionId);
			if (!coordAgent) continue;

			try {
				await this.postToBoard(
					swarm,
					"monitor",
					`@coordinator Swarm appears idle for >${Math.round(ageMs / 1000)}s since post #${lastPost.id} (by @${lastPost.author}). Check \`swarm({ action: "status" })\` — either unblock/nudge the next worker, merge completed work, or kill finished workers and wrap up with the user.`,
					{ kind: "monitor" }
				);
			} catch {
				// Ignore monitor tick failure.
			}
		}
	}
}
