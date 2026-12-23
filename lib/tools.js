// @ts-check
/**
 * Model-facing tools (`swarm` and `swarm_board`) and dynamic Coordinator
 * system-prompt section for active swarm sessions.
 */

import { formatModelRoute, parentAgentOptionsForDelegation } from "./dsh-compat.js";

function compactTokens(n) {
	if (!Number.isFinite(n) || n <= 0) return "";
	if (n < 1000) return `${n} tok`;
	if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k tok`;
	return `${(n / 1_000_000).toFixed(2)}M tok`;
}

/** Render the current roster status table as concise markdown text (with live phase/tools/tokens). */
export function formatStatusText(snapshot) {
	if (!snapshot) return "No swarm state found for this session.";
	const lines = [
		`Swarm: ${snapshot.title || "(untitled)"}`,
		`Active: ${snapshot.active ? "yes" : "no"} | Monitor: ${snapshot.monitorEnabled ? "on" : "off"} | Board posts: ${snapshot.board.length}${
			snapshot.channels?.length > 1
				? ` | Channels: ${snapshot.channels.map((c) => `#${c.name}${c.archived ? "(archived)" : ""}`).join(", ")}`
				: ""
		}`,
		``,
		`Roster:`
	];
	for (const m of snapshot.members) {
		const route = formatModelRoute(m.provider, m.model);
		const ws =
			m.workspaceMode === "inherit"
				? "inherit"
				: `${m.workspaceMode} (${m.branchName || m.workspacePath})`;
		const extras = [];
		const live = m.live;
		if (live && m.status === "working") {
			if (live.activeTools?.length > 0) {
				const t = live.activeTools[0];
				extras.push(`phase:tool(${t.name})`);
			} else if (live.phase && live.phase !== "idle") {
				extras.push(`phase:${live.phase}`);
			}
			if (live.step > 0) extras.push(`step:${live.step}`);
		}
		if (live?.tokens?.total > 0) extras.push(compactTokens(live.tokens.total));
		if (live?.speed?.tps > 0) extras.push(`${live.speed.estimated ? "~" : ""}${live.speed.tps} t/s`);
		if (m.donePostId) extras.push(`done:#${m.donePostId}`);
		if (m.channels && m.channels.length > 1) extras.push(`ch:${m.channels.map((c) => `#${c}`).join(",")}`);
		if (m.addedBy && m.name !== "coordinator") extras.push(`by:${m.addedBy}`);
		if (m.helpers.length > 0) extras.push(`helpers:[${m.helpers.join(",")}]`);
		if (live?.lastError) extras.push(`err:${live.lastError.slice(0, 80)}`);
		lines.push(
			`- ${m.name} [${m.status}] | model: ${route} | workspace: ${ws}${extras.length ? ` | ${extras.join(" | ")}` : ""}`
		);
	}
	return lines.join("\n");
}

/** Format recent board posts cleanly for reading (with optional channel filtering). */
export function formatBoardPosts(posts, sinceId = 0, limit = 30, channelFilter = "*") {
	const filtered = posts
		.filter((p) => {
			if (p.id <= sinceId) return false;
			if (!channelFilter || channelFilter === "*") return true;
			const ch = p.channel || "main";
			return ch === channelFilter;
		})
		.slice(-Math.max(1, Math.min(100, limit)));
	if (filtered.length === 0) {
		return sinceId > 0 ? `(no new posts since #${sinceId})` : "(message board is empty)";
	}
	return filtered
		.map((p) => {
			const ch = p.channel && p.channel !== "main" ? ` #${p.channel}` : "";
			const mentions = p.mentions.length > 0 ? ` → ${p.mentions.map((m) => `@${m}`).join(" ")}` : "";
			return `[#${p.id}${ch} ${p.timestamp}] @${p.author}${mentions} (${p.kind}${p.isDone ? ", done" : ""}):\n${p.body}`;
		})
		.join("\n\n---\n\n");
}

