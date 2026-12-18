// @ts-check
/**
 * Composable `/swarm` skill + `agent/pre-step` activation hook + `/swarm-ctl`
 * zero-token management command for DeepSeek Harness (dsh).
 *
 * Why `/swarm` is registered as a user-invocable skill + `agent/pre-step` hook
 * instead of a `leadingInput` command in `ctx.commands`:
 * - In DSH's composer (`dsh-client-ui-input-trigger`), any `leadingInput` command
 *   puts the draft into `claimed` mode, which suppresses all subsequent `/` popups
 *   and prevents combining with skills like `/engineer`, `/tdd`, or `/hallmark`.
 * - Registering `swarm` as a `userInvocable: true, modelInvocable: false` skill
 *   keeps the composer in `plain` mode so `/swarm` highlights blue and composes
 *   freely in ANY order (`/swarm /engineer ...` AND `/engineer /swarm ...`), while
 *   `modelInvocable: false` ensures the model never self-triggers Swarm unprompted.
 * - Zero-token management subcommands remain available via `/swarm-ctl` AND the
 *   Swarm right-sidebar UI panel (and inline `/swarm stop|clear` also works).
 */

import { boundSummary, makeUserMessage } from "./dsh-compat.js";
import { formatBoardPosts, formatStatusText } from "./tools.js";

const CTL_USAGE =
	"Usage: /swarm-ctl [status | board [N] | post <message> | title <title> | monitor on|off | stop | clear]";

/** Whitespace-bounded `/swarm` token matching DSH's skill gesture grammar. */
export const SWARM_TOKEN_RE = /(?:^|\s)\/swarm(?=\s|$)/g;

/** Strip fenced code blocks and inline code spans before scanning for `/swarm` gestures. */
function stripCodeForSwarmScan(text) {
	return String(text ?? "")
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`[^`\n]+`/g, " ");
}

/**
 * Parse a user message for an inline `/swarm` gesture.
 * Ignores `/swarm` inside fenced code blocks or inline code spans.
 * Returns `null` if `/swarm` is not present.
 */
export function parseInlineSwarmIntent(rawText) {
	const text = String(rawText ?? "");
	const scannable = stripCodeForSwarmScan(text);
	if (!/(?:^|\s)\/swarm(?=\s|$)/.test(scannable)) return null;
	const trimmed = scannable.trim();
	if (/^\/swarm\s+stop$/i.test(trimmed)) return { kind: "stop" };
	if (/^\/swarm\s+clear$/i.test(trimmed)) return { kind: "clear" };
	if (/^\/swarm\s+status$/i.test(trimmed)) return { kind: "status" };

	// Strip `/swarm` token(s) outside code blocks while preserving all other skills (e.g. `/engineer`) and prose.
	const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
	const cleaned = parts
		.map((part, idx) =>
			idx % 2 === 1 ? part : part.replace(/(^|\s)\/swarm(?=\s|$)/g, "$1")
		)
		.join("")
		.replace(/^[ \t]+/, "")
		.trim();
	return { kind: "start", goal: cleaned };
}

/** Extract plain text from ContentBlock[]. */
function extractUserText(content) {
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

/** Check whether a user message carries any non-text attachment blocks (images/files). */
function hasNonTextBlocks(content) {
	if (!Array.isArray(content)) return false;
	return content.some((b) => b && typeof b === "object" && b.type && b.type !== "text");
}

/** Strip auto-injected `<skill_content name="swarm">` messages from a pre-step decision. */
function stripSwarmSkillMessages(messages) {
	if (!Array.isArray(messages) || messages.length === 0) return [];
	return messages.filter(
		(m) => !(m?.source?.kind === "skill-invocation" && m?.source?.name === "swarm")
	);
}

/** Build the compact Coordinator activation notice injected on Swarm start. */
export function buildActivationNotice({ postId, goal }) {
	return makeUserMessage({
		content: [
			{
				type: "text",
				text: [
					`[Swarm Activated — Board #${postId}]`,
					`You are now the Coordinator of this swarm. Do NOT implement the whole task solo.`,
					goal ? `User goal: ${goal}` : `Use the user's message and attachments above as the swarm goal.`,
					``,
					`Action plan:`,
					`1. Do at most 1-2 quick read-only checks if needed to locate key files.`,
					`2. Set a short swarm title with \`swarm({ action: "title", title })\`.`,
					`3. IMMEDIATELY spawn parallel workers via \`swarm({ action: "add", name, brief, workspace })\` — OMIT \`model\` so every worker inherits your active model; use \`workspace: "share"\` for concurrent editors (starts from committed Git HEAD) and \`workspace: "inherit"\` for readers/verifiers.`,
					`4. If the user also invoked other skills (e.g. \`/engineer\`, \`/tdd\`, \`/hallmark\`) in the same prompt, include their key constraints in each worker's \`brief\` (or pass \`fork: "coordinator"\`) so every worker obeys them too.`,
					`5. Call \`swarm({ action: "plan", goal_title, goal_line, plan_tasks, threads })\` so the Swarm Overview UI displays the goal, each worker's task, and work groups.`,
					`6. End your turn immediately after spawning workers — you will be automatically woken when workers post back with \`@coordinator\`.`
				].join("\n")
			}
		],
		source: {
			kind: "swarm-activation",
			form: "notice",
			summary: boundSummary(`Swarm 已启动：${goal || "多智能体协作"}`)
		}
	});
}

