// @ts-check
/**
 * Model-facing tools (`swarm` and `swarm_board`) and dynamic Coordinator
 * system-prompt section for active swarm sessions.
 */

import { formatModelRoute, parentAgentOptionsForDelegation } from "./dsh-compat.js";

/** Render the current roster status table as concise markdown text. */
export function formatStatusText(snapshot) {
	if (!snapshot) return "No swarm state found for this session.";
	const lines = [
		`Swarm: ${snapshot.title || "(untitled)"}`,
		`Active: ${snapshot.active ? "yes" : "no"} | Monitor: ${snapshot.monitorEnabled ? "on" : "off"} | Board posts: ${snapshot.board.length}`,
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
		if (m.addedBy && m.name !== "coordinator") extras.push(`by:${m.addedBy}`);
		if (m.helpers.length > 0) extras.push(`helpers:[${m.helpers.join(",")}]`);
		lines.push(
			`- ${m.name} [${m.status}] | model: ${route} | workspace: ${ws}${extras.length ? ` | ${extras.join(" ")}` : ""}`
		);
	}
	return lines.join("\n");
}

/** Format recent board posts cleanly for reading. */
export function formatBoardPosts(posts, sinceId = 0, limit = 30) {
	const filtered = posts.filter((p) => p.id > sinceId).slice(-Math.max(1, Math.min(100, limit)));
	if (filtered.length === 0) {
		return sinceId > 0 ? `(no new posts since #${sinceId})` : "(message board is empty)";
	}
	return filtered
		.map((p) => {
			const mentions = p.mentions.length > 0 ? ` → ${p.mentions.map((m) => `@${m}`).join(" ")}` : "";
			return `[#${p.id} ${p.timestamp}] @${p.author}${mentions} (${p.kind}):\n${p.body}`;
		})
		.join("\n\n---\n\n");
}

