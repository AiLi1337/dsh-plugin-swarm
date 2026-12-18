// @ts-check
/**
 * dsh-plugin-swarm — host Cordis plugin entry.
 *
 * Adapts Antigravity's `/swarm` multi-agent orchestration paradigm to
 * DeepSeek Harness (dsh):
 * - `/swarm` slash command (`ctx.commands`)
 * - `swarm` & `swarm_board` model tools (`ctx.tools`) + Coordinator prompt policy (`ctx.systemPrompt`)
 * - Named worker lifecycle with `inherit` / `share` (git worktree) / `branch` (git clone) workspaces
 * - Shared message board + `@mention` zero-cost sleep/wakeup + cold-resume
 * - Live per-member model switching via `agent.model.select()`
 * - Host HTTP + SSE API (`/dsh-plugin-swarm/api/*`) backing the right-sidebar Swarm Board panel (`lib/client.js`)
 */

import { registerSwarmApi } from "./api.js";
import { registerSwarmCommand, registerSwarmPreStep, registerSwarmSkill } from "./command.js";
import { SwarmRuntime } from "./runtime.js";
import { SwarmStore } from "./state.js";
import { registerCoordinatorPrompt, registerSwarmTools } from "./tools.js";

export const name = "dsh-plugin-swarm";

/**
 * Required core services. Optional services (`commands`, `webServer`,
 * `systemPrompt`, `llm`) are attached dynamically via `ctx.inject` so the
 * plugin works seamlessly in headless, CLI, web, and desktop profiles alike.
 */
export const inject = ["agents", "tools"];

/**
 * @param {import("@deepseek-ai/cordis").Context} ctx
 */
export function apply(ctx) {
	const store = new SwarmStore();
	const runtime = new SwarmRuntime(ctx, store);

	ctx.effect(() => {
		let toolDisposers = [];
		let preStepDisposer = () => {};
		try {
			toolDisposers = registerSwarmTools(ctx, runtime, store);
			preStepDisposer = registerSwarmPreStep(ctx, runtime, store);
		} catch (err) {
			void runtime.dispose();
			throw err;
		}
		return async () => {
			try {
				preStepDisposer();
			} catch {}
			for (const d of toolDisposers) {
				try {
					d();
				} catch {}
			}
			await runtime.dispose();
		};
	}, "dsh-plugin-swarm: tools, pre-step & runtime");

	ctx.inject(["skills"], (skCtx) => {
		skCtx.effect(() => registerSwarmSkill(skCtx), "dsh-plugin-swarm: /swarm composable skill");
	});

	ctx.inject(["systemPrompt"], (spCtx) => {
		spCtx.effect(
			() => registerCoordinatorPrompt(spCtx, store),
			"dsh-plugin-swarm: coordinator system prompt"
		);
	});

	ctx.inject(["commands"], (cmdCtx) => {
		cmdCtx.effect(() => registerSwarmCommand(cmdCtx, runtime, store), "dsh-plugin-swarm: /swarm-ctl command");
	});

	ctx.inject(["webServer"], (webCtx) => {
		webCtx.effect(() => registerSwarmApi(webCtx, runtime, store), "dsh-plugin-swarm: web api");
	});
}