/**
 * Register `swarm` as a native user-invocable runtime skill on `ctx.skills`.
 * This enables `/swarm` in the `/` popup menu at ANY position (leading or inline),
 * highlights `/swarm` blue in the composer & chat transcript, and composes freely
 * with `/engineer` or any other skill/plugin without locking the composer.
 * @param {import("@deepseek-ai/cordis").Context} skCtx
 */
export function registerSwarmSkill(skCtx) {
	if (!skCtx.get("skills")?.register) return () => {};
	return skCtx.skills.register({
		name: "swarm",
		description: "Start multi-agent Swarm orchestration (composable with any /skill in any order)",
		source: "bundled",
		invocation: {
			userInvocable: true,
			modelInvocable: false
		},
		content: [
			`# Swarm Multi-Agent Orchestration`,
			`Swarm mode is active for this request. You are the **Coordinator** — orchestrate parallel workers via the \`swarm\` and \`swarm_board\` tools instead of coding everything solo.`,
			`- Split the goal into non-overlapping tasks and spawn parallel workers via \`swarm({ action: "add", name, brief, workspace })\` (omit \`model\` to inherit your active route; use \`workspace: "share"\` for concurrent editors).`,
			`- If other skills were co-invoked alongside \`/swarm\` (e.g. \`/engineer\`, \`/tdd\`), include those guidelines in each worker's \`brief\` so workers follow them too.`,
			`- Publish the Overview layout with \`swarm({ action: "plan", goal_title, goal_line, plan_tasks, threads })\`, then end your turn so workers execute in parallel.`
		].join("\n")
	});
}

/**
 * Register the host `agent/inbox/claimed` + `agent/pre-step` hooks that activate Swarm when:
 * 1. A user message contains `/swarm` anywhere (leading OR inline alongside `/engineer`, etc.), OR
 * 2. The session was armed via the Composer toolbar `Swarm` toggle button (`POST /api/arm`).
 *
 * Ordering with DSH's `ReactLoopAgent.preStep()`:
 * 1. `agent/inbox/claimed` fires synchronously BEFORE `systemPrompt.assemble()`, so recording
 *    pending intent here ensures `swarm:coordinator-policy` IS present on Turn 1 Step 1 (and
 *    absent on inline `/swarm stop|clear`).
 * 2. `agent/pre-step` is registered with `{ prepend: true }` so we run AFTER `await next()`
 *    (which runs `dsh-tool-skill` and any core rejection/abort hooks first):
 *    - If an upstream/downstream hook rejects or aborts, we never mutate swarm state or consume `armed`.
 *    - We strip duplicate/contradictory `<skill_content name="swarm">` messages injected by
 *      `dsh-tool-skill` on `stop`/`clear`/`status` (and deduplicate on `start`).
 * @param {import("@deepseek-ai/cordis").Context} ctx
 * @param {import("./runtime.js").SwarmRuntime} runtime
 * @param {import("./state.js").SwarmStore} store
 */
