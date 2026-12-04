// @ts-check
/**
 * Integration & smoke test for dsh-plugin-swarm.
 * Runs against the real installed @deepseek-ai/* packages in ~/.dsh/profiles/node_modules.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

import { pathToFileURL } from "node:url";

const dshNodeModules = join(process.env.USERPROFILE ?? process.env.HOME ?? "", ".dsh", "profiles", "node_modules", "@deepseek-ai");
const { Context, Service } = await import(pathToFileURL(join(dshNodeModules, "cordis", "lib", "index.js")).href);
const { createScope } = await import(pathToFileURL(join(dshNodeModules, "dsh-scope", "lib", "index.js")).href);
const { default: SystemPromptService } = await import(pathToFileURL(join(dshNodeModules, "dsh-system-prompt", "lib", "index.js")).href);
const { default: ToolsService } = await import(pathToFileURL(join(dshNodeModules, "dsh-tools", "lib", "index.js")).href);
import { assertValidWorkerName, extractMentions, SwarmStore } from "../lib/state.js";
import { cleanupWorkspace, provisionWorkspace } from "../lib/workspace.js";
import * as plugin from "../lib/index.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "dsh-swarm-test-"));
const originalDshHome = process.env.DSH_HOME;
process.env.DSH_HOME = join(tmpRoot, "dsh-home");

try {
	// ── 1. Mention extraction & name validation ──
	assert.deepEqual(
		extractMentions("Hi @coder-1 and @COORDINATOR! Ignore foo@coder-1.com and `@coder-2` and ```\n@all\n```", [
			"coder-1",
			"coder-2"
		]),
		["coder-1", "coordinator"]
	);
	assert.doesNotThrow(() => assertValidWorkerName("coder-1"));
	assert.throws(() => assertValidWorkerName("Coordinator"));
	assert.throws(() => assertValidWorkerName("all"));
	assert.throws(() => assertValidWorkerName("coordinator-1"));
	console.log("PASS 1: mention extraction & worker name validation");

	// ── 2. Real Git worktree (`share`) & clone (`branch`) workspace lifecycle ──
	const repoDir = join(tmpRoot, "sample-repo");
	execFileSync("git", ["init", repoDir], { windowsHide: true });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, windowsHide: true });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, windowsHide: true });
	writeFileSync(join(repoDir, "README.md"), "# hello\n", "utf8");
	execFileSync("git", ["add", "."], { cwd: repoDir, windowsHide: true });
	execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });

	const shareWs = await provisionWorkspace({
		mode: "share",
		baseCwd: repoDir,
		rootSessionId: "sess-root-1",
		workerName: "coder-1"
	});
	assert.equal(shareWs.workspaceMode, "share");
	assert.ok(existsSync(join(shareWs.workspacePath, "README.md")));
	await cleanupWorkspace(shareWs);
	assert.ok(!existsSync(shareWs.workspacePath), "share worktree should be removed after cleanup");

	const branchWs = await provisionWorkspace({
		mode: "branch",
		baseCwd: repoDir,
		rootSessionId: "sess-root-1",
		workerName: "coder-2"
	});
	assert.equal(branchWs.workspaceMode, "branch");
	assert.ok(existsSync(join(branchWs.workspacePath, "README.md")));
	await cleanupWorkspace(branchWs);
	assert.ok(!existsSync(branchWs.workspacePath), "branch clone should be removed after cleanup");
	console.log("PASS 2: real git worktree & clone provisioning + cleanup");

	// ── 3. Full Cordis plugin mount + /swarm command + swarm & swarm_board tools + API ──
	const ctx = new Context();
	const registeredTools = new Map();
	const registeredCommands = new Map();
	const registeredRoutes = [];
	const promptSections = [];
	const liveAgents = new Map();

	function makeFakeAgent(id, { cwd = repoDir, provider = "newapi", model = "deepseek-v4.1-flash", parentSession } = {}) {
		const agentScope = createScope(ctx, id);
		const followups = [];
		const steers = [];
		const appended = [];
		const agent = {
			id,
			status: "idle",
			options: { provider, model },
			ctx: agentScope.ctx,
			session: {
				id,
				seq: 0,
				header: { id, cwd, ...(parentSession ? { parentSession } : {}), delegationDepth: parentSession ? 1 : 0 },
				requestHeader: () => ({ config: { provider, model } }),
				append(type, data) {
					appended.push({ type, data, seq: agent.session.seq++ });
				},
				snapshotEvents() {
					return appended;
				}
			},
			followup(msg) {
				followups.push(msg);
			},
			steer(msg) {
				steers.push(msg);
			},
			cancel() {},
			_followups: followups,
			_steers: steers,
			_scope: agentScope
		};
		liveAgents.set(id, agent);
		return agent;
	}

	// Use REAL Cordis Service subclasses + REAL SystemPrompt & Tools services so
	// Cordis v4's strict `cannot get property "..." without inject` guard is fully enforced!
	class MockAgentsService extends Service {
		constructor(c) {
			super(c, "agents");
		}
		get(id) {
			return liveAgents.get(id);
		}
		async create(opts) {
			const child = makeFakeAgent(opts.sessionId, {
				cwd: opts.meta?.cwd ?? repoDir,
				provider: opts.agentOptions?.provider ?? "newapi",
				model: opts.agentOptions?.model ?? "deepseek-v4.1-flash",
				parentSession: opts.parentAgent?.id
			});
			await opts.setup?.(child.ctx, child);
			return {
				agent: child,
				async dispose() {
					liveAgents.delete(child.id);
					await child._scope.dispose();
				}
			};
		}
		async resume(opts) {
			const child = makeFakeAgent(opts.resumeSessionId, {
				cwd: repoDir,
				provider: opts.agentOptions?.provider ?? "newapi",
				model: opts.agentOptions?.model ?? "deepseek-v4.1-flash",
				parentSession: opts.parentAgent?.id
			});
			await opts.setup?.(child.ctx, child);
			return {
				agent: child,
				async dispose() {
					liveAgents.delete(child.id);
					await child._scope.dispose();
				}
			};
		}
	}
	class MockCommandsService extends Service {
		constructor(c) {
			super(c, "commands");
		}
		register(def) {
			registeredCommands.set(def.name, def);
			return () => registeredCommands.delete(def.name);
		}
	}
	class MockLlmService extends Service {
		constructor(c) {
			super(c, "llm");
		}
		listProviders() {
			return [{ id: "newapi", name: "magpie" }];
		}
		async listModels() {
			return [
				{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
				{ id: "gemini-4-neon", name: "Gemini 4 Neon" }
			];
		}
		async resolveCallConfig(cfg) {
			return cfg;
		}
	}
	class MockWebServerService extends Service {
		constructor(c) {
			super(c, "webServer");
		}
		register(route) {
			registeredRoutes.push(route);
			return () => {};
		}
	}

	ctx.plugin(SystemPromptService, { includeHarnessIdentity: false, includeRuntimeContext: false });
	ctx.plugin(ToolsService);
	ctx.plugin(MockAgentsService);
	ctx.plugin(MockCommandsService);
	ctx.plugin(MockLlmService);
	ctx.plugin(MockWebServerService);

	const pluginFiber = ctx.plugin(plugin);
	await new Promise((r) => setTimeout(r, 30));

	assert.ok(ctx.tools.get("swarm"), "real ToolRegistry registered swarm tool");
	assert.ok(ctx.tools.get("swarm_board"), "real ToolRegistry registered swarm_board tool");
	assert.ok(registeredCommands.has("swarm"), "/swarm command registered");
	assert.equal(registeredRoutes.length, 1, "webServer api route registered");

	const coord = makeFakeAgent("root-session-1");
	const swarmCmd = registeredCommands.get("swarm");
	const swarmTool = ctx.tools.get("swarm");
	const boardTool = ctx.tools.get("swarm_board");

	// Guardrail: calling swarm tool before /swarm must fail.
	await assert.rejects(
		() => swarmTool.execute({ action: "status" }, { agent: coord, signal: new AbortController().signal }),
		/active swarm/
	);

	// Activate via /swarm <goal>
	const startRes = await swarmCmd.handler({
		agent: coord,
		rawInput: "Refactor auth & tests",
		attachments: [],
		signal: new AbortController().signal
	});
	assert.equal(startRes.kind, "success");
	assert.equal(coord._followups.length, 1, "coordinator woken by /swarm <goal>");
	assert.equal(coord._followups[0].source.kind, "swarm-activation", "activation uses producer-owned v4 source kind");
	assert.equal(coord._followups[0].source.form, "notice", "activation collapses into a notice row instead of user bubble");
	assert.ok(coord._followups[0].source.summary, "activation notice carries a summary");

	// Coordinator prompt section should assemble cleanly via REAL SystemPromptService!
	const assembled = await ctx.systemPrompt.assemble({ agent: coord });
	const coordSection = assembled.sections.find((s) => s.name === "swarm:coordinator-policy");
	assert.ok(coordSection && /Active Swarm Coordinator Mode/.test(coordSection.text), "coordinator prompt assembled");

	// Set title & list models
	const titleOut = await swarmTool.execute(
		{ action: "title", title: "Auth Refactor Swarm" },
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(titleOut, /Auth Refactor Swarm/);

	const modelsOut = await swarmTool.execute(
		{ action: "models" },
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(modelsOut, /newapi\/gemini-4-neon/);

	// Spawn sharded workers in real git worktrees (`workspace: "share"`)
	const addOut = await swarmTool.execute(
		{
			action: "add",
			name: "coder",
			brief: "Implement assigned module",
			workspace: "share",
			model: "gemini-4-neon",
			tasks: ["Module A", "Module B"]
		},
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(addOut, /@coder-1/);
	assert.match(addOut, /@coder-2/);

	const statusOut = await swarmTool.execute(
		{ action: "status" },
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(statusOut, /coder-1/);
	assert.match(statusOut, /coder-2/);
	assert.match(statusOut, /newapi\/gemini-4-neon/);

	// Find coder-1 and coder-2 live agents
	const allAgents = [...liveAgents.values()].filter((a) => a.id !== coord.id);
	assert.equal(allAgents.length, 2);
	const [w1, w2] = allAgents;
	assert.equal(w1._followups.length, 1, "coder-1 received initial brief");
	assert.equal(w2._followups.length, 1, "coder-2 received initial brief");
	// Verify format v4 producer-owned source kind on worker deliveries (never "plugin"!)
	for (const msg of [...coord._followups, ...w1._followups, ...w2._followups]) {
		assert.ok(msg.source && typeof msg.source.kind === "string" && msg.source.kind.length > 0 && msg.source.kind !== "plugin", `format v4 requires producer-owned source.kind, got ${JSON.stringify(msg.source)}`);
	}
	// Verify real Desktop format v4 validator accepts our messages when present
	const v4ModPath = "D:\\DeepSeek Harness\\resources\\app\\dsh\\node_modules\\@deepseek-ai\\dsh-session-format-v3-to-v4\\lib\\index.js";
	if (existsSync(v4ModPath)) {
		const v4Mod = await import(pathToFileURL(v4ModPath).href);
		if (typeof v4Mod.assertV4MessageSources === "function") {
			for (const msg of [...coord._followups, ...w1._followups, ...w2._followups]) {
				v4Mod.assertV4MessageSources({ type: "user/message", data: msg });
			}
		}
	}

	// Mention ONLY coder-1 on the board -> coder-1 wakes, coder-2 stays asleep!
	const postOut = await boardTool.execute(
		{ action: "post", message: "@coder-1 please double-check edge cases" },
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(postOut, /Woken: @coder-1/);
	assert.equal(w1._followups.length, 2, "coder-1 woken");
	assert.equal(w2._followups.length, 1, "coder-2 remained asleep (0 tokens)");

	// Authorization check: coder-1 cannot kill coder-2
	await assert.rejects(
		() => swarmTool.execute({ action: "kill", name: "coder-2" }, { agent: w1, signal: new AbortController().signal }),
		/may only kill workers it added/
	);

	// Switch model for coder-1
	const swOut = await swarmTool.execute(
		{ action: "model", name: "coder-1", model: "newapi/deepseek-v4.1-flash", reason: "quota" },
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(swOut, /newapi\/deepseek-v4.1-flash/);

	// Test automatic model fallback on Insufficient Balance error!
	const beforeFallbackFollowups = w2._followups.length;
	w2.ctx.emit("agent/error", { agent: w2, turn: 1, step: 1, error: new Error("Insufficient Balance") });
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(w2._followups.length, beforeFallbackFollowups + 1, "coder-2 auto-woken after balance fallback");
	const statusAfterFallback = await swarmTool.execute(
		{ action: "status" },
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(statusAfterFallback, /coder-2.*newapi\/deepseek-v4\.1-flash/, "coder-2 auto-switched to coordinator working model");

	// Kill coder-1 and verify workspace removed
	const w1Cwd = w1.session.header.cwd;
	assert.ok(existsSync(w1Cwd), "coder-1 worktree exists before kill");
	const killOut = await swarmTool.execute(
		{ action: "kill", name: "coder-1" },
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(killOut, /permanently killed/);
	assert.ok(!existsSync(w1Cwd), "coder-1 worktree deleted on kill");

	// /swarm clear cleans up remaining worker (coder-2)
	const w2Cwd = w2.session.header.cwd;
	const clearRes = await swarmCmd.handler({
		agent: coord,
		rawInput: "clear",
		attachments: [],
		signal: new AbortController().signal
	});
	assert.equal(clearRes.kind, "success");
	assert.ok(!existsSync(w2Cwd), "coder-2 worktree deleted on /swarm clear");

	// Verify persistence on disk
	const freshStore = new SwarmStore();
	const reloaded = freshStore.loadIfExists("root-session-1");
	assert.ok(reloaded, "swarm persisted to disk");
	assert.equal(reloaded.title, "Auth Refactor Swarm");
	assert.ok(reloaded.board.length >= 4, "board posts persisted");

	// Also verify real dsh-tools schema execution path with omitted optional params
	const realExecRes = await ctx.tools.execute({
		callId: "tc-1",
		name: "swarm",
		args: { action: "status" },
		agent: coord,
		signal: new AbortController().signal
	});
	assert.ok(realExecRes, "real ToolRegistry execute returned result");

	await pluginFiber.dispose();
	console.log("PASS 3: full strict Cordis v4 runtime, real SystemPrompt, real dsh-tools, /swarm command, worktrees, model switch, auth & persistence");

	// ── 4. Package manifest & DSH installer asset audit ──
	const pkgJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.equal(pkgJson.name, "dsh-plugin-swarm");
	assert.equal(pkgJson.dsh?.bundle?.patch, "./cordis.patch.yml");
	assert.equal(pkgJson.dsh?.client?.platform, "web");
	assert.equal(pkgJson.exports?.["./client"], "./lib/client.js");
	assert.equal(pkgJson.exports?.["./icon"], "./icon.svg");
	assert.equal(pkgJson.exports?.["./locale/*.json"], "./locale/*.json");
	assert.equal(pkgJson.scripts?.prepare, undefined, "must not define prepare script so GitHub install avoids pnpm allowBuilds");
	assert.ok(existsSync(new URL("../cordis.patch.yml", import.meta.url)));
	assert.ok(existsSync(new URL("../icon.svg", import.meta.url)));
	const zhMeta = JSON.parse(readFileSync(new URL("../locale/zh.json", import.meta.url), "utf8"));
	const enMeta = JSON.parse(readFileSync(new URL("../locale/en.json", import.meta.url), "utf8"));
	assert.ok(zhMeta.meta?.title && zhMeta.meta?.description);
	assert.ok(enMeta.meta?.title && enMeta.meta?.description);
	console.log("PASS 4: package.json, cordis.patch.yml, icon.svg, and locale/*.json audit passed");

	// ── 4. Client bundle syntax & registration smoke test ──
	const clientSrc = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
	let loadedModule = null;
	const sandbox = {
		window: {
			__ModuleLoader__: {
				load(entry) {
					loadedModule = entry;
				}
			}
		},
		document: undefined,
		console,
		setTimeout,
		clearTimeout
	};
	vm.runInNewContext(clientSrc, sandbox, { filename: "lib/client.js" });
	assert.ok(loadedModule && loadedModule.id === "dsh-plugin-swarm");

	const clientExports = loadedModule.factory((id) => {
		if (id === "react/jsx-runtime") return { jsx: () => null, jsxs: () => null, Fragment: Symbol("F") };
		if (id === "react") return { useState: () => [null, () => {}], useEffect: () => {}, useRef: () => ({ current: null }) };
		throw new Error(`Unexpected client require: ${id}`);
	});

	const registeredTabs = [];
	const registeredSlots = [];
	const fakeClientCtx = {
		locale: {
			bind: () => (k) => k,
			register: () => () => {}
		},
		sidebarRightTabs: {
			register(def) {
				registeredTabs.push(def);
				return () => {};
			}
		},
		slots: {
			inject(_name, fn) {
				fn();
				return () => {};
			},
			register(meta, Comp) {
				registeredSlots.push({ meta, Comp });
				return () => {};
			}
		},
		effect(fn) {
			fn();
		}
	};
	clientExports.apply(fakeClientCtx);
	assert.equal(registeredTabs.length, 1);
	assert.equal(registeredTabs[0].kind, "swarm");
	assert.equal(registeredTabs[0].guide.length, 1);
	assert.equal(registeredSlots.length, 2);
	console.log("PASS 5: client.js bundle loads and registers right-sidebar tab + title cleanly");
} finally {
	if (originalDshHome === undefined) delete process.env.DSH_HOME;
	else process.env.DSH_HOME = originalDshHome;
	rmSync(tmpRoot, { recursive: true, force: true });
}