/** Build the coordinator prompt section shown only when a session has an active swarm. */
function buildCoordinatorPrompt(snapshot) {
	const activeWorkers = snapshot.members.filter((m) => m.name !== "coordinator" && m.status !== "killed");
	const rosterSummary =
		activeWorkers.length === 0
			? "(no workers added yet)"
			: activeWorkers.map((w) => `\`${w.name}\` (${w.status}, ${w.workspaceMode})`).join(", ");

	return [
		`# Active Swarm Coordinator Mode`,
		`You are the **coordinator** of an active multi-agent swarm ("${snapshot.title}").`,
		snapshot.goal ? `- Goal: ${snapshot.goal}` : "",
		`- Active workers: ${rosterSummary}`,
		`- Shared board posts so far: ${snapshot.board.length}`,
		``,
		`## Strict Delegation Rules`,
		`1. **Delegate first, do NOT code solo.** Your primary job is orchestration: do at most 1-2 quick read-only checks to orient yourself, then IMMEDIATELY split the work and spawn parallel workers via \`swarm({ action: "add", name, brief, workspace, model, fork, n, tasks })\`. Only edit files directly for tiny final integration/merge glue after workers finish.`,
		`2. **Choose workspace isolation wisely:** use \`workspace: "share"\` (git worktree) or \`"branch"\` (isolated clone) when workers edit/build concurrently so they never collide; keep \`workspace: "inherit"\` for read-only researchers/verifiers or strictly non-overlapping file sets.`,
		`3. **Model pinning (inherit by default):** ALWAYS omit \`model\` in \`swarm.add\` so every worker inherits your exact current model/provider. NEVER call \`swarm({ action: "models" })\` or switch to another provider/model on your own unless the user explicitly asks for a different model (other configured providers may have zero balance).`,
		`4. **Event-driven sleep:** every brief is posted publicly on the message board as an \`@mention\` that wakes the worker immediately. Unmentioned teammates sleep at zero token cost. NEVER busy-wait or poll — end your turn right after spawning workers or posting assignments, and you will automatically wake when workers post back mentioning \`@coordinator\`.`,
		`5. **Safe cleanup:** inspect/merge each worker's changes before calling \`swarm({ action: "kill", name })\`, because \`kill\` is permanent and deletes \`share\`/\`branch\` workspaces.`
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
			description:
				"Manage the multi-agent swarm working on the shared message board. ONLY call this tool when the user explicitly invoked `/swarm` or this session already has an active swarm. Actions: `add` spawns a named worker (or `<name>-1`..`<name>-<k>` via `n` or `tasks`) and posts `brief` on the board as an @mention; `status` lists every member, model, workspace, and live state (`working`/`waiting`/`stopped`/`killed`); `models` lists available provider/model routes; `model` switches a member's model keeping its conversation history; `kill` permanently terminates a worker and deletes its `share`/`branch` workspace; `title` names the swarm.",
			parameters: {
				type: "object",
				additionalProperties: false,
				required: ["action"],
				properties: {
					action: {
						type: "string",
						enum: ["status", "models", "add", "model", "kill", "title"],
						description: "Action to perform: status, models, add, model, kill, or title."
					},
					name: {
						type: "string",
						description:
							"Worker roster name for `add`, `model`, or `kill` (lowercase, 1-24 chars [a-z0-9_-], not all/coordinator/coordinator-*)."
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
							"Optional ordered fallback model routes for `add` if the pinned model hits balance/quota/rate-limit errors (automatically falls back to coordinator's active model as final safety net)."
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
						description:
							"Per-worker task targets for `add` when spawning a sharded group (`<name>-1`..`<name>-<len>`)."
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
					title: {
						type: "string",
						description: "Short human-readable title for the swarm (`title` action, coordinator only)."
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

				switch (args.action) {
					case "status": {
						const { swarm } = runtime.requireSwarmContext(caller);
						return formatStatusText(store.snapshot(swarm));
					}

					case "models": {
						runtime.requireSwarmContext(caller);
						const list = await runtime.listAvailableModels(Boolean(args.all));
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

					case "add": {
						const created = await runtime.addWorkers(caller, args, exec.signal);
						const lines = created.map((m) => {
							const route = formatModelRoute(m.provider, m.model);
							const ws =
								m.workspaceMode === "inherit"
									? "inherit"
									: `${m.workspaceMode} @ ${m.workspacePath} (branch ${m.branchName})`;
							return `- @${m.name} [model: ${route}, workspace: ${ws}]`;
						});
						return `Spawned ${created.length} worker(s) and posted brief(s) to the board:\n${lines.join("\n")}`;
					}

					case "model": {
						if (!args.model) throw new Error('`model` is required for action "model".');
						const res = await runtime.switchMemberModel(
							caller,
							{ name: args.name, model: args.model, reason: args.reason },
							exec.signal
						);
						return `Switched @${res.member} to ${res.provider}/${res.model} (board notice #${res.postId}).`;
					}

					case "kill": {
						if (!args.name) throw new Error('`name` is required for action "kill".');
						const killed = await runtime.killWorker(caller, args.name);
						return `Worker @${killed.name} has been permanently killed.${
							killed.workspaceMode !== "inherit"
								? ` Cleaned up ${killed.workspaceMode} workspace.`
								: ""
						}`;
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
			description:
				"Read or post messages on the swarm's shared public message board. Use `@name` (e.g. `@coordinator`, `@worker-1`, or `@all`) in your post to wake specific teammates; unmentioned teammates remain asleep at zero token cost.",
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
				const { swarm, memberName } = runtime.requireSwarmContext(caller);

				if (args.action === "read") {
					const sinceId = Number.isFinite(Number(args.since_id)) ? Math.trunc(Number(args.since_id)) : 0;
					const limit = Number.isFinite(Number(args.limit)) ? Math.trunc(Number(args.limit)) : 20;
					return formatBoardPosts(swarm.board, sinceId, limit);
				}

				if (args.action === "post") {
					const result = await runtime.postToBoard(swarm, memberName, args.message, {
						kind: "post",
						signal: exec.signal
					});
					const wokenText =
						result.woken.length > 0
							? `Woken: ${result.woken.map((w) => `@${w}`).join(", ")}.`
							: "No teammates woken (no active @mentions).";
					const errText =
						result.errors.length > 0 ? ` Delivery errors: ${result.errors.join("; ")}` : "";
					return `Posted #${result.post.id} on swarm board. ${wokenText}${errText}`;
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
 * @param {import("@deepseek-ai/cordis").Context} spCtx
 * @param {import("./state.js").SwarmStore} store
 */
export function registerCoordinatorPrompt(spCtx, store) {
	return spCtx.systemPrompt.section({
		name: "swarm:coordinator-policy",
		order: 605,
		text: (assembleCtx) => {
			const agent = assembleCtx.agent;
			if (!agent?.id) return "";
			const resolved = store.resolveBySessionId(agent.id);
			if (!resolved || !resolved.swarm.active || resolved.memberName !== "coordinator") {
				return "";
			}
			return buildCoordinatorPrompt(store.snapshot(resolved.swarm));
		}
	});
}