export function registerSwarmPreStep(ctx, runtime, store) {
	if (!ctx?.on) return () => {};
	const processedUserMsgIds = new Set();
	const trackProcessedId = (id) => {
		if (!id) return;
		processedUserMsgIds.add(id);
		if (processedUserMsgIds.size > 512) {
			const first = processedUserMsgIds.values().next().value;
			if (first !== undefined) processedUserMsgIds.delete(first);
		}
	};

	const disposers = [];

	// 1. Capture pending `/swarm` intent synchronously at claim time (BEFORE systemPrompt.assemble).
	disposers.push(
		ctx.on("agent/inbox/claimed", ({ agent, message }) => {
			if (!agent?.id || message?.source?.kind !== "user") return;
			if (agent.session?.header?.origin === "subagent") return;
			const existing = store.resolveBySessionId(agent.id);
			if (existing && existing.memberName !== "coordinator") return;
			const text = extractUserText(message.content);
			const intent = parseInlineSwarmIntent(text);
			if (intent) {
				runtime.setPendingIntent(agent.id, {
					kind: intent.kind,
					goal: intent.goal ?? "",
					hasAttachments: hasNonTextBlocks(message.content)
				});
			}
		})
	);

	// 2. Wrap `agent/pre-step` with `{ prepend: true }` so `await next()` runs `dsh-tool-skill` first.
	disposers.push(
		ctx.on(
			"agent/pre-step",
			async ({ agent, messages, signal }, next) => {
				try {
					const decision = await next();
					if (decision.kind === "reject" || signal?.aborted) return decision;
					if (!agent?.id || !Array.isArray(messages) || messages.length === 0) return decision;

					// Never trigger Swarm activation from inside a worker/subagent session.
					const isSubagentOrigin = agent.session?.header?.origin === "subagent";
					const existingResolved = store.resolveBySessionId(agent.id);
					if (isSubagentOrigin || (existingResolved && existingResolved.memberName !== "coordinator")) {
						return { ...decision, messages: stripSwarmSkillMessages(decision.messages) };
					}

					// Inspect direct user messages only (same security boundary as `dsh-tool-skill`).
					const userTexts = [];
					const userMsgIds = [];
					let anyNonText = false;
					for (const msg of messages) {
						if (msg?.source?.kind !== "user") continue;
						if (msg.id) userMsgIds.push(msg.id);
						if (hasNonTextBlocks(msg.content)) anyNonText = true;
						const t = extractUserText(msg.content);
						if (t) userTexts.push(t);
					}
					if (userTexts.length === 0 && !anyNonText) return decision;

					const combinedUserText = userTexts.join("\n").trim();
					const inlineIntent = combinedUserText ? parseInlineSwarmIntent(combinedUserText) : null;
					const wasArmed = runtime.isSessionArmed(agent.id);

					if (!inlineIntent && !wasArmed) return decision;

					// Deduplicate if the same user message batch is retried after an earlier partial failure.
					const batchKey = userMsgIds.length > 0 ? `${agent.id}:${userMsgIds.join(",")}` : "";
					if (batchKey && processedUserMsgIds.has(batchKey)) {
						return { ...decision, messages: stripSwarmSkillMessages(decision.messages) };
					}

					const baseMessages = stripSwarmSkillMessages(decision.messages);

					// Handle inline `/swarm stop` or `/swarm clear` typed directly in chat.
					if (inlineIntent && (inlineIntent.kind === "stop" || inlineIntent.kind === "clear")) {
						trackProcessedId(batchKey);
						runtime.setSessionArmed(agent.id, false);
						if (existingResolved) {
							const cleanupWorkspaces = inlineIntent.kind === "clear";
							await runtime.disposeAllWorkersForRoot(existingResolved.swarm.rootSessionId, {
								cleanupWorkspaces,
								deactivate: true
							});
							store.appendPost(existingResolved.swarm, {
								author: "system",
								body: cleanupWorkspaces
									? "Swarm cleared by user via `/swarm clear` (all workers killed & workspaces removed)."
									: "Swarm stopped by user via `/swarm stop`.",
								kind: "system",
								mentions: []
							});
						}
						const notice = makeUserMessage({
							content: [
								{
									type: "text",
									text:
										inlineIntent.kind === "clear"
											? "[Swarm Cleared] All swarm workers have been terminated and isolated workspaces removed. Confirm briefly to the user."
											: "[Swarm Stopped] Live swarm workers have been paused and swarm mode is now inactive. Confirm briefly to the user."
								}
							],
							source: {
								kind: "swarm-activation",
								form: "notice",
								summary: inlineIntent.kind === "clear" ? "Swarm 已清理" : "Swarm 已停止"
							}
						});
						return { ...decision, messages: [...baseMessages, notice] };
					}

					if (inlineIntent && inlineIntent.kind === "status") {
						trackProcessedId(batchKey);
						runtime.setSessionArmed(agent.id, false);
						const statusText = existingResolved
							? formatStatusText(store.snapshot(existingResolved.swarm))
							: "No active swarm in this session.";
						const notice = makeUserMessage({
							content: [
								{ type: "text", text: `[Swarm Status]\n${statusText}\n\nShare this status concisely with the user.` }
							],
							source: {
								kind: "swarm-activation",
								form: "notice",
								summary: "Swarm 状态查询"
							}
						});
						return { ...decision, messages: [...baseMessages, notice] };
					}

					// Bare `/swarm` with no goal text and no attachments -> return status/usage hint instead of spawning boilerplate swarm.
					if (inlineIntent?.kind === "start" && !inlineIntent.goal && !anyNonText && !wasArmed) {
						trackProcessedId(batchKey);
						const statusText = existingResolved
							? formatStatusText(store.snapshot(existingResolved.swarm))
							: "No active swarm in this session yet.";
						const notice = makeUserMessage({
							content: [
								{
									type: "text",
									text: `[Swarm Help]\n${statusText}\n\nTell the user how to start a swarm: \`/swarm <goal>\` (freely combinable with \`/engineer\` or any other skill), or use \`/swarm-ctl\` for zero-token management.`
								}
							],
							source: {
								kind: "swarm-activation",
								form: "notice",
								summary: "Swarm 使用提示"
							}
						});
						return { ...decision, messages: [...baseMessages, notice] };
					}

					// Activate Swarm (either via inline `/swarm <goal>` OR Composer `Swarm` toggle button)!
					trackProcessedId(batchKey);
					runtime.consumeArmed(agent.id);
					const goal =
						(inlineIntent?.kind === "start" ? inlineIntent.goal : combinedUserText) ||
						"Review the user's request and attachments, then orchestrate parallel workers.";

					const swarm = runtime.activateSwarm(agent, { goal });
					const post = store.appendPost(swarm, {
						author: "user",
						body: `@coordinator ${goal}`,
						kind: "post",
						mentions: ["coordinator"]
					});

					const notice = buildActivationNotice({ postId: post.id, goal });
					return { ...decision, messages: [...baseMessages, notice] };
				} finally {
					if (agent?.id) runtime.clearPendingIntent(agent.id);
				}
			},
			{ prepend: true }
		)
	);

	return () => {
		for (const d of disposers) {
			try {
				d();
			} catch {}
		}
	};
}

