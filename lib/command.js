// @ts-check
/**
 * Human-facing `/swarm` slash command registered on `ctx.commands`.
 *
 * Usage:
 *   /swarm <goal>           Activate Swarm mode as Coordinator and kick off orchestration
 *   /swarm                  Show current swarm status & usage
 *   /swarm status           Show roster, models, workspaces, and board count
 *   /swarm board [N]        Show the latest N message-board posts (default 15)
 *   /swarm post <message>   Post directly to the shared message board as user (wakes @mentions)
 *   /swarm title <title>    Rename the swarm
 *   /swarm monitor on|off   Toggle automatic stall monitor
 *   /swarm stop             Stop live workers and exit swarm mode (keeps worktrees/history)
 *   /swarm clear            Stop & kill all workers, remove isolated worktrees, deactivate swarm
 */

import { boundSummary, makeUserMessage } from "./dsh-compat.js";
import { formatBoardPosts, formatStatusText } from "./tools.js";

const USAGE =
	"Usage: /swarm [<goal> | status | board [N] | post <message> | title <title> | monitor on|off | stop | clear]";

/** Parse `/swarm` subcommand or free-form goal text. */
function parseSwarmCommand(rawInput) {
	const input = String(rawInput ?? "").trim();
	if (!input) return { kind: "show" };

	const lower = input.toLowerCase();
	if (lower === "status") return { kind: "status" };
	if (lower === "stop") return { kind: "stop" };
	if (lower === "clear") return { kind: "clear" };
	if (lower === "board" || /^board\s+\d+$/i.test(input)) {
		const parts = input.split(/\s+/);
		const limit = parts[1] ? Math.max(1, Math.min(100, Number(parts[1]))) : 15;
		return { kind: "board", limit };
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
 * Register the `/swarm` slash command.
 * @param {import("@deepseek-ai/cordis").Context} ctx
 * @param {import("./runtime.js").SwarmRuntime} runtime
 * @param {import("./state.js").SwarmStore} store
 */
export function registerSwarmCommand(ctx, runtime, store) {
	return ctx.commands.register({
		name: "swarm",
		description: "start or manage a multi-agent swarm on a shared message board",
		input: {
			hint: "[<goal>|status|board|post <msg>|title <name>|monitor on|off|stop|clear]",
			attachments: true
		},
		async handler(invocation) {
			const cmd = parseSwarmCommand(invocation.rawInput);
			const agent = invocation.agent;
			const resolved = store.resolveBySessionId(agent.id);

			if (cmd.kind === "show") {
				if (!resolved) {
					return {
						kind: "success",
						text: `No active swarm in this session.\n${USAGE}\n\nTip: Open the right sidebar → Guide → "Swarm" to view the live Swarm Board.`
					};
				}
				return {
					kind: "success",
					text: `${formatStatusText(store.snapshot(resolved.swarm))}\n\n${USAGE}`
				};
			}

			if (cmd.kind === "status") {
				if (!resolved) {
					return { kind: "error", text: `No swarm exists in this session yet.\n${USAGE}` };
				}
				return { kind: "success", text: formatStatusText(store.snapshot(resolved.swarm)) };
			}

			if (cmd.kind === "board") {
				if (!resolved) {
					return { kind: "error", text: `No swarm exists in this session yet.\n${USAGE}` };
				}
				return { kind: "success", text: formatBoardPosts(resolved.swarm.board, 0, cmd.limit) };
			}

			if (cmd.kind === "title") {
				if (!resolved) return { kind: "error", text: "No active swarm to rename." };
				if (!cmd.title) return { kind: "error", text: "Usage: /swarm title <new title>" };
				store.setTitle(resolved.swarm, cmd.title);
				return { kind: "success", text: `Swarm title updated to "${cmd.title}".` };
			}

			if (cmd.kind === "monitor") {
				if (!resolved) return { kind: "error", text: "No active swarm in this session." };
				if (cmd.arg !== "on" && cmd.arg !== "off") {
					return { kind: "error", text: "Usage: /swarm monitor on|off" };
				}
				store.updateSwarm(resolved.swarm, { monitorEnabled: cmd.arg === "on" });
				return { kind: "success", text: `Swarm stall monitor turned ${cmd.arg}.` };
			}

			if (cmd.kind === "post") {
				if (!resolved || !resolved.swarm.active) {
					return { kind: "error", text: "No active swarm. Start one with `/swarm <goal>` first." };
				}
				if (!cmd.message) {
					return { kind: "error", text: "Usage: /swarm post <message with optional @mentions>" };
				}
				const res = await runtime.postToBoard(resolved.swarm, "user", cmd.message, {
					kind: "post",
					signal: invocation.signal
				});
				return {
					kind: "success",
					text: `Posted #${res.post.id} on the swarm board.${
						res.woken.length > 0 ? ` Woken: ${res.woken.map((w) => `@${w}`).join(", ")}.` : ""
					}`
				};
			}

			if (cmd.kind === "stop" || cmd.kind === "clear") {
				if (!resolved) {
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

			// Default: `/swarm <goal>` — activate swarm on this session and wake the coordinator!
			if (resolved && resolved.memberName !== "coordinator") {
				return {
					kind: "error",
					text: "You are viewing a worker session. Run `/swarm` from the root Coordinator session instead."
				};
			}

			const swarm = runtime.activateSwarm(agent, { goal: cmd.goal });
			const post = store.appendPost(swarm, {
				author: "user",
				body: `@coordinator ${cmd.goal}`,
				kind: "post",
				mentions: ["coordinator"]
			});

			// Queue the coordinator's opening orchestration turn as a collapsed plugin-owned notice
			// (producer-owned `kind: "swarm-activation"` passes format v4 and hides raw prompt text in chat).
			const attachments = Array.isArray(invocation.attachments) ? invocation.attachments : [];
			agent.followup(
				makeUserMessage({
					content: [
						...attachments,
						{
							type: "text",
							text: [
								`[Swarm Activated — Board #${post.id}]`,
								`You are now the Coordinator of this swarm. Do NOT implement the whole task solo.`,
								`User goal: ${cmd.goal}`,
								``,
								`Action plan:`,
								`1. Do at most 1-2 quick read-only checks if needed to locate key files.`,
								`2. Set a short swarm title with \`swarm({ action: "title", title })\`.`,
								`3. IMMEDIATELY spawn parallel workers via \`swarm({ action: "add", name, brief, workspace })\` — OMIT \`model\` so every worker inherits your active model; use \`workspace: "share"\` for concurrent editors and \`workspace: "inherit"\` for readers/verifiers.`,
								`4. Call \`swarm({ action: "plan", goal_title, goal_line, tasks, threads })\` so the Swarm Overview UI displays the goal, each worker's task, and work groups.`,
								`5. End your turn immediately after spawning workers — you will be automatically woken when workers post back with \`@coordinator\`.`
							].join("\n")
						}
					],
					source: {
						kind: "swarm-activation",
						form: "notice",
						summary: boundSummary(`Swarm 已启动：${cmd.goal}`)
					}
				})
			);

			return {
				kind: "success",
				text: `Swarm started ("${swarm.title}").\nCoordinator has been woken with your goal.\nTip: Open the right sidebar → Guide → "Swarm" to watch the live roster & message board.`
			};
		}
	});
}
