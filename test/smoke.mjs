// @ts-check
/**
 * Comprehensive integration & smoke test for dsh-plugin-swarm v0.2.0.
 * Runs against the real installed @deepseek-ai/* packages in ~/.dsh/profiles/node_modules
 * and verifies real DSH v4 format rules, real Cordis v4 strict inject, real git worktrees,
 * real-time thinking/tool telemetry, transcripts, channels, Overview plan, screenshots,
 * native subagent/catalog registration, agent.model.select(), HTTP/SSE API, and client.js.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

const dshNodeModules = join(process.env.USERPROFILE ?? process.env.HOME ?? "", ".dsh", "profiles", "node_modules", "@deepseek-ai");
const { Context, Service } = await import(pathToFileURL(join(dshNodeModules, "cordis", "lib", "index.js")).href);
const { createScope } = await import(pathToFileURL(join(dshNodeModules, "dsh-scope", "lib", "index.js")).href);
const { default: SystemPromptService } = await import(pathToFileURL(join(dshNodeModules, "dsh-system-prompt", "lib", "index.js")).href);
const { default: ToolsService } = await import(pathToFileURL(join(dshNodeModules, "dsh-tools", "lib", "index.js")).href);

import * as plugin from "../lib/index.js";
import {
	assertValidWorkerName,
	extractChannelMentions,
	extractMentions,
	extractScreenshots,
	isDonePost,
	SwarmStore
} from "../lib/state.js";
import { cleanupWorkspace, provisionWorkspace } from "../lib/workspace.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "dsh-swarm-test-"));
const originalDshHome = process.env.DSH_HOME;
process.env.DSH_HOME = join(tmpRoot, "dsh-home");

/** Helper to invoke registered webServer handler directly with fake req/res. */
async function callApi(routeHandler, method, path, bodyObj) {
	const req = new EventEmitter();
	req.method = method;
	req.url = path;
	const headers = {};
	let chunks = [];
	const res = {
		statusCode: 200,
		writableEnded: false,
		setHeader(k, v) {
			headers[k.toLowerCase()] = v;
		},
		end(data) {
			if (data !== undefined) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
			res.writableEnded = true;
		}
	};
	const p = routeHandler(req, res);
	if (bodyObj !== undefined) {
		req.emit("data", Buffer.from(JSON.stringify(bodyObj), "utf8"));
	}
	req.emit("end");
	await p;
	const buf = Buffer.concat(chunks);
	const isJson = (headers["content-type"] ?? "").includes("application/json");
	return {
		status: res.statusCode,
		headers,
		body: isJson ? JSON.parse(buf.toString("utf8")) : buf
	};
}