/** Build the coordinator prompt section shown only when a session has an active swarm. */
function buildCoordinatorPrompt(snapshot) {
	const activeWorkers = snapshot.members.filter((m) => m.name !== "coordinator" && m.status !== "killed");
	const rosterSummary =
		activeWorkers.length === 0
			? "(no workers added yet)"
			: activeWorkers
					.map((w) => `\`${w.name}\` (${w.status}${w.donePostId ? `, done #${w.donePostId}` : ""}, ${w.workspaceMode})`)
					.join(", ");

	return [
		`# Active Swarm Coordinator Mode`,
		`You are the **coordinator** of an active multi-agent swarm ("${snapshot.title}").`,
		snapshot.goal ? `- Goal: ${snapshot.goal}` : "",
		`- Active workers: ${rosterSummary}`,
		`- Shared board posts so far: ${snapshot.board.length}`,
		``,
		`## Strict Delegation & Overview Rules`,
		`1. **Delegate first, keep Coordinator turns short.** Do NOT code, run long builds/tests, or do deep investigations solo — even investigations, reviews, builds, and mid-swarm follow-ups belong on workers. Do at most 1-2 quick read-only checks to orient yourself, then IMMEDIATELY split the work into non-colliding pieces and spawn parallel workers via \`swarm({ action: "add", name, brief, workspace, fork, n, tasks, channels })\`. Include a verifier worker for every 2-4 authors. Only edit files directly for tiny final merge glue after workers finish.`,
		`2. **Publish the Overview plan (\`swarm_pane\`).** Right after spawning workers (or when adding/moving work), call \`swarm({ action: "plan", goal_title, goal_line, plan_tasks, threads })\`, e.g.: \`swarm({ action: "plan", goal_title: "Ship Auth Refactor", goal_line: "Migrate tokens and verify flows", plan_tasks: [{ name: "backend", label: "Implement JWT refresh" }, { name: "verifier", label: "Run integration tests" }], threads: [{ id: "core", title: "Auth & Tests", goal: "End-to-end token refresh", tasks: ["backend", "verifier"] }] })\`.`,
		`3. **Brief completeness & workspace isolation:** cold workers see ZERO parent chat history — their \`brief\` is everything they receive (or pass \`fork: "coordinator"\` / \`"<member>"\` when warm context helps). Use \`workspace: "share"\` (git worktree) or \`"branch"\` (isolated clone) for concurrent editors; note both start from committed Git \`HEAD\` (uncommitted working-tree changes are NOT included). Use \`workspace: "inherit"\` for read-only researchers/verifiers or non-overlapping files.`,
		`4. **Model pinning (inherit by default):** ALWAYS omit \`model\` in \`swarm.add\` so every worker inherits your exact current model/provider. NEVER call \`swarm({ action: "models" })\` or switch to another provider/model on your own unless the user explicitly asks for a different model (other configured providers may have zero balance).`,
		`5. **Event-driven sleep & \`@mention\` discipline:** \`@name\` is a wakeup doorbell, NEVER a courtesy CC or "thanks/received" reply — waking a finished worker wastes tokens. Never reply to \`@monitor\` or \`@system\` on the board. Instruct workers to tag final completion posts with \`[done]\` (e.g. \`@coordinator [done] ...\`), cite earlier posts by \`#id\`, and flag UI screenshots as \`Screenshot: <absolute path> | <caption <=10 words>\`. NEVER busy-wait or poll — end your turn right after spawning workers or posting assignments.`,
		`6. **Channels for large swarms:** if spawning >6 workers or 2+ independent areas, optionally create area channels via \`swarm({ action: "channel", op: "create", channel, topic })\` and pass \`channels: ["<area>"]\` to \`add\`.`,
		`7. **Safe cleanup & finish:** inspect/merge each worker's changes before calling \`swarm({ action: "kill", name })\` (permanent; deletes \`share\`/\`branch\` workspaces). When the entire job is finished, post a closing \`[done] <summary>\` with no \`@mention\` so the stall monitor goes dormant.`
	]
		.filter(Boolean)
		.join("\n");
}

/**
 * Register the `swarm` and `swarm_board` tools plus dynamic Coordinator
 * prompt section on the Cordis context.
 * @param {import("@deepseek-ai/cordis").Context} ctx
 * @param {import("./runtime.js").SwarmRuntime} runtime
 * @param {import("./state.js").SwarmStore} store
 */
export function registerSwarmTools(ctx, runtime, store) {
	const disposers = [];

	disposers.push(
		ctx.tools.register({
			name: "swarm",
			host: "independent",
			description:
				"Manage the multi-agent swarm working on the shared message board. ONLY call this tool when the user explicitly invoked `/swarm` or this session already has an active swarm. Actions: `add` spawns a named worker (or `<name>-1`..`<name>-<k>` via `n` or `tasks`) and posts `brief` on the board as an @mention; `status` lists every member, live phase/tool/tokens, model, workspace, and state; `plan` updates the Swarm UI Overview (goal, per-worker short tasks, outcome threads); `channel` manages area channels (`create`/`list`/`subscribe`/`unsubscribe`/`archive`); `models` lists available provider/model routes; `model` switches a member's model keeping its conversation history; `kill` permanently terminates a worker (or numbered group) and deletes its `share`/`branch` workspace; `title` names the swarm.",
			parameters: {
				type: "object",
				additionalProperties: false,
				required: ["action"],
				properties: {
					action: {
						type: "string",
						enum: ["status", "models", "add", "model", "kill", "title", "plan", "channel"],
						description: "Action: status, models, add, model, kill, title, plan, or channel."
					},
					name: {
						type: "string",
						description:
							"Worker roster name for `add`, `model`, `kill` (or group base name), or `channel` subscribe/unsubscribe (lowercase, 1-24 chars [a-z0-9_-], not all/coordinator/monitor)."
					},
					brief: {
						type: "string",
						description: "Public assignment brief for `add`: what the worker owns and what done looks like."
					},
					model: {
						type: "string",
						description:
							"Model route (`provider/model`) for `add` or `model`. Leave UNSET by default so the worker runs on your own current model — ONLY set this when the user explicitly requests a different model or when recovering from a quota/balance error."
					},
					fallbacks: {
						type: "array",
						items: { type: "string" },
						description:
							"Optional ordered fallback model routes for `add` if the pinned model hits balance/quota/rate-limit errors."
					},
					reason: {
						type: "string",
						description: "Optional reason for `model` switch."
					},
					n: {
						type: "integer",
						description: "Number of homogeneous worker copies to spawn (`<name>-1`..`<name>-<n>`) for `add`."
					},
					tasks: {
						type: "array",
						items: { type: "string" },
						description: "For `add`: array of per-worker task slices (`<name>-1`..`<name>-<len>`)."
					},
					plan_tasks: {
						type: "array",
						items: {
							type: "object",
							additionalProperties: false,
							required: ["name", "label"],
							properties: {
								name: { type: "string", description: "Worker roster name." },
								label: { type: "string", description: "Concise 3-8 word task label." }
							}
						},
						description: "For `plan`: list of `{ name, label }` describing each worker's concise Overview task."
					},
					fork: {
						type: "string",
						description:
							"Optional roster name (e.g. `coordinator` or another worker) whose conversation history the new worker forks from."
					},
					workspace: {
						type: "string",
						enum: ["inherit", "share", "branch"],
						description:
							"Workspace mode for `add`: `inherit` (shared cwd), `share` (git worktree), or `branch` (isolated git clone)."
					},
					channels: {
						type: "array",
						items: { type: "string" },
						description: "Optional area channels for `add` (every worker is always in `main`)."
					},
					title: {
						type: "string",
						description: "Short human-readable title for the swarm (`title` action, coordinator only)."
					},
					goal_title: {
						type: "string",
						description: "For `plan`: short Overview goal title (4-8 words)."
					},
					goal_line: {
						type: "string",
						description: "For `plan`: concise 1-line Overview goal summary (<=15 words)."
					},
					threads: {
						type: "array",
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								id: { type: "string" },
								title: { type: "string" },
								goal: { type: "string" },
								tasks: { type: "array", items: { type: "string" } }
							}
						},
						description:
							"For `plan`: 1-6 outcome-oriented work groups `{ id, title, goal, tasks: [workerName, ...] }`."
					},
					op: {
						type: "string",
						enum: ["create", "list", "subscribe", "unsubscribe", "archive"],
						description: "For `channel`: operation to perform."
					},
					channel: {
						type: "string",
						description: "For `channel`: channel name without `#` (e.g. `backend`, `ui`)."
					},
					topic: {
						type: "string",
						description: "For `channel` op `create`: short channel description."
					},
					all: {
						type: "boolean",
						description: "For `models`: list all configured models instead of the first 30."
					}
				}
			},
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{ type: "text", text: String(value ?? "") }]
			},
			async execute(args, exec) {
				const caller = exec.agent;
				if (!caller) throw new Error("swarm tool requires a calling agent.");
				if (!args || typeof args !== "object" || Array.isArray(args)) {
					throw new Error("swarm tool requires a valid JSON object of arguments.");
				}
				const assertOptString = (val, field) => {
					if (val !== undefined && typeof val !== "string") {
						throw new Error(`\`${field}\` must be a string.`);
					}
				};
				const assertOptStringArray = (val, field) => {
					if (val !== undefined && (!Array.isArray(val) || !val.every((x) => typeof x === "string"))) {
						throw new Error(`\`${field}\` must be an array of strings.`);
					}
				};
				assertOptString(args.name, "name");
				assertOptString(args.brief, "brief");
				assertOptString(args.model, "model");
				assertOptString(args.reason, "reason");
				assertOptString(args.fork, "fork");
				assertOptString(args.workspace, "workspace");
				assertOptString(args.title, "title");
				assertOptString(args.goal_title, "goal_title");
				assertOptString(args.goal_line, "goal_line");
				assertOptString(args.op, "op");
				assertOptString(args.channel, "channel");
				assertOptString(args.topic, "topic");
				assertOptStringArray(args.fallbacks, "fallbacks");
				assertOptStringArray(args.tasks, "tasks");
				assertOptStringArray(args.channels, "channels");
				if (args.n !== undefined && (!Number.isInteger(args.n) || args.n < 1 || args.n > 12)) {
					throw new Error("`n` must be an integer between 1 and 12.");
				}
				if (args.all !== undefined && typeof args.all !== "boolean") {
					throw new Error("`all` must be a boolean.");
				}
				if (args.plan_tasks !== undefined) {
					if (
						!Array.isArray(args.plan_tasks) ||
						!args.plan_tasks.every(
							(pt) =>
								pt &&
								typeof pt === "object" &&
								!Array.isArray(pt) &&
								typeof pt.name === "string" &&
								typeof pt.label === "string"
						)
					) {
						throw new Error("`plan_tasks` must be an array of `{ name: string, label: string }`.");
					}
				}
				if (args.threads !== undefined) {
					if (
						!Array.isArray(args.threads) ||
						!args.threads.every(
							(th) =>
								th &&
								typeof th === "object" &&
								!Array.isArray(th) &&
								(th.tasks === undefined ||
									(Array.isArray(th.tasks) && th.tasks.every((t) => typeof t === "string")))
						)
					) {
						throw new Error("`threads` must be an array of thread objects.");
					}
				}

				switch (args.action) {
					case "status": {
						const { swarm } = runtime.requireSwarmContext(caller);
						return formatStatusText(store.snapshot(swarm));
					}

					case "models": {
						runtime.requireSwarmContext(caller);
						const list = await runtime.listAvailableModels(args.all === true);
						if (list.length === 0) return "(no LLM models advertised by registered providers)";
						const active = parentAgentOptionsForDelegation(caller);
						const activeProvider = active.provider ?? "";
						const activeModel = active.model ?? "";
						const sorted = [...list].sort((a, b) => {
							const aIsActive = a.provider === activeProvider && a.model === activeModel ? 1 : 0;
							const bIsActive = b.provider === activeProvider && b.model === activeModel ? 1 : 0;
							if (aIsActive !== bIsActive) return bIsActive - aIsActive;
							const aSameProv = a.provider === activeProvider ? 1 : 0;
							const bSameProv = b.provider === activeProvider ? 1 : 0;
							return bSameProv - aSameProv;
						});
						const lines = sorted.map((m) => {
							const label = formatModelRoute(m.provider, m.model);
							const isActive = m.provider === activeProvider && m.model === activeModel;
							const display =
								m.displayName && m.displayName !== m.model && m.displayName !== label
									? ` (${m.displayName})`
									: "";
							return `- ${label}${display}${isActive ? "  ★ [current active route — omit `model` to inherit]" : ""}`;
						});
						return `Tip: Omit \`model\` in \`swarm.add\` to inherit your active working route (${formatModelRoute(activeProvider, activeModel)}). Only pin another provider if you know it has quota.\n\n${lines.join("\n")}`;
					}

					case "title": {
						const { swarm, memberName } = runtime.requireSwarmContext(caller);
						if (memberName !== "coordinator") {
							throw new Error("Only the coordinator may change the swarm title.");
						}
						const nextTitle = String(args.title ?? "").trim();
						if (!nextTitle) throw new Error('`title` must be non-empty for action "title".');
						store.setTitle(swarm, nextTitle);
						return `Swarm title set to "${nextTitle}".`;
					}

					case "plan": {
						return runtime.setPlan(caller, args);
					}

					case "channel": {
						return runtime.manageChannel(caller, args);
					}

					case "add": {
						const created = await runtime.addWorkers(caller, args, exec.signal);
						const lines = created.map((m) => {
							const route = formatModelRoute(m.provider, m.model);
							const ws =
								m.workspaceMode === "inherit"
									? "inherit"
									: `${m.workspaceMode} @ ${m.workspacePath} (branch ${m.branchName})`;
							const chs = m.channels?.length > 1 ? `, channels: ${m.channels.map((c) => `#${c}`).join(",")}` : "";
							return `- @${m.name} [model: ${route}, workspace: ${ws}${chs}]`;
						});
						return `Spawned ${created.length} worker(s) and posted brief(s) to the board:\n${lines.join("\n")}`;
					}

					case "model": {
						const res = await runtime.switchMemberModel(
							caller,
							{ name: args.name, model: args.model, reason: args.reason },
							exec.signal
						);
						return `Switched @${res.member} to ${res.route} (board notice #${res.postId}).`;
					}

					case "kill": {
						if (!args.name) throw new Error('`name` is required for action "kill".');
						const killed = await runtime.killWorker(caller, args.name);
						const arr = Array.isArray(killed) ? killed : [killed];
						return arr
							.map(
								(k) =>
									`Worker @${k.name} has been permanently killed.${
										k.workspaceMode !== "inherit" ? ` Cleaned up ${k.workspaceMode} workspace.` : ""
									}`
							)
							.join("\n");
					}

					default:
						throw new Error(`Unknown swarm action: ${String(args.action)}`);
				}
			}
		})
	);

	disposers.push(
		ctx.tools.register({
			name: "swarm_board",
			host: "independent",
			description:
				"Read or post messages on the swarm's shared public message board. Use `@name` (e.g. `@coordinator`, `@worker-1`, `@#channel`, or `@all`) in your post to wake specific teammates; unmentioned teammates remain asleep at zero token cost. Prefix final completion posts with `[done]` after the `@mention`.",
			parameters: {
				type: "object",
				additionalProperties: false,
				required: ["action"],
				properties: {
					action: {
						type: "string",
						enum: ["post", "read"],
						description: "`post` publishes a message and wakes @mentioned teammates; `read` returns recent board posts."
					},
					message: {
						type: "string",
						description: "Markdown message body for `post`. Include `@name` to wake teammates."
					},
					channel: {
						type: "string",
						description: "Optional channel name (without `#`). For `read`, use `*` for all channels."
					},
					since_id: {
						type: "integer",
						description: "For `read`: only return posts with id greater than this number."
					},
					limit: {
						type: "integer",
						description: "For `read`: maximum number of recent posts to return (default 20, max 100)."
					}
				}
			},
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{ type: "text", text: String(value ?? "") }]
			},
			async execute(args, exec) {
				const caller = exec.agent;
				if (!caller) throw new Error("swarm_board requires a calling agent.");
				if (!args || typeof args !== "object" || Array.isArray(args)) {
					throw new Error("swarm_board tool requires a valid JSON object of arguments.");
				}
				if (args.message !== undefined && typeof args.message !== "string") {
					throw new Error("`message` must be a string.");
				}
				if (args.channel !== undefined && typeof args.channel !== "string") {
					throw new Error("`channel` must be a string.");
				}
				if (args.since_id !== undefined && (!Number.isInteger(args.since_id) || args.since_id < 0)) {
					throw new Error("`since_id` must be a non-negative integer.");
				}
				if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) {
					throw new Error("`limit` must be an integer between 1 and 100.");
				}
				const { swarm, memberName } = runtime.requireSwarmContext(caller);

				if (args.action === "read") {
					const sinceId = args.since_id ?? 0;
					const limit = args.limit ?? 20;
					const chFilter = args.channel ? args.channel.replace(/^#/, "").toLowerCase() : "*";
					return formatBoardPosts(swarm.board, sinceId, limit, chFilter);
				}

				if (args.action === "post") {
					if (typeof args.message !== "string" || !args.message.trim()) {
						throw new Error('`message` must be a non-empty string for action "post".');
					}
					const result = await runtime.postToBoard(swarm, memberName, args.message, {
						kind: "post",
						channel: args.channel,
						signal: exec.signal
					});
					const wokenText =
						result.woken.length > 0
							? `Woken: ${result.woken.map((w) => `@${w}`).join(", ")}.`
							: "No teammates woken (no active @mentions).";
					const errText =
						result.errors.length > 0 ? ` Delivery errors: ${result.errors.join("; ")}` : "";
					return `Posted #${result.post.id}${
						result.post.channel && result.post.channel !== "main" ? ` in #${result.post.channel}` : ""
					} on swarm board. ${wokenText}${errText}`;
				}

				throw new Error(`Unknown swarm_board action: ${String(args.action)}`);
			}
		})
	);

	return disposers;
}

/**
 * Register the dynamic Coordinator prompt section on a context that injects `systemPrompt`.
 * Contributes nothing to non-swarm chats.
 *
 * Uses `interpolate: false` so user goals/titles containing `{{...}}` template syntax
 * (e.g. GitHub Actions `${{ secrets.X }}`, Vue/Jinja templates) never crash `dsh-system-prompt`.
 * Also checks `runtime.getPendingIntent()` / `runtime.isSessionArmed()` because DSH runs
 * `systemPrompt.assemble()` BEFORE `agent/pre-step`, guaranteeing Turn 1 Step 1 has Coordinator
 * instructions and `/swarm stop|clear` suppresses them immediately.
 * @param {import("@deepseek-ai/cordis").Context} spCtx
 * @param {import("./state.js").SwarmStore} store
 * @param {import("./runtime.js").SwarmRuntime} [runtime]
 */
export function registerCoordinatorPrompt(spCtx, store, runtime) {
	return spCtx.systemPrompt.section({
		name: "swarm:coordinator-policy",
		order: 605,
		interpolate: false,
		text: (assembleCtx) => {
			const agent = assembleCtx.agent;
			if (!agent?.id) return "";
			if (agent.session?.header?.origin === "subagent") return "";
			const pending = runtime?.getPendingIntent?.(agent.id) ?? null;
			if (pending?.kind === "stop" || pending?.kind === "clear") {
				return "";
			}
			const resolved = store.resolveBySessionId(agent.id);
			if (resolved && resolved.memberName !== "coordinator") {
				return "";
			}
			if (resolved && resolved.swarm.active) {
				return buildCoordinatorPrompt(store.snapshot(resolved.swarm));
			}
			const isStarting =
				(pending?.kind === "start" && (Boolean(pending.goal) || Boolean(pending.hasAttachments))) ||
				Boolean(runtime?.isSessionArmed?.(agent.id));
			if (isStarting) {
				const pendingGoal = pending?.goal || "";
				return buildCoordinatorPrompt({
					title: pendingGoal ? pendingGoal.slice(0, 72) : "(starting swarm)",
					goal: pendingGoal,
					active: true,
					monitorEnabled: true,
					members: [{ name: "coordinator", status: "working", workspaceMode: "inherit" }],
					board: []
				});
			}
			return "";
		}
	});
}