/** Parse `/swarm-ctl` subcommand. */
function parseSwarmCtlCommand(rawInput) {
	const input = String(rawInput ?? "").trim();
	if (!input) return { kind: "show" };

	const lower = input.toLowerCase();
	if (/^status(?:\s|$)/i.test(input)) {
		if (lower !== "status") return { kind: "invalid", message: "Usage: /swarm-ctl status" };
		return { kind: "status" };
	}
	if (/^stop(?:\s|$)/i.test(input)) {
		if (lower !== "stop") return { kind: "invalid", message: "Usage: /swarm-ctl stop" };
		return { kind: "stop" };
	}
	if (/^clear(?:\s|$)/i.test(input)) {
		if (lower !== "clear") return { kind: "invalid", message: "Usage: /swarm-ctl clear" };
		return { kind: "clear" };
	}
	if (/^board(?:\s|$)/i.test(input)) {
		const rest = input.slice(5).trim();
		if (!rest) return { kind: "board", limit: 15 };
		if (/^\d+$/.test(rest)) {
			const limit = Math.max(1, Math.min(100, Number(rest)));
			return { kind: "board", limit };
		}
		return { kind: "invalid", message: "Usage: /swarm-ctl board [N] (where N is 1-100)" };
	}
	if (/^post(?:\s|$)/i.test(input)) {
		return { kind: "post", message: input.slice(4).trim() };
	}
	if (/^title(?:\s|$)/i.test(input)) {
		return { kind: "title", title: input.slice(5).trim() };
	}
	if (/^monitor(?:\s|$)/i.test(input)) {
		const arg = input.slice(7).trim().toLowerCase();
		return { kind: "monitor", arg };
	}
	return { kind: "start", goal: input };
}