try {
	// ── 1. Mentions, group prefixes, channels, screenshots, [done], & name validation ──
	assert.deepEqual(
		extractMentions("Hi @coder-1 and @COORDINATOR! Ignore foo@coder-1.com and `@coder-2` and ```\n@all\n```", [
			"coder-1",
			"coder-2"
		]),
		["coder-1", "coordinator"]
	);
	assert.deepEqual(extractMentions("@coder please sync", ["coder-1", "coder-2", "verifier"]), ["coder-1", "coder-2"]);
	assert.deepEqual(extractChannelMentions("Ping @#backend and @#main and `@#ui`", ["main", "backend", "ui"]), ["backend"]);
	assert.equal(isDonePost("@coordinator [done] Fixed DNS auto-disable"), true);
	assert.equal(isDonePost("@coordinator still working"), false);
	const shots = extractScreenshots("Looks good!\nScreenshot: C:\\tmp\\before.png | Fixed header layout\n");
	assert.equal(shots.length, 1);
	assert.equal(shots[0].caption, "Fixed header layout");
	assert.doesNotThrow(() => assertValidWorkerName("coder-1"));
	assert.throws(() => assertValidWorkerName("Coordinator"));
	assert.throws(() => assertValidWorkerName("all"));
	assert.throws(() => assertValidWorkerName("monitor"));
	assert.throws(() => assertValidWorkerName("coordinator-1"));
	console.log("PASS 1: mentions, numbered groups, channels, screenshots, [done] & name validation");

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

	// ── 3. Full strict Cordis v4 runtime + Telemetry + Transcript + API + Channels + Plan ──
	const ctx = new Context();
	const registeredCommands = new Map();
	const registeredRoutes = [];
	const liveAgents = new Map();

	function makeFakeAgent(id, { cwd = repoDir, provider = "newapi", model = "deepseek-v4.1-flash", parentSession } = {}) {
		const agentScope = createScope(ctx, id);
		const followups = [];
		const steers = [];
		const appended = [];
		let currentModel = { provider, model };
		let cancelCount = 0;

		const agent = {
			id,
			status: "idle",
			options: { provider, model },
			ctx: agentScope.ctx,
			model: {
				current: () => ({ ...currentModel }),
				select(sel) {
					currentModel = { ...sel };
					agent.session.append("model/selection", sel);
				}
			},
			session: {
				id,
				seq: 0,
				header: {
					id,
					cwd,
					createdAt: Date.now(),
					...(parentSession ? { parentSession } : {}),
					delegationDepth: parentSession ? 1 : 0
				},
				requestHeader: () => ({ config: { ...currentModel } }),
				append(type, data) {
					const ev = { type, data, seq: agent.session.seq++, time: Date.now() };
					appended.push(ev);
					agentScope.ctx.emit("session/event", agent.session, ev);
					return ev;
				},
				snapshotEvents(from = 0) {
					return appended.slice(from);
				}
			},
			followup(msg) {
				followups.push(msg);
			},
			steer(msg) {
				steers.push(msg);
			},
			cancel() {
				cancelCount += 1;
			},
			_followups: followups,
			_steers: steers,
			_appended: appended,
			_scope: agentScope,
			_getCancelCount: () => cancelCount
		};
		liveAgents.set(id, agent);
		return agent;
	}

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
	const apiHandler = registeredRoutes[0].handler;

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
	assert.equal(coord._followups.length, 1);
	assert.equal(coord._followups[0].source.kind, "swarm-activation");
	assert.equal(coord._followups[0].source.form, "notice");

	// Coordinator prompt section should assemble cleanly via REAL SystemPromptService!
	const assembled = await ctx.systemPrompt.assemble({ agent: coord });
	const coordSection = assembled.sections.find((s) => s.name === "swarm:coordinator-policy");
	assert.ok(coordSection && /Active Swarm Coordinator Mode/.test(coordSection.text));

	// Set title, create channel, and spawn sharded workers in real git worktrees!
	await swarmTool.execute({ action: "title", title: "Auth Refactor Swarm" }, { agent: coord, signal: new AbortController().signal });
	const chOut = await swarmTool.execute(
		{ action: "channel", op: "create", channel: "backend", topic: "Auth backend" },
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(chOut, /#backend/);

	const addOut = await swarmTool.execute(
		{
			action: "add",
			name: "coder",
			brief: "Implement assigned module",
			workspace: "share",
			channels: ["backend"],
			model: "gemini-4-neon",
			tasks: ["Module A", "Module B"]
		},
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(addOut, /@coder-1/);
	assert.match(addOut, /@coder-2/);

	// Verify native DSH v3 subagent/catalog events were written on coordinator session!
	const catalogEvents = coord._appended.filter((e) => e.type === "subagent/catalog");
	assert.equal(catalogEvents.length, 2, "native subagent/catalog entries appended for both workers");
	assert.equal(catalogEvents[0].data.version, 3);
	assert.equal(catalogEvents[0].data.mode, "continuable");
	assert.equal(catalogEvents[0].data.name, "coder-1");

	// Publish Overview plan (`swarm_pane` parity!)
	const planOut = await swarmTool.execute(
		{
			action: "plan",
			goal_title: "Refactor auth & tests",
			goal_line: "Split auth modules across parallel workers and verify.",
			tasks: { "coder-1": "Refactor Module A", "coder-2": "Refactor Module B" },
			threads: [{ id: "t-auth", title: "Core Auth Modules", goal: "Clean auth separation", tasks: ["coder-1", "coder-2"] }]
		},
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(planOut, /Updated Swarm Overview plan/);

	const allAgents = [...liveAgents.values()].filter((a) => a.id !== coord.id);
	assert.equal(allAgents.length, 2);
	const [w1, w2] = allAgents;

	// Verify real Desktop format v4 validator accepts every emitted message!
	const v4ModPath = "D:\\DeepSeek Harness\\resources\\app\\dsh\\node_modules\\@deepseek-ai\\dsh-session-format-v3-to-v4\\lib\\index.js";
	if (existsSync(v4ModPath)) {
		const v4Mod = await import(pathToFileURL(v4ModPath).href);
		if (typeof v4Mod.assertV4MessageSources === "function") {
			for (const msg of [...coord._followups, ...w1._followups, ...w2._followups]) {
				v4Mod.assertV4MessageSources({ type: "user/message", data: msg });
			}
		}
	}

	// ── Simulate real-time streaming thinking + tool calls + durable transcript on coder-1! ──
	w1.status = "running";
	w1.ctx.emit("agent/status", { agent: w1, status: "running" });
	w1.session.append("turn/start", { turn: 1 });
	w1.session.append("step/start", { turn: 1, step: 1 });
	w1.ctx.emit("agent/assistant-stream", {
		agent: w1,
		frame: { type: "start", attemptId: "att-1", revision: 1, turn: 1, step: 1 }
	});
	w1.ctx.emit("agent/assistant-stream", {
		agent: w1,
		frame: { type: "chunk", attemptId: "att-1", revision: 2, index: 0, time: Date.now(), chunk: { type: "reasoning-delta", text: "Checking auth.ts token validation logic..." } }
	});

	// Verify GET /state immediately shows coder-1 is `thinking` with live `thinkingPreview`!
	const stateWhileThinking = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/state?sessionId=root-session-1");
	assert.equal(stateWhileThinking.status, 200);
	const w1Snap = stateWhileThinking.body.swarm.members.find((m) => m.name === "coder-1");
	assert.equal(w1Snap.live.phase, "thinking");
	assert.match(w1Snap.live.thinkingPreview, /Checking auth\.ts/);
	assert.equal(stateWhileThinking.body.swarm.plan.threads.length, 1);

	// Commit assistant/message (with reasoning + tool-call + usage) + tool/call + tool/result!
	w1.ctx.emit("agent/assistant-stream", {
		agent: w1,
		frame: { type: "end", attemptId: "att-1", revision: 3, index: 1, outcome: { kind: "committed", eventType: "assistant/message", seq: 2 } }
	});
	w1.session.append("assistant/message", {
		turn: 1,
		step: 1,
		message: {
			id: "m-1",
			role: "assistant",
			source: { kind: "model", provider: "newapi", model: "gemini-4-neon" },
			content: [
				{ type: "reasoning", text: "Checking auth.ts token validation logic and running tests." },
				{ type: "tool-call", id: "call-1", name: "bash", arguments: JSON.stringify({ command: "npm test" }) }
			]
		},
		usage: { inputTokens: 1200, outputTokens: 350, cacheReadTokens: 400, totalTokens: 1950 },
		stream: []
	});
	w1.session.append("tool/call", { turn: 1, step: 1, callId: "call-1", name: "bash", arguments: JSON.stringify({ command: "npm test" }) });

	const stateWhileTool = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/state?sessionId=root-session-1");
	const w1ToolSnap = stateWhileTool.body.swarm.members.find((m) => m.name === "coder-1");
	assert.equal(w1ToolSnap.live.phase, "tool");
	assert.equal(w1ToolSnap.live.activeTools[0].name, "bash");
	assert.equal(w1ToolSnap.live.tokens.total, 1950);

	w1.session.append("tool/result", {
		turn: 1,
		step: 1,
		message: {
			id: "tr-1",
			role: "tool",
			toolCallId: "call-1",
			source: { kind: "tool", callId: "call-1" },
			content: [{ type: "text", text: "All 14 tests passed" }],
			isError: false
		}
	});
	w1.session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
	w1.status = "idle";
	w1.ctx.emit("agent/status", { agent: w1, status: "idle" });

	// Verify GET /transcript returns complete structured thinking + tool call + output!
	const txRes = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/transcript?sessionId=root-session-1&member=coder-1");
	assert.equal(txRes.status, 200);
	const items = txRes.body.transcript.items;
	assert.ok(items.some((i) => i.kind === "reasoning" && /Checking auth\.ts/.test(i.text)), "transcript exposes full thinking block");
	assert.ok(items.some((i) => i.kind === "tool" && i.name === "bash" && i.status === "ok" && /14 tests passed/.test(i.output)), "transcript exposes tool call + result");

	// Verify `[done]` post + `Screenshot:` artifact serving!
	const dummyPng = join(tmpRoot, "verify.png");
	writeFileSync(dummyPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
	await boardTool.execute(
		{ action: "post", message: `@coordinator [done] Module A complete.\nScreenshot: ${dummyPng} | Auth tests green` },
		{ agent: w1, signal: new AbortController().signal }
	);
	const stateAfterDone = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/state?sessionId=root-session-1");
	assert.ok(stateAfterDone.body.swarm.members.find((m) => m.name === "coder-1").donePostId > 0);
	assert.equal(stateAfterDone.body.swarm.screenshots.length, 1);
	const shotId = stateAfterDone.body.swarm.screenshots[0].id;
	const artRes = await callApi(apiHandler, "GET", `/dsh-plugin-swarm/api/artifact?sessionId=root-session-1&id=${shotId}`);
	assert.equal(artRes.status, 200);
	assert.equal(artRes.headers["content-type"], "image/png");
	const badArt = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/artifact?sessionId=root-session-1&id=nope");
	assert.equal(badArt.status, 404);

	// Verify numbered group `@coder` wakes BOTH coder-1 & coder-2!
	const beforeW1 = w1._followups.length;
	const beforeW2 = w2._followups.length;
	const grpPost = await boardTool.execute(
		{ action: "post", message: "@coder sync check" },
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(grpPost, /@coder-1/);
	assert.match(grpPost, /@coder-2/);
	assert.equal(w1._followups.length, beforeW1 + 1);
	assert.equal(w2._followups.length, beforeW2 + 1);

	// Verify POST /model uses official agent.model.select() (recording `model/selection` event)!
	const swApi = await callApi(apiHandler, "POST", "/dsh-plugin-swarm/api/model", {
		sessionId: "root-session-1",
		name: "coder-1",
		model: "newapi/deepseek-v4.1-flash"
	});
	assert.equal(swApi.status, 200);
	assert.equal(w1.model.current().model, "deepseek-v4.1-flash", "agent.model.select() updated live model");

	// Verify POST /cancel interrupts member!
	const cancelApi = await callApi(apiHandler, "POST", "/dsh-plugin-swarm/api/cancel", {
		sessionId: "root-session-1",
		name: "coder-1"
	});
	assert.equal(cancelApi.status, 200);
	assert.equal(w1._getCancelCount(), 1);

	// Verify automatic balance fallback calls agent.model.select() & wakes coder-2!
	const beforeFb = w2._followups.length;
	w2.ctx.emit("agent/error", { agent: w2, turn: 1, step: 1, error: new Error("Insufficient Balance") });
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(w2._followups.length, beforeFb + 1);
	assert.equal(w2.model.current().model, "deepseek-v4.1-flash", "fallback switched via agent.model.select()");

	// Verify numbered group `kill{name:"coder"}` kills BOTH coder-1 and coder-2 and deletes both worktrees!
	const w1Cwd = w1.session.header.cwd;
	const w2Cwd = w2.session.header.cwd;
	assert.ok(existsSync(w1Cwd) && existsSync(w2Cwd));
	const killGrpOut = await swarmTool.execute(
		{ action: "kill", name: "coder" },
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(killGrpOut, /@coder-1/);
	assert.match(killGrpOut, /@coder-2/);
	assert.ok(!existsSync(w1Cwd), "coder-1 worktree removed");
	assert.ok(!existsSync(w2Cwd), "coder-2 worktree removed");

	// Verify transcript STILL readable from in-memory cache even after worker is killed!
	const killedTx = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/transcript?sessionId=root-session-1&member=coder-1");
	assert.equal(killedTx.status, 200);
	assert.ok(killedTx.body.transcript.items.length >= 2, "killed worker transcript remains inspectable");

	// Verify persistence on disk
	const freshStore = new SwarmStore();
	const reloaded = freshStore.loadIfExists("root-session-1");
	assert.ok(reloaded);
	assert.equal(reloaded.title, "Auth Refactor Swarm");
	assert.ok(reloaded.plan?.threads?.length === 1);
	assert.ok(reloaded.channels?.backend);

	await pluginFiber.dispose();
	console.log("PASS 3: full strict Cordis v4 runtime, telemetry, thinking/tool transcript, plan, channels, screenshots, model.select() & group kill");

	// ── 4. Package manifest & DSH installer asset audit ──
	const pkgJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.equal(pkgJson.name, "dsh-plugin-swarm");
	assert.equal(pkgJson.dsh?.bundle?.patch, "./cordis.patch.yml");
	assert.equal(pkgJson.dsh?.client?.platform, "web");
	assert.equal(pkgJson.exports?.["./client"], "./lib/client.js");
	assert.equal(pkgJson.scripts?.prepare, undefined);
	assert.ok(existsSync(new URL("../cordis.patch.yml", import.meta.url)));
	assert.ok(existsSync(new URL("../icon.svg", import.meta.url)));
	const zhMeta = JSON.parse(readFileSync(new URL("../locale/zh.json", import.meta.url), "utf8"));
	const enMeta = JSON.parse(readFileSync(new URL("../locale/en.json", import.meta.url), "utf8"));
	assert.ok(zhMeta.meta?.title && zhMeta.meta?.description);
	assert.ok(enMeta.meta?.title && enMeta.meta?.description);
	console.log("PASS 4: package.json, cordis.patch.yml, icon.svg, and locale/*.json audit passed");

	// ── 5. Client bundle syntax, registration, & full UI render pass (Overview / Live Trace / Board / Session Island) ──
	const clientSrc = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
	let loadedModule = null;
	const fakeFetchResponses = new Map();
	const sandbox = {
		window: {
			__ModuleLoader__: {
				load(entry) {
					loadedModule = entry;
				}
			}
		},
		document: undefined,
		URLSearchParams,
		AbortController,
		fetch: async (url) => ({
			json: async () => fakeFetchResponses.get(url) ?? { ok: true, swarm: null, models: [] }
		}),
		console,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval
	};
	vm.runInNewContext(clientSrc, sandbox, { filename: "lib/client.js" });
	assert.ok(loadedModule && loadedModule.id === "dsh-plugin-swarm");

	// Deterministic stateful React hook runner so we can actually invoke SwarmBody across all 3 tabs!
	let hookStates = [];
	let hookIdx = 0;
	let pendingEffects = [];
	const mockReact = {
		useState(init) {
			const i = hookIdx++;
			if (!(i in hookStates)) hookStates[i] = typeof init === "function" ? init() : init;
			return [hookStates[i], (v) => { hookStates[i] = typeof v === "function" ? v(hookStates[i]) : v; }];
		},
		useEffect(fn) {
			pendingEffects.push(fn);
		},
		useRef(init) {
			const i = hookIdx++;
			if (!(i in hookStates)) hookStates[i] = { current: init };
			return hookStates[i];
		}
	};
	const mockJsx = {
		jsx: (type, props) => ({ type, props }),
		jsxs: (type, props) => ({ type, props }),
		Fragment: Symbol("Fragment")
	};
	const clientExports = loadedModule.factory((id) => {
		if (id === "react/jsx-runtime") return mockJsx;
		if (id === "react") return mockReact;
		throw new Error(`Unexpected client require: ${id}`);
	});

	const registeredTabs = [];
	const registeredSlots = [];
	const registeredActivities = [];
	const fakeClientCtx = {
		locale: {
			bind: () => (k, params) => {
				if (!params) return k;
				return `${k}:${JSON.stringify(params)}`;
			},
			register: () => () => {}
		},
		sidebarRightTabs: {
			register(def) {
				registeredTabs.push(def);
				return () => {};
			}
		},
		sidebarRight: {
			openTab: () => {},
			openResource: () => {}
		},
		sessionPanelActivities: {
			register(act) {
				registeredActivities.push(act);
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
		inject(deps, fn) {
			fn(fakeClientCtx);
		},
		effect(fn) {
			fn();
		}
	};
	clientExports.apply(fakeClientCtx);
	assert.equal(registeredTabs.length, 1);
	assert.equal(registeredTabs[0].kind, "swarm");
	assert.equal(registeredTabs[0].guide.length, 1);
	assert.equal(registeredActivities.length, 1, "registered swarm-workers activity in Session Island");
	assert.equal(registeredActivities[0].id, "swarm-workers");
	assert.equal(registeredSlots.length, 3, "registered tab body, tab title, and session island icon");

	// Render SwarmBody across Empty -> Overview -> Live Trace -> Board!
	const bodySlot = registeredSlots.find((s) => s.meta.name === "sidebar.right.pane.tab");
	const SwarmBody = bodySlot.Comp;
	const { openNativeChat } = bodySlot.meta.inject();
	const sampleSwarm = {
		rootSessionId: "s-ui",
		active: true,
		title: "UI Render Swarm",
		goal: "Verify all 3 tabs render cleanly",
		monitorEnabled: true,
		plan: {
			goal: { title: "Verify UI", line: "Test overview, trace, and board" },
			tasks: { "coder-1": "Fix auth", "verifier": "Run tests" },
			threads: [{ id: "t1", title: "Core", goal: "All green", tasks: ["coder-1", "verifier"] }]
		},
		channels: [{ name: "main", topic: "Main", memberCount: 3 }, { name: "backend", topic: "Backend", memberCount: 2 }],
		screenshots: [{ id: "shot-1", postId: 2, author: "verifier", caption: "Verified UI", timestamp: new Date().toISOString() }],
		members: [
			{ name: "coordinator", sessionId: "s-ui", status: "waiting", provider: "newapi", model: "deepseek-flash-eco", workspaceMode: "inherit", channels: ["main"], live: { phase: "idle", step: 1, tokens: { total: 1200 }, activeTools: [], thinkingPreview: "" } },
			{ name: "coder-1", sessionId: "s-w1", status: "working", provider: "newapi", model: "deepseek-flash-eco", workspaceMode: "share", branchName: "dsh-swarm/coder-1", channels: ["main", "backend"], live: { phase: "thinking", step: 2, turnStartedAt: Date.now() - 5000, tokens: { total: 8400 }, activeTools: [], thinkingPreview: "Checking edge cases..." } },
			{ name: "verifier", sessionId: "s-w2", status: "waiting", provider: "newapi", model: "deepseek-flash-eco", workspaceMode: "inherit", channels: ["main"], donePostId: 2, doneSummary: "All tests pass", live: { phase: "idle", step: 1, tokens: { total: 3200 }, activeTools: [] } }
		],
		board: [
			{ id: 1, timestamp: new Date().toISOString(), author: "coordinator", kind: "brief", channel: "backend", mentions: ["coder-1"], channelMentions: [], isDone: false, body: "@coder-1 fix auth" },
			{ id: 2, timestamp: new Date().toISOString(), author: "verifier", kind: "post", channel: "main", mentions: ["coordinator"], channelMentions: [], isDone: true, body: "@coordinator [done] All tests pass" }
		]
	};
	fakeFetchResponses.set("/dsh-plugin-swarm/api/state?sessionId=s-ui", { ok: true, swarm: sampleSwarm });
	fakeFetchResponses.set("/dsh-plugin-swarm/api/models", { ok: true, models: [{ route: "newapi/deepseek-flash-eco" }] });
	fakeFetchResponses.set("/dsh-plugin-swarm/api/transcript?sessionId=s-ui&member=coder-1", {
		ok: true,
		transcript: {
			memberName: "coder-1",
			sessionId: "s-w1",
			status: "working",
			live: sampleSwarm.members[1].live,
			items: [
				{ id: "u-1", kind: "user", summary: "Board #1", time: Date.now(), text: "fix auth" },
				{ id: "r-1", kind: "reasoning", step: 1, chars: 42, text: "Inspecting auth handler..." },
				{ id: "tc-1", kind: "tool", name: "bash", argsPreview: "command=go test", argsFormatted: "{}", status: "ok", isError: false, output: "PASS", durationMs: 120 },
				{ id: "a-1", kind: "assistant", model: "newapi/deepseek-flash-eco", time: Date.now(), text: "Fixed!" }
			],
			streaming: { turn: 1, step: 2, phase: "thinking", thinking: "Verifying final diff...", text: "", toolCalls: [] }
		}
	});

	const tFn = (k) => k;
	// 1) Empty render (no sessionId)
	hookStates = []; hookIdx = 0; pendingEffects = [];
	const emptyTree = SwarmBody({ sessionId: "", t: tFn, openNativeChat });
	assert.ok(emptyTree && emptyTree.props.className === "swm-root");

	// 2) Mount with sessionId & hydrate hub via effects -> Overview tab
	hookStates = []; hookIdx = 0; pendingEffects = [];
	SwarmBody({ sessionId: "s-ui", t: tFn, openNativeChat });
	const cleanups = [];
	for (const eff of pendingEffects) {
		const c = eff();
		if (typeof c === "function") cleanups.push(c);
	}
	await new Promise((r) => setTimeout(r, 20));
	hookIdx = 0; pendingEffects = [];
	const overviewTree = SwarmBody({ sessionId: "s-ui", t: tFn, openNativeChat });
	assert.ok(overviewTree, "Overview tab rendered cleanly");

	// 3) Switch to Live Trace tab (`hookStates[2]` is activeTab, `hookStates[3]` is selectedMember)
	hookStates[2] = "live";
	hookStates[3] = "coder-1";
	hookIdx = 0; pendingEffects = [];
	SwarmBody({ sessionId: "s-ui", t: tFn, openNativeChat });
	for (const eff of pendingEffects) {
		const c = eff();
		if (typeof c === "function") cleanups.push(c);
	}
	await new Promise((r) => setTimeout(r, 20));
	hookIdx = 0; pendingEffects = [];
	const liveTree = SwarmBody({ sessionId: "s-ui", t: tFn, openNativeChat });
	assert.ok(liveTree, "Live Trace tab with thinking & tool cards rendered cleanly");

	// 4) Switch to Board tab
	hookStates[2] = "board";
	hookIdx = 0; pendingEffects = [];
	const boardTree = SwarmBody({ sessionId: "s-ui", t: tFn, openNativeChat });
	assert.ok(boardTree, "Board tab with channels & [done] rendered cleanly");

	// 5) Exercise Session Island activity observer
	const islandObs = registeredActivities[0].observe("s-ui");
	const unsubIsland = islandObs.subscribe(() => {});
	const islandItems = islandObs.getSnapshot();
	assert.equal(islandItems.length, 2, "Session Island lists both active swarm workers");
	assert.equal(islandItems[0].status, "running", "coder-1 shows running on Session Island");
	assert.equal(islandItems[1].status, "done", "verifier shows done on Session Island");
	unsubIsland();
	for (const c of cleanups) c();

	console.log("PASS 5: client.js bundle loads, registers tabs + Session Island, and renders Overview / Live Trace / Board cleanly");
} finally {
	if (originalDshHome === undefined) delete process.env.DSH_HOME;
	else process.env.DSH_HOME = originalDshHome;
	rmSync(tmpRoot, { recursive: true, force: true });
}