/**
 * Register the zero-token `/swarm-ctl` management command on `ctx.commands`.
 * Keeping the command name as `swarm-ctl` ensures `/swarm` is NEVER claimed
 * as an exclusive leading command and composes freely with all `/skill` tokens.
 * @param {import("@deepseek-ai/cordis").Context} ctx
 * @param {import("./runtime.js").SwarmRuntime} runtime
 * @param {import("./state.js").SwarmStore} store
 */
export function registerSwarmCommand(ctx, runtime, store) {
	return ctx.commands.register({
		name: "swarm-ctl",
		description: "manage an active swarm (status, board, post, title, monitor, stop, clear)",
		input: {
			hint: "[status|board|post <msg>|title <name>|monitor on|off|stop|clear]",
			attachments: true
		},
		async handler(invocation) {
			const attachments = Array.isArray(invocation.attachments) ? invocation.attachments : [];
			let cmd = parseSwarmCtlCommand(invocation.rawInput);
			if (cmd.kind === "show" && attachments.length > 0) {
				cmd = { kind: "start", goal: "Review the attached files and coordinate the task." };
			}
			if (cmd.kind === "invalid") {
				return { kind: "error", text: `${cmd.message}\n${CTL_USAGE}` };
			}
			if (attachments.length > 0 && cmd.kind !== "start") {
				return { kind: "error", text: "Attachments are only supported when starting a swarm." };
			}

			const agent = invocation.agent;
			const isSubagentOrigin = agent.session?.header?.origin === "subagent";
			let resolved = store.resolveBySessionId(agent.id);
			if (!resolved && agent.session?.header?.parentSession) {
				const parentResolved = store.resolveBySessionId(agent.session.header.parentSession);
				if (parentResolved) {
					const foundMember = Object.values(parentResolved.swarm.members).find((m) => m.sessionId === agent.id);
					resolved = {
						swarm: parentResolved.swarm,
						memberName: foundMember?.name ?? "worker"
					};
				}
			}
			const isWorkerSession = isSubagentOrigin || Boolean(resolved && resolved.memberName !== "coordinator");

			if (cmd.kind === "show") {
				if (!resolved) {
					return {
						kind: "success",
						text: `No active swarm in this session.\nTip: Type \`/swarm <goal>\` (freely combinable with \`/engineer\` or any other skill) or toggle the Swarm button in the composer.\n${CTL_USAGE}`
					};
				}
				return {
					kind: "success",
					text: `${formatStatusText(store.snapshot(resolved.swarm))}\n\n${CTL_USAGE}`
				};
			}

			if (cmd.kind === "status") {
				if (!resolved) {
					return { kind: "error", text: `No swarm exists in this session yet.\n${CTL_USAGE}` };
				}
				return { kind: "success", text: formatStatusText(store.snapshot(resolved.swarm)) };
			}

			if (cmd.kind === "board") {
				if (!resolved) {
					return { kind: "error", text: `No swarm exists in this session yet.\n${CTL_USAGE}` };
				}
				return { kind: "success", text: formatBoardPosts(resolved.swarm.board, 0, cmd.limit) };
			}

			if (cmd.kind === "title") {
				if (isWorkerSession) {
					return { kind: "error", text: "Run `/swarm-ctl title` from the root Coordinator session instead." };
				}
				if (!resolved) return { kind: "error", text: "No active swarm to rename." };
				if (!cmd.title) return { kind: "error", text: "Usage: /swarm-ctl title <new title>" };
				store.setTitle(resolved.swarm, cmd.title);
				return { kind: "success", text: `Swarm title updated to "${cmd.title}".` };
			}

			if (cmd.kind === "monitor") {
				if (isWorkerSession) {
					return { kind: "error", text: "Run `/swarm-ctl monitor` from the root Coordinator session instead." };
				}
				if (!resolved) return { kind: "error", text: "No active swarm in this session." };
				if (cmd.arg !== "on" && cmd.arg !== "off") {
					return { kind: "error", text: "Usage: /swarm-ctl monitor on|off" };
				}
				store.updateSwarm(resolved.swarm, { monitorEnabled: cmd.arg === "on" });
				return { kind: "success", text: `Swarm stall monitor turned ${cmd.arg}.` };
			}

			if (cmd.kind === "post") {
				if (!resolved || !resolved.swarm.active) {
					return { kind: "error", text: "No active swarm. Start one with `/swarm <goal>` first." };
				}
				if (!cmd.message) {
					return { kind: "error", text: "Usage: /swarm-ctl post <message with optional @mentions>" };
				}
				const res = await runtime.postToBoard(resolved.swarm, "user", cmd.message, {
					kind: "post",
					signal: invocation.signal
				});
				const errText = res.errors.length > 0 ? ` Delivery errors: ${res.errors.join("; ")}` : "";
				return {
					kind: "success",
					text: `Posted #${res.post.id} on the swarm board.${
						res.woken.length > 0 ? ` Woken: ${res.woken.map((w) => `@${w}`).join(", ")}.` : ""
					}${errText}`
				};
			}

			if (cmd.kind === "stop" || cmd.kind === "clear") {
				if (isWorkerSession) {
					return {
						kind: "error",
						text: "You are viewing a worker session. Run `/swarm-ctl stop` or `/swarm-ctl clear` from the root Coordinator session instead."
					};
				}
				if (!resolved) {
					runtime.setSessionArmed(agent.id, false);
					return { kind: "success", text: "No swarm is running in this session." };
				}
				const cleanupWorkspaces = cmd.kind === "clear";
				await runtime.disposeAllWorkersForRoot(resolved.swarm.rootSessionId, {
					cleanupWorkspaces,
					deactivate: true
				});
				store.appendPost(resolved.swarm, {
					author: "system",
					body: cleanupWorkspaces
						? "Swarm cleared by user (all workers killed and isolated workspaces removed)."
						: "Swarm stopped by user (live workers paused; board history preserved).",
					kind: "system",
					mentions: []
				});
				return {
					kind: "success",
					text: cleanupWorkspaces
						? "Swarm cleared: all workers stopped and isolated workspaces removed."
						: "Swarm stopped: live workers paused and board history preserved."
				};
			}

			// Fallback: `/swarm-ctl <goal>` also works to start a swarm directly.
			if (isWorkerSession) {
				return {
					kind: "error",
					text: "You are viewing a worker/subagent session. Start a swarm from the root Coordinator session instead."
				};
			}

			const swarm = runtime.activateSwarm(agent, { goal: cmd.goal });
			const post = store.appendPost(swarm, {
				author: "user",
				body: `@coordinator ${cmd.goal}`,
				kind: "post",
				mentions: ["coordinator"]
			});

			const notice = buildActivationNotice({ postId: post.id, goal: cmd.goal });
			if (attachments.length > 0) {
				// Follow dsh-command-goal: submit user attachments as a `source.kind = "user"` message
				// so chat renders them as normal user attachments rather than hiding them inside an inject notice.
				agent.followup(
					makeUserMessage({
						content: [
							...attachments,
							{ type: "text", text: `Reference attachments for Swarm goal: ${cmd.goal}` }
						],
						source: { kind: "user" }
					})
				);
			}
			agent.followup(notice);

			return {
				kind: "success",
				text: `Swarm started ("${swarm.title}").\nCoordinator has been woken with your goal.\nTip: You can also type \`/swarm\` freely alongside \`/engineer\` or any other skill.`
			};
		}
	});
}
