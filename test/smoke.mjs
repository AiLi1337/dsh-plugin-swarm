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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import * as zlib from "node:zlib";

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
async function callApi(routeHandler, method, path, bodyObj, opts = {}) {
	const extraHeaders = opts.headers ?? {};
	const peer = "peer" in opts ? opts.peer : { principal: { kind: "owner" } };
	const req = new EventEmitter();
	req.method = method;
	req.url = path;
	req.headers = {
		...(method === "POST" ? { "content-type": "application/json" } : {}),
		...extraHeaders
	};
	req.destroy = () => {};
	req.pause = () => {};
	req.complete = true;
	const headers = {};
	let chunks = [];
	const res = new EventEmitter();
	res.statusCode = 200;
	res.headersSent = false;
	res.writableEnded = false;
	res.destroyed = false;
	res.setHeader = (k, v) => {
		headers[k.toLowerCase()] = v;
	};
	res.end = (data) => {
		if (data !== undefined) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
		res.headersSent = true;
		res.writableEnded = true;
	};
	const p = routeHandler(req, res, peer);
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
	assert.equal(isDonePost("@coordinator **[done]** Bold done marker"), true);
	assert.equal(isDonePost("@coordinator `[done]` inside code span"), false);
	assert.equal(isDonePost("@coordinator still working"), false);
	const shots = extractScreenshots(
		"Looks good!\nScreenshot: C:\\tmp\\before.png | Fixed header layout\nscreenshot: C:\\tmp\\lower.png | Lowercase ok\nScreenshot: \\\\attacker\\share\\leak.png | UNC blocked\nScreenshot: \\/attacker\\share\\mixed1.png | Mixed UNC blocked\nScreenshot: /\\attacker/share/mixed2.png | Mixed UNC 2 blocked\n```\nScreenshot: C:\\tmp\\inside-code.png | Code block ignored\n```\n"
	);
	assert.equal(shots.length, 2, "UNC, mixed-slash UNC, and fenced code block screenshots rejected; case-insensitive works");
	assert.equal(shots[0].caption, "Fixed header layout");
	assert.equal(shots[1].caption, "Lowercase ok");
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
	// Regression: sibling directory prefix bypass guardrail + subdirectory offset + custom workspacesBaseDir
	const siblingDir = join(process.env.DSH_HOME, "swarm-workspaces-backup", "keep-me");
	mkdirSync(siblingDir, { recursive: true });
	writeFileSync(join(siblingDir, "precious.txt"), "do not delete", "utf8");
	await cleanupWorkspace({ workspaceMode: "branch", workspacePath: siblingDir });
	assert.ok(existsSync(join(siblingDir, "precious.txt")), "guardrail must NOT delete sibling prefix directories");

	const subDir = join(repoDir, "packages", "subapp");
	mkdirSync(subDir, { recursive: true });
	writeFileSync(join(subDir, "index.js"), "export const x = 1;\n", "utf8");
	execFileSync("git", ["add", "."], { cwd: repoDir, windowsHide: true });
	execFileSync("git", ["commit", "-m", "add subapp"], { cwd: repoDir, windowsHide: true });
	const customBase = join(tmpRoot, "custom-ws-base");
	const subWs = await provisionWorkspace({
		mode: "share",
		baseCwd: subDir,
		rootSessionId: "sess-root-sub",
		workerName: "sub-1",
		workspacesBaseDir: customBase
	});
	assert.ok(subWs.workspacePath.endsWith(join("packages", "subapp")), "worktree preserves subdirectory offset");
	assert.ok(existsSync(join(subWs.workspacePath, "index.js")));
	await cleanupWorkspace(subWs);
	assert.ok(!existsSync(subWs.worktreeRoot), "custom workspacesBaseDir worktree cleaned up properly");
	console.log("PASS 2: real git worktree & clone provisioning + guardrail + subdirectory offset cleanup");

	// ── 3. Full strict Cordis v4 runtime + Telemetry + Transcript + API + Channels + Plan ──
	const ctx = new Context();
	const registeredCommands = new Map();
	const registeredSkills = new Map();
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
	class MockSkillsService extends Service {
		constructor(c) {
			super(c, "skills");
		}
		register(def) {
			registeredSkills.set(def.name, def);
			return () => registeredSkills.delete(def.name);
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
	ctx.plugin(MockSkillsService);
	ctx.plugin(MockLlmService);
	ctx.plugin(MockWebServerService);

	const pluginFiber = ctx.plugin(plugin);
	await new Promise((r) => setTimeout(r, 30));

	assert.ok(ctx.tools.get("swarm"), "real ToolRegistry registered swarm tool");
	assert.ok(ctx.tools.get("swarm_board"), "real ToolRegistry registered swarm_board tool");
	assert.ok(registeredSkills.has("swarm"), "/swarm registered as composable user-invocable skill");
	assert.equal(registeredSkills.get("swarm").invocation.userInvocable, true);
	assert.equal(registeredSkills.get("swarm").invocation.modelInvocable, false);
	assert.ok(!registeredCommands.has("swarm"), "/swarm must NOT be registered as exclusive leading command");
	assert.ok(registeredCommands.has("swarm-ctl"), "/swarm-ctl zero-token management command registered");
	assert.equal(registeredRoutes.length, 1, "webServer api route registered");
	assert.equal(registeredRoutes[0].auth, "required", "webServer route explicitly declares auth: required");
	const apiHandler = registeredRoutes[0].handler;

	// Fail-closed security: missing peer MUST return 403!
	const noPeerRes = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/models", undefined, { peer: undefined });
	assert.equal(noPeerRes.status, 403, "missing peer fails closed with 403");

	// Non-object JSON body (null / array) returns 400 (never 500 TypeError)
	const nullBodyRes = await callApi(apiHandler, "POST", "/dsh-plugin-swarm/api/arm", null);
	assert.equal(nullBodyRes.status, 400, "JSON null body returns 400");
	const arrBodyRes = await callApi(apiHandler, "POST", "/dsh-plugin-swarm/api/arm", [1, 2, 3]);
	assert.equal(arrBodyRes.status, 400, "JSON array body returns 400");

	const coord = makeFakeAgent("root-session-1");
	const swarmCmd = registeredCommands.get("swarm-ctl");
	const swarmTool = ctx.tools.get("swarm");
	const boardTool = ctx.tools.get("swarm_board");

	// Verify `host: "independent"` on both tools (required for non-local/PTC hosts)
	assert.equal(swarmTool.host, "independent", "swarm tool declares host: independent");
	assert.equal(boardTool.host, "independent", "swarm_board tool declares host: independent");

	// Verify strict JSON Schema compliance on `swarm` tool (all properties typed, no untyped overloaded `tasks`)
	assert.equal(swarmTool.parameters.properties.tasks.type, "array", "swarm.tasks must be typed array for strict JSON Schema");
	assert.equal(swarmTool.parameters.properties.plan_tasks.type, "array", "swarm.plan_tasks must be typed array");
	assert.equal(swarmTool.parameters.properties.threads.items.additionalProperties, false, "threads.items must set additionalProperties: false");

	// Guardrail: malformed non-object args & invalid parameter types must throw cleanly
	await assert.rejects(
		() => swarmTool.execute(null, { agent: coord, signal: new AbortController().signal }),
		/JSON object/
	);
	await assert.rejects(
		() => swarmTool.execute({ action: "add", name: "x", brief: "y", n: 0 }, { agent: coord, signal: new AbortController().signal }),
		/`n` must be an integer/
	);
	await assert.rejects(
		() => boardTool.execute("bad-json", { agent: coord, signal: new AbortController().signal }),
		/JSON object/
	);
	await assert.rejects(
		() => boardTool.execute({ action: "post", message: { bad: 1 } }, { agent: coord, signal: new AbortController().signal }),
		/`message` must be a string/
	);

	// Guardrail: calling swarm tool before /swarm must fail.
	await assert.rejects(
		() => swarmTool.execute({ action: "status" }, { agent: coord, signal: new AbortController().signal }),
		/active swarm/
	);

	// Regression: `/swarm` inside fenced code block must NOT activate Swarm!
	const codeBlockMsg = {
		id: "u-code-only",
		role: "user",
		content: [{ type: "text", text: "How does this work?\n```\n/swarm fix bug\n```" }],
		source: { kind: "user" }
	};
	const codeBlockRes = await ctx.waterfall(
		"agent/pre-step",
		{ agent: coord, messages: [codeBlockMsg], turn: 1, step: 1, signal: new AbortController().signal },
		async () => ({ kind: "enter", messages: [codeBlockMsg] })
	);
	assert.equal(codeBlockRes.messages.length, 1, "fenced code block `/swarm` must NOT trigger activation");

	// Regression (P0): Turn 1 Step 1 Coordinator prompt works BEFORE agent/pre-step via `agent/inbox/claimed`
	// AND handles `{{...}}` template syntax safely (`interpolate: false`)!
	const userMsgInline = {
		id: "u-inline-1",
		role: "user",
		content: [{ type: "text", text: "/engineer /swarm Refactor auth & ${{ secrets.TOKEN }} tests" }],
		source: { kind: "user" }
	};
	coord.ctx.emit("agent/inbox/claimed", { agent: coord, message: userMsgInline, turn: 1 });
	const turn1Assembled = await ctx.systemPrompt.assemble({ agent: coord });
	const turn1CoordSection = turn1Assembled.sections.find((s) => s.name === "swarm:coordinator-policy");
	assert.ok(
		turn1CoordSection && /Active Swarm Coordinator Mode/.test(turn1CoordSection.text),
		"Turn 1 Step 1 systemPrompt includes swarm:coordinator-policy BEFORE pre-step runs (and tolerates {{...}})"
	);

	// Activate via composable `/engineer /swarm <goal>` through real `agent/pre-step` waterfall
	// simulating `dsh-tool-skill` injecting `<skill_content name="swarm">` + `<skill_content name="engineer">`!
	const fakeSwarmSkillMsg = {
		id: "sk-swarm-1",
		role: "user",
		content: [{ type: "text", text: "<skill_content name=\"swarm\">dup</skill_content>" }],
		source: { kind: "skill-invocation", name: "swarm" }
	};
	const fakeEngineerSkillMsg = {
		id: "sk-eng-1",
		role: "user",
		content: [{ type: "text", text: "<skill_content name=\"engineer\">keep</skill_content>" }],
		source: { kind: "skill-invocation", name: "engineer" }
	};
	const preStepRes = await ctx.waterfall(
		"agent/pre-step",
		{
			agent: coord,
			messages: [userMsgInline],
			turn: 1,
			step: 1,
			signal: new AbortController().signal
		},
		async () => ({ kind: "enter", messages: [userMsgInline, fakeEngineerSkillMsg, fakeSwarmSkillMsg] })
	);
	assert.equal(preStepRes.kind, "enter");
	assert.equal(preStepRes.messages.length, 3, "pre-step keeps user + /engineer skill, strips duplicate /swarm skill, injects activation notice");
	assert.equal(preStepRes.messages[1].source.name, "engineer", "co-invoked /engineer skill preserved");
	assert.equal(preStepRes.messages[2].source.kind, "swarm-activation");
	assert.equal(preStepRes.messages[2].source.form, "notice");
	assert.match(preStepRes.messages[2].content[0].text, /Refactor auth/);

	// Regression: POST /arm on already-active swarm returns 400, and POST /start returns 409!
	const armActiveRes = await callApi(apiHandler, "POST", "/dsh-plugin-swarm/api/arm", {
		sessionId: "root-session-1",
		armed: true
	});
	assert.equal(armActiveRes.status, 400, "POST /arm rejects already-active swarm");
	const dupStartRes = await callApi(apiHandler, "POST", "/dsh-plugin-swarm/api/start", {
		sessionId: "root-session-1",
		goal: "Duplicate start"
	});
	assert.equal(dupStartRes.status, 409, "POST /start rejects already-active swarm with 409");

	// Also verify `/swarm /engineer <goal>` (leading order) & composer `/api/arm` toggle on separate test sessions!
	const coordArm = makeFakeAgent("root-session-arm");
	const armRes = await callApi(apiHandler, "POST", "/dsh-plugin-swarm/api/arm", {
		sessionId: "root-session-arm",
		armed: true
	});
	assert.equal(armRes.status, 200);
	assert.equal(armRes.body.armed, true);
	const stateArmed = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/state?sessionId=root-session-arm");
	assert.equal(stateArmed.body.armed, true);
	const plainWithEngineer = {
		id: "u-arm-1",
		role: "user",
		content: [{ type: "text", text: "/engineer Implement username + email login" }],
		source: { kind: "user" }
	};
	const armedPreStep = await ctx.waterfall(
		"agent/pre-step",
		{
			agent: coordArm,
			messages: [plainWithEngineer],
			turn: 1,
			step: 1,
			signal: new AbortController().signal
		},
		async () => ({ kind: "enter", messages: [plainWithEngineer] })
	);
	assert.equal(armedPreStep.messages.length, 2, "armed session activates Swarm on plain /engineer message without typing /swarm");
	const stateAfterArm = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/state?sessionId=root-session-arm");
	assert.equal(stateAfterArm.body.armed, false, "armed flag consumed after activation");
	assert.equal(stateAfterArm.body.swarm.active, true, "armed session activated swarm cleanly");

	// Verify inline `/swarm stop` strips `<skill_content name="swarm">`, suppresses Turn prompt, and deactivates cleanly
	const stopInlineMsg = {
		id: "u-arm-stop",
		role: "user",
		content: [{ type: "text", text: "/swarm stop" }],
		source: { kind: "user" }
	};
	coordArm.ctx.emit("agent/inbox/claimed", { agent: coordArm, message: stopInlineMsg, turn: 2 });
	const stopAssembled = await ctx.systemPrompt.assemble({ agent: coordArm });
	assert.equal(
		stopAssembled.sections.find((s) => s.name === "swarm:coordinator-policy")?.text ?? "",
		"",
		"inline `/swarm stop` suppresses coordinator systemPrompt BEFORE pre-step"
	);
	const stopDecision = await ctx.waterfall(
		"agent/pre-step",
		{
			agent: coordArm,
			messages: [stopInlineMsg],
			turn: 2,
			step: 1,
			signal: new AbortController().signal
		},
		async () => ({ kind: "enter", messages: [stopInlineMsg, fakeSwarmSkillMsg] })
	);
	assert.ok(
		!stopDecision.messages.some((m) => m.source?.kind === "skill-invocation" && m.source?.name === "swarm"),
		"inline `/swarm stop` strips contradictory `<skill_content name=\"swarm\">`"
	);
	const stateAfterInlineStop = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/state?sessionId=root-session-arm");
	assert.equal(stateAfterInlineStop.body.swarm.active, false, "inline `/swarm stop` deactivates swarm");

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

	// Publish Overview plan (`swarm_pane` parity — using strict-safe `plan_tasks` array!)
	const planOut = await swarmTool.execute(
		{
			action: "plan",
			goal_title: "Refactor auth & tests",
			goal_line: "Split auth modules across parallel workers and verify.",
			plan_tasks: [
				{ name: "coder-1", label: "Refactor Module A" },
				{ name: "coder-2", label: "Refactor Module B" }
			],
			threads: [{ id: "t-auth", title: "Core Auth Modules", goal: "Clean auth separation", tasks: ["coder-1", "coder-2"] }]
		},
		{ agent: coord, signal: new AbortController().signal }
	);
	assert.match(planOut, /Updated Swarm Overview plan/);

	const allAgents = [...liveAgents.values()].filter((a) => a.id !== coord.id && a.id !== coordArm.id);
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

	// Verify `[done]` post + `Screenshot:` artifact serving + security guardrails!
	// Valid PNG (needs >=12 bytes for magic check) inside allowed tmpdir/workspace
	const dummyPng = join(repoDir, "verify.png");
	writeFileSync(dummyPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]));
	const fakePng = join(repoDir, "fake.png");
	writeFileSync(fakePng, Buffer.from("not actually a png file at all", "utf8"));
	await boardTool.execute(
		{
			action: "post",
			message: `@coordinator [done] Module A complete.\nScreenshot: ${dummyPng} | Auth tests green\nScreenshot: ${fakePng} | Bad magic`
		},
		{ agent: w1, signal: new AbortController().signal }
	);
	const stateAfterDone = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/state?sessionId=root-session-1");
	assert.ok(stateAfterDone.body.swarm.members.find((m) => m.name === "coder-1").donePostId > 0);
	assert.equal(stateAfterDone.body.swarm.screenshots.length, 2);
	const shotId = stateAfterDone.body.swarm.screenshots[0].id;
	const fakeShotId = stateAfterDone.body.swarm.screenshots[1].id;
	const artRes = await callApi(apiHandler, "GET", `/dsh-plugin-swarm/api/artifact?sessionId=root-session-1&id=${shotId}`);
	assert.equal(artRes.status, 200);
	assert.equal(artRes.headers["content-type"], "image/png");
	assert.equal(artRes.headers["x-content-type-options"], "nosniff");
	const fakeMagicRes = await callApi(apiHandler, "GET", `/dsh-plugin-swarm/api/artifact?sessionId=root-session-1&id=${fakeShotId}`);
	assert.equal(fakeMagicRes.status, 400, "invalid image magic bytes rejected");
	const badArt = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/artifact?sessionId=root-session-1&id=nope");
	assert.equal(badArt.status, 404);

	// Security regressions: non-owner peer -> 403, missing content-type on POST -> 415, nested /start on worker -> 400
	const guestRes = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/state?sessionId=root-session-1", undefined, {
		peer: { principal: { kind: "guest" } }
	});
	assert.equal(guestRes.status, 403, "non-owner principal rejected with 403");
	const badCtRes = await callApi(apiHandler, "POST", "/dsh-plugin-swarm/api/monitor", { sessionId: "root-session-1", enabled: true }, {
		headers: { "content-type": "text/plain" }
	});
	assert.equal(badCtRes.status, 415, "non-JSON Content-Type rejected with 415");
	const nestedStartRes = await callApi(apiHandler, "POST", "/dsh-plugin-swarm/api/start", {
		sessionId: w1.id,
		goal: "rogue nested swarm"
	});
	assert.equal(nestedStartRes.status, 400, "POST /start on worker session rejected with 400");

	// Regression: subagent/catalog sibling name deduplication (api_1 vs api-1)
	await swarmTool.execute(
		{ action: "add", name: "api_1", brief: "Task 1", workspace: "inherit" },
		{ agent: coord, signal: new AbortController().signal }
	);
	await swarmTool.execute(
		{ action: "add", name: "api-1", brief: "Task 2", workspace: "inherit" },
		{ agent: coord, signal: new AbortController().signal }
	);
	const allCatalogNames = coord._appended.filter((e) => e.type === "subagent/catalog").map((e) => e.data.name);
	assert.equal(new Set(allCatalogNames).size, allCatalogNames.length, "subagent/catalog sibling names must be strictly unique");
	assert.ok(allCatalogNames.includes("api-1") && allCatalogNames.includes("api-1-2"), "colliding api_1/api-1 deduplicated to api-1 & api-1-2");
	await swarmTool.execute({ action: "kill", name: "api_1" }, { agent: coord, signal: new AbortController().signal });
	await swarmTool.execute({ action: "kill", name: "api-1" }, { agent: coord, signal: new AbortController().signal });

	// Regression: command attachment contract & worker stop guard & subcommand typo guard
	const attachErr = await swarmCmd.handler({
		agent: coord,
		rawInput: "status",
		attachments: [{ type: "image", data: "abc" }],
		signal: new AbortController().signal
	});
	assert.equal(attachErr.kind, "error", "attachments on /swarm status must return error");
	const typoErr = await swarmCmd.handler({
		agent: coord,
		rawInput: "stop now",
		attachments: [],
		signal: new AbortController().signal
	});
	assert.equal(typoErr.kind, "error", "subcommand typo `/swarm stop now` must NOT fall through to start");
	const workerStopErr = await swarmCmd.handler({
		agent: w1,
		rawInput: "stop",
		attachments: [],
		signal: new AbortController().signal
	});
	assert.equal(workerStopErr.kind, "error", "worker session cannot execute /swarm stop");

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

	// Verify persistence on disk + cold-restart worker sessionId resolution & coordinator status reset!
	const freshStore = new SwarmStore();
	const resolvedWorkerCold = freshStore.resolveBySessionId(w1.id);
	assert.ok(resolvedWorkerCold && resolvedWorkerCold.memberName === "coder-1", "cold-restart resolves worker sessionId via disk scan");
	const reloaded = freshStore.loadIfExists("root-session-1");
	assert.ok(reloaded);
	assert.equal(reloaded.title, "Auth Refactor Swarm");
	assert.ok(reloaded.plan?.threads?.length === 1);
	assert.ok(reloaded.channels?.backend);

	// Regression: two-level DSH `.v4.jsonl.zstd` persisted transcript reader fallback
	if (typeof zlib.zstdCompressSync === "function") {
		const coldSid = "session-cold-zstd-test";
		const coldDir = join(process.env.DSH_HOME, "sessions", "--C-test-proj--", coldSid);
		mkdirSync(coldDir, { recursive: true });
		const f1 = zlib.zstdCompressSync(
			Buffer.from(
				`${JSON.stringify({ type: "session", id: coldSid, version: 4 })}\n${JSON.stringify({
					seq: 0,
					time: Date.now(),
					type: "assistant/message",
					data: {
						turn: 1,
						step: 1,
						message: {
							role: "assistant",
							content: [{ type: "reasoning", text: "Persisted zstd reasoning works!" }]
						}
					}
				})}\n`,
				"utf8"
			)
		);
		const f2 = zlib.zstdCompressSync(
			Buffer.from(
				`${JSON.stringify({
					seq: 1,
					time: Date.now(),
					type: "assistant/message",
					data: {
						turn: 1,
						step: 2,
						message: {
							role: "assistant",
							content: [{ type: "text", text: "Second zstd frame reply!" }]
						}
					}
				})}\n`,
				"utf8"
			)
		);
		writeFileSync(join(coldDir, "session.v4.jsonl.zstd"), Buffer.concat([f1, f2]));
		const { SwarmTelemetry } = await import("../lib/telemetry.js");
		const coldTel = new SwarmTelemetry();
		const coldTx = await coldTel.getMemberTranscript(
			{ members: { ghost: { name: "ghost", sessionId: coldSid, status: "stopped" } } },
			"ghost",
			null
		);
		assert.ok(
			coldTx?.items?.some((i) => i.kind === "reasoning" && /Persisted zstd reasoning/.test(i.text)),
			"reads two-level DSH session.v4.jsonl.zstd frame 1"
		);
		assert.ok(
			coldTx?.items?.some((i) => i.kind === "assistant" && /Second zstd frame/.test(i.text)),
			"reads concatenated zstd frame 2 cleanly"
		);
	}

	// Regression: /swarm clear prunes killed roster and restarting /swarm resets stale title/plan/done state
	const clearRes = await swarmCmd.handler({
		agent: coord,
		rawInput: "clear",
		attachments: [],
		signal: new AbortController().signal
	});
	assert.equal(clearRes.kind, "success");
	const restartRes = await swarmCmd.handler({
		agent: coord,
		rawInput: "Brand New Goal After Clear",
		attachments: [],
		signal: new AbortController().signal
	});
	assert.equal(restartRes.kind, "success");
	const stateAfterRestart = await callApi(apiHandler, "GET", "/dsh-plugin-swarm/api/state?sessionId=root-session-1");
	assert.equal(stateAfterRestart.body.swarm.title, "Brand New Goal After Clear", "restarting updates stale title");
	assert.equal(stateAfterRestart.body.swarm.plan, null, "restarting clears stale plan");
	assert.equal(stateAfterRestart.body.swarm.members.length, 1, "clear pruned old killed workers so names can be reused");

	await pluginFiber.dispose();
	console.log("PASS 3: full strict Cordis v4 runtime, telemetry, security, catalog dedup, cold-restart, zstd reader, clear/restart & group kill");

	// ── 4. Package manifest & DSH installer asset audit ──
	const pkgJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.equal(pkgJson.name, "dsh-plugin-swarm");
	assert.equal(pkgJson.dsh?.bundle?.patch, "./cordis.patch.yml");
	assert.equal(pkgJson.dsh?.client?.platform, "web");
	assert.ok(
		pkgJson.dsh?.client?.inject?.includes("@deepseek-ai/dsh-client-ui-conversation"),
		"package.json dsh.client.inject includes @deepseek-ai/dsh-client-ui-conversation"
	);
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
			ok: true,
			status: 200,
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
		useEffect(fn, deps) {
			const i = hookIdx++;
			const prev = hookStates[i];
			const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps) || deps.length !== prev.deps.length || deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
			hookStates[i] = { deps };
			if (changed) pendingEffects.push(fn);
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
	assert.equal(registeredTabs[0].guide[0].id, "board", "sidebarRightTabs guide entry has required id");
	assert.equal(registeredActivities.length, 1, "registered swarm-workers activity in Session Island");
	assert.equal(registeredActivities[0].id, "swarm-workers");
	assert.equal(registeredSlots.length, 4, "registered tab body, tab title, session island icon, and composer left toggle");

	// Render Composer toolbar toggle button (`conversation.input.left`) — MUST use `id` (list slot), NOT `key`!
	const toggleSlot = registeredSlots.find((s) => s.meta.name === "conversation.input.left");
	assert.ok(toggleSlot, "composer toolbar Swarm toggle registered in conversation.input.left");
	assert.equal(toggleSlot.meta.id, "dsh-plugin-swarm", "list slot conversation.input.left MUST pass `id` (not `key`)");
	assert.equal(toggleSlot.meta.key, undefined, "list slot conversation.input.left must not pass `key`");
	const SwarmComposerToggle = toggleSlot.Comp;
	const { openSwarmTab } = toggleSlot.meta.inject();
	hookStates = []; hookIdx = 0; pendingEffects = [];
	const toggleOffTree = SwarmComposerToggle({ sessionId: "s-toggle", t: (k) => k, openSwarmTab });
	assert.equal(toggleOffTree.props["data-state"], "off");
	// Hidden automatically inside subagent sessions via `useSession(s => s.subagent)`!
	hookStates = []; hookIdx = 0; pendingEffects = [];
	const toggleSubagentTree = SwarmComposerToggle({
		sessionId: "s-subagent",
		t: (k) => k,
		openSwarmTab,
		useSession: (sel) => sel({ subagent: { parentSessionId: "s-root" }, removed: false })
	});
	assert.equal(toggleSubagentTree, null, "composer Swarm toggle hides inside subagent sessions");

	// Render SwarmBody across Empty -> Overview -> Live Trace -> Board!
	const bodySlot = registeredSlots.find((s) => s.meta.name === "sidebar.right.pane.tab");
	const SwarmBody = bodySlot.Comp;
	const { openNativeChat, canOpenNativeChat } = bodySlot.meta.inject();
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
			{ name: "coordinator", sessionId: "s-ui", status: "waiting", provider: "newapi", model: "deepseek-flash-eco", workspaceMode: "inherit", channels: ["main"], live: { phase: "idle", step: 1, tokens: { total: 1200 }, speed: { tps: 92, estimated: false, lastStepTps: 95, decodeTokens: 460, decodeMs: 5000 }, activeTools: [], thinkingPreview: "" } },
			{ name: "coder-1", sessionId: "s-w1", status: "working", provider: "newapi", model: "deepseek-flash-eco", workspaceMode: "share", branchName: "dsh-swarm/coder-1", channels: ["main", "backend"], live: { phase: "thinking", step: 2, turnStartedAt: Date.now() - 5000, tokens: { total: 8400 }, speed: { tps: 118, estimated: false, lastStepTps: 120, decodeTokens: 1180, decodeMs: 10000 }, activeTools: [], thinkingPreview: "Checking edge cases..." } },
			{ name: "verifier", sessionId: "s-w2", status: "waiting", provider: "newapi", model: "deepseek-flash-eco", workspaceMode: "inherit", channels: ["main"], donePostId: 2, doneSummary: "All tests pass", live: { phase: "idle", step: 1, tokens: { total: 3200 }, speed: { tps: 8.6, estimated: false, lastStepTps: 8.6, decodeTokens: 86, decodeMs: 10000 }, activeTools: [] } }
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
				{ id: "a-1", kind: "assistant", model: "newapi/deepseek-flash-eco", tps: 120, time: Date.now(), text: "Fixed!" }
			],
			streaming: { turn: 1, step: 2, phase: "thinking", thinking: "Verifying final diff...", text: "", toolCalls: [] }
		}
	});

	const tFn = (k) => k;
	// 1) Empty render (no sessionId)
	hookStates = []; hookIdx = 0; pendingEffects = [];
	const emptyTree = SwarmBody({ sessionId: "", t: tFn, openNativeChat, canOpenNativeChat });
	assert.ok(emptyTree && emptyTree.props.className === "swm-root");

	// 2) Mount with sessionId & hydrate hub via effects -> Overview tab
	hookStates = []; hookIdx = 0; pendingEffects = [];
	SwarmBody({ sessionId: "s-ui", t: tFn, openNativeChat, canOpenNativeChat });
	const cleanups = [];
	for (const eff of pendingEffects) {
		const c = eff();
		if (typeof c === "function") cleanups.push(c);
	}
	await new Promise((r) => setTimeout(r, 20));
	hookIdx = 0; pendingEffects = [];
	const overviewTree = SwarmBody({ sessionId: "s-ui", t: tFn, openNativeChat, canOpenNativeChat });
	assert.ok(overviewTree, "Overview tab rendered cleanly");
	const overviewJson = JSON.stringify(overviewTree);
	assert.ok(overviewJson.includes("92 t/s"), "Coordinator card displays its own output speed (92 t/s)");
	assert.ok(overviewJson.includes("118 t/s"), "coder-1 card displays its own output speed (118 t/s)");
	assert.ok(overviewJson.includes("8.6 t/s"), "verifier card displays decimal speed below 10 (8.6 t/s)");

	// 3) Switch to Live Trace tab (`hookStates[3]` is activeTab, `hookStates[4]` is selectedMember)
	hookStates[3] = "live";
	hookStates[4] = "coder-1";
	hookIdx = 0; pendingEffects = [];
	SwarmBody({ sessionId: "s-ui", t: tFn, openNativeChat, canOpenNativeChat });
	for (const eff of pendingEffects) {
		const c = eff();
		if (typeof c === "function") cleanups.push(c);
	}
	await new Promise((r) => setTimeout(r, 20));
	hookIdx = 0; pendingEffects = [];
	const liveTree = SwarmBody({ sessionId: "s-ui", t: tFn, openNativeChat, canOpenNativeChat });
	assert.ok(liveTree, "Live Trace tab with thinking & tool cards rendered cleanly");
	const liveJson = JSON.stringify(liveTree);
	assert.ok(liveJson.includes("118 t/s"), "Live Trace header displays selected member speed");
	assert.ok(liveJson.includes("120 t/s"), "Assistant reply header displays per-step speed");

	// 4) Switch to Board tab
	hookStates[3] = "board";
	hookIdx = 0; pendingEffects = [];
	const boardTree = SwarmBody({ sessionId: "s-ui", t: tFn, openNativeChat, canOpenNativeChat });
	assert.ok(boardTree, "Board tab with channels & [done] rendered cleanly");

	// 5) Exercise Session Island activity observer (verifies no NaN time + stable action.onClick ref!)
	const islandObs = registeredActivities[0].observe("s-ui");
	const unsubIsland = islandObs.subscribe(() => {});
	const islandItems = islandObs.getSnapshot();
	assert.equal(islandItems.length, 2, "Session Island lists both active swarm workers");
	assert.equal(islandItems[0].status, "running", "coder-1 shows running on Session Island");
	assert.equal(islandItems[1].status, "done", "verifier shows done on Session Island");
	assert.ok(islandItems[1].time === null || Number.isFinite(islandItems[1].time), "SessionPanelActivityItem.time must never be NaN");
	// Verify cached action identity stays stable across re-computations
	const islandObs2 = registeredActivities[0].observe("s-ui");
	assert.ok(islandObs2.getSnapshot().length === 2, "getSnapshot works immediately before subscribe()");
	unsubIsland();
	for (const c of cleanups) c();

	console.log("PASS 5: client.js bundle loads, registers tabs + Session Island, and renders Overview / Live Trace / Board cleanly");

	// ── 6. Direct SwarmRuntime regressions: Stall Monitor cap/escalation, Fork model+cwd override, Cancel no-relay ──
	const { SwarmRuntime } = await import("../lib/runtime.js");
	const mCtx = new Context();
	const mLive = new Map();
	const wdCalls = [];
	class MockWorkingDirectoryService extends Service {
		constructor(c) {
			super(c, "workingDirectory");
		}
		async set(agent, dir) {
			wdCalls.push({ id: agent.id, dir });
		}
	}
	class MAgentsService extends Service {
		constructor(c) {
			super(c, "agents");
		}
		get(id) {
			return mLive.get(id);
		}
		async create(opts) {
			const child = makeFakeAgent(opts.sessionId, {
				cwd: opts.meta?.cwd ?? repoDir,
				provider: opts.agentOptions?.provider ?? "newapi",
				model: opts.agentOptions?.model ?? "deepseek-v4.1-flash",
				parentSession: opts.parentAgent?.id
			});
			// Swap scope onto mCtx so childCtx.get("workingDirectory") resolves!
			const childScope = createScope(mCtx, opts.sessionId);
			child.ctx = childScope.ctx;
			child._scope = childScope;
			child.session.append = (type, data) => {
				const ev = { type, data, seq: child.session.seq++, time: Date.now() };
				child._appended.push(ev);
				childScope.ctx.emit("session/event", child.session, ev);
				return ev;
			};
			mLive.set(child.id, child);
			await opts.setup?.(child.ctx, child);
			return {
				agent: child,
				async dispose() {
					mLive.delete(child.id);
					await childScope.dispose();
				}
			};
		}
	}
	mCtx.plugin(MockWorkingDirectoryService);
	mCtx.plugin(MAgentsService);
	mCtx.plugin(MockLlmService);
	await new Promise((r) => setTimeout(r, 20));

	const mStore = new SwarmStore({ stateDir: join(tmpRoot, "monitor-state") });
	const mRuntime = new SwarmRuntime(mCtx, mStore);
	const mCoord = makeFakeAgent("mon-coord-1");
	const mCoordScope = createScope(mCtx, "mon-coord-1");
	mCoord.ctx = mCoordScope.ctx;
	mCoord._scope = mCoordScope;
	mCoord.session.append("turn/start", { turn: 1 });
	mCoord.session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
	mLive.set(mCoord.id, mCoord);

	const mSwarm = mRuntime.activateSwarm(mCoord, { goal: "Test monitor & fork" });
	// Spawn forked worker with explicit model override + share worktree
	const [forkedRec] = await mRuntime.addWorkers(mCoord, {
		name: "forked",
		brief: "Work on isolated branch",
		fork: "coordinator",
		workspace: "share",
		model: "gemini-4-neon"
	});
	const forkedAgent = mLive.get(forkedRec.sessionId);
	assert.ok(
		forkedAgent._appended.some((e) => e.type === "model/selection" && e.data?.model === "gemini-4-neon"),
		"forked worker appends explicit model/selection override"
	);
	assert.ok(
		wdCalls.some((c) => c.id === forkedRec.sessionId && c.dir === forkedRec.workspacePath),
		"forked worker calls workingDirectory.set() with isolated worktree path"
	);

	// Cancelled turn must NOT auto-relay interrupted output to board
	const postsBeforeCancel = mSwarm.board.length;
	forkedAgent.status = "running";
	forkedAgent.ctx.emit("agent/status", { agent: forkedAgent, status: "running" });
	forkedAgent.session.append("turn/start", { turn: 1 });
	forkedAgent.session.append("assistant/message", {
		turn: 1,
		step: 1,
		interrupted: true,
		message: { role: "assistant", content: [{ type: "text", text: "Half-finished cancelled output" }] }
	});
	mRuntime.cancelMember(mCoord.id, "forked");
	forkedAgent.session.append("turn/end", { turn: 1, reason: { kind: "aborted" } });
	forkedAgent.status = "idle";
	forkedAgent.ctx.emit("agent/status", { agent: forkedAgent, status: "idle" });
	await new Promise((r) => setTimeout(r, 20));
	// Only the 1 system cancel notice should have been appended (no auto-relay post from `forked`!)
	assert.equal(mSwarm.board.length, postsBeforeCancel + 1);
	assert.ok(!mSwarm.board.some((p) => p.author === "forked"), "cancelled turn must not auto-relay to board");

	// Stall Monitor: tick 1 re-pings worker, tick 2 escalates to @coordinator, tick 3 alerts @coordinator, tick 4 is capped!
	mStore.updateMember(mSwarm, "coordinator", { status: "waiting" });
	mStore.updateMember(mSwarm, "forked", { status: "waiting" });
	for (const p of mSwarm.board) p.timestamp = new Date(Date.now() - 200_000).toISOString();

	await mRuntime.runMonitorTick();
	const mon1 = mSwarm.board[mSwarm.board.length - 1];
	assert.equal(mon1.kind, "monitor");
	assert.ok(mon1.mentions.includes("forked"), "tick 1 re-pings unanswered worker @forked");

	// Age monitor post by 200s -> tick 2 MUST escalate to @coordinator (NOT re-ping @forked again!)
	mon1.timestamp = new Date(Date.now() - 200_000).toISOString();
	await mRuntime.runMonitorTick();
	const mon2 = mSwarm.board[mSwarm.board.length - 1];
	assert.equal(mon2.kind, "monitor");
	assert.ok(mon2.mentions.includes("coordinator"), "tick 2 escalates to @coordinator");
	// Verify formatBoardDelivery tells coordinator NOT to reply to @monitor
	const lastCoordDelivery = mCoord._followups[mCoord._followups.length - 1];
	assert.match(lastCoordDelivery.content[0].text, /Do NOT reply to @monitor\/@system/);

	// Tick 3 -> 3rd alert to @coordinator
	mon2.timestamp = new Date(Date.now() - 200_000).toISOString();
	await mRuntime.runMonitorTick();
	const mon3 = mSwarm.board[mSwarm.board.length - 1];
	assert.equal(mon3.kind, "monitor");

	// Tick 4 -> MUST BE CAPPED (no 4th monitor post!)
	const countAfter3 = mSwarm.board.length;
	mon3.timestamp = new Date(Date.now() - 200_000).toISOString();
	await mRuntime.runMonitorTick();
	assert.equal(mSwarm.board.length, countAfter3, "stall monitor caps strictly at 3 alerts per stall");

	await mRuntime.disposeAllWorkersForRoot(mCoord.id, { cleanupWorkspaces: true, deactivate: true });
	await mRuntime.dispose();
	console.log("PASS 6: stall monitor escalation & 3-alert cap, fork model/cwd override, and cancelled-turn no-relay verified");

	// ── 7. v0.2.4 Deep Audit Regressions: compaction surfaceOp, telemetry drafts/stopped/fork, _withSessionLock rejection, fallback whenIdle, brief [done], SSE peer.signal ──
	const { buildTranscriptFromEvents, SwarmTelemetry } = await import("../lib/telemetry.js");
	const { registerSwarmApi } = await import("../lib/api.js");

	// 7a. Compaction `surfaceOp: { op: "replace" }` MUST NOT overwrite tool output/duration or appear as user message!
	const t0 = Date.now() - 600_000;
	const compactedEvents = [
		{ seq: 0, time: t0, type: "tool/call", data: { callId: "c1", name: "pwsh", arguments: { command: "pnpm test" } } },
		{
			seq: 1,
			time: t0 + 500,
			type: "tool/result",
			data: { message: { toolCallId: "c1", content: [{ type: "text", text: "ALL 42 TESTS PASSED" }], isError: false } }
		},
		// Compaction replacement events (hours later)
		{
			seq: 2,
			time: t0 + 300_000,
			type: "tool/result",
			surfaceOp: { op: "replace", startSeq: 1, endSeq: 1 },
			data: { message: { toolCallId: "c1", content: [{ type: "text", text: "[pruned]" }], isError: false } }
		},
		{
			seq: 3,
			time: t0 + 300_001,
			type: "user/message",
			surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 },
			data: { content: [{ type: "text", text: "INTERNAL COMPACTION SUMMARY" }], source: { kind: "compaction" } }
		}
	];
	const cleanTxItems = buildTranscriptFromEvents(compactedEvents, 160);
	assert.equal(cleanTxItems.length, 1, "replacement compaction events filtered out of durable transcript");
	assert.equal(cleanTxItems[0].output, "ALL 42 TESTS PASSED", "pruned replacement must NOT overwrite original tool output");
	assert.equal(cleanTxItems[0].durationMs, 500, "pruned replacement must NOT corrupt tool duration");

	// 7b. Telemetry: `agent/error` clears `liveToolDrafts`, >4KB tool args keep JSON head, `markTerminal("stopped")` blocks late turn/end, `inheritedEventCount` isolates forked metrics
	const tCtx = new Context();
	const tel = new SwarmTelemetry(tCtx);
	const tScope = createScope(tCtx, "fork-tel-1");
	const fakeForkedAgent = {
		id: "fork-tel-1",
		status: "idle",
		ctx: tScope.ctx,
		session: {
			id: "fork-tel-1",
			inheritedEventCount: 2,
			snapshotEvents: () => [
				{ seq: 0, time: t0, type: "step/start", data: { turn: 9, step: 88 } },
				{
					seq: 1,
					time: t0 + 10,
					type: "assistant/message",
					data: { message: { content: [{ type: "reasoning", text: "PARENT SECRET THINKING" }] }, usage: { totalTokens: 99999 } }
				}
			]
		}
	};
	const disposeTelObs = tel.observeAgent({ rootSessionId: "r-tel" }, "forked", fakeForkedAgent);
	const forkLiveInit = tel.getMemberLive("fork-tel-1", "waiting");
	assert.equal(forkLiveInit.step, 0, "forked worker does not inherit parent step count");
	assert.equal(forkLiveInit.thinkingPreview, "", "forked worker does not inherit parent thinking preview");
	assert.equal(forkLiveInit.tokens.total, 0, "forked worker does not inherit parent token total");

	// Stream >4KB tool args: head keys stay intact, and agent/error clears liveToolDrafts
	const hugeChunk = `{"command":"echo hi","padding":"${"x".repeat(5000)}"}`;
	tScope.ctx.emit("agent/assistant-stream", {
		frame: { type: "chunk", chunk: { type: "tool-call-delta", index: 0, id: "call-big", name: "pwsh", argumentsDelta: hugeChunk } }
	});
	const liveMidDraft = tel.getMemberLive("fork-tel-1", "working");
	assert.match(liveMidDraft.activeTools[0].argsPreview, /echo hi/, "head of >4KB streaming tool args preserved");
	tScope.ctx.emit("agent/error", { error: new Error("stream aborted") });
	const liveAfterErr = tel.getMemberLive("fork-tel-1", "waiting");
	assert.equal(liveAfterErr.activeTools.length, 0, "agent/error clears liveToolDrafts (no ghost active tool)");
	assert.equal(liveAfterErr.phase, "error");

	// markTerminal("stopped") blocks late turn/end from flipping phase back to idle
	tel.clearError("fork-tel-1");
	tel.markTerminal("fork-tel-1", "stopped");
	tCtx.emit("session/event", fakeForkedAgent.session, { seq: 5, time: Date.now(), type: "turn/end", data: { reason: { kind: "aborted" } } });
	assert.equal(tel.getMemberLive("fork-tel-1", "waiting").phase, "stopped", "stopped terminal blocks late turn/end");
	disposeTelObs();
	tel.dispose();

	// 7c. `_withSessionLock` rejection MUST NOT emit unhandledRejection + `handleWorkerError` awaits `whenIdle()` + `brief` mentioning `[done]` does NOT mark coordinator done
	let unhandledCount = 0;
	const onUnhandled = () => { unhandledCount += 1; };
	process.on("unhandledRejection", onUnhandled);
	try {
		const rCtx = new Context();
		const rStore = new SwarmStore({ stateDir: join(tmpRoot, "r7-state") });
		const rAgents = new Map();
		class RAgents extends Service {
			constructor(c) { super(c, "agents"); }
			get(id) { return rAgents.get(id); }
		}
		class RWeb extends Service {
			constructor(c) { super(c, "webServer"); }
			register(route) { this._route = route; return () => {}; }
		}
		rCtx.plugin(RAgents);
		rCtx.plugin(RWeb);
		await new Promise((r) => setTimeout(r, 15));
		const rRuntime = new SwarmRuntime(rCtx, rStore);

		// Test _withSessionLock rejection safety
		await assert.rejects(() => rRuntime._withSessionLock("lock-err-test", async () => { throw new Error("boom"); }), /boom/);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(unhandledCount, 0, "_withSessionLock rejection must NOT cause UnhandledPromiseRejection");

		// Test brief mentioning `[done]` does NOT set coordinator.donePostId
		const rCoord = {
			id: "r7-coord",
			status: "idle",
			ctx: createScope(rCtx, "r7-coord").ctx,
			model: { current: () => ({ provider: "newapi", model: "working-model" }), select() {} },
			session: { id: "r7-coord", seq: 0, header: { id: "r7-coord", cwd: repoDir }, append() {}, snapshotEvents: () => [] },
			followup() {},
			steer() {}
		};
		rAgents.set("r7-coord", rCoord);
		const rSwarm = rRuntime.activateSwarm(rCoord, { goal: "Test brief done + fallback whenIdle" });
		const briefPost = rStore.appendPost(rSwarm, {
			author: "coordinator",
			body: "@w1 Please finish and post [done] when complete.",
			kind: "brief",
			mentions: ["w1"]
		});
		assert.equal(briefPost.isDone, false, "brief mentioning [done] must NOT mark post isDone");
		assert.equal(rSwarm.members.coordinator.donePostId, null, "brief mentioning [done] must NOT mark coordinator donePostId");

		// Test handleWorkerError awaits whenIdle() so fallback calls followup() instead of stranding steer()!
		let resolveIdle;
		const idlePromise = new Promise((r) => { resolveIdle = r; });
		const rWorkerFollowups = [];
		const rWorkerSteers = [];
		const rWorker = {
			id: "r7-worker",
			status: "running",
			ctx: createScope(rCtx, "r7-worker").ctx,
			model: { current: () => ({ provider: "bad", model: "empty-bal" }), select() {} },
			session: { id: "r7-worker", seq: 0, header: { id: "r7-worker", cwd: repoDir }, append() {}, snapshotEvents: () => [] },
			whenIdle: () => idlePromise,
			followup: (m) => rWorkerFollowups.push(m),
			steer: (m) => rWorkerSteers.push(m)
		};
		rAgents.set("r7-worker", rWorker);
		rStore.addMember(rSwarm, {
			name: "w1",
			sessionId: "r7-worker",
			addedBy: "coordinator",
			workspaceMode: "inherit",
			workspacePath: repoDir,
			provider: "bad",
			model: "empty-bal",
			status: "working",
			fallbackRoutes: [],
			triedRoutes: [],
			channels: ["main"],
			helpers: []
		});
		const wLiveState = { handle: { agent: rWorker, dispose: async () => {} }, disposeTelemetry: () => {} };
		rRuntime.liveWorkers.set("r7-worker", wLiveState);
		const errPromise = rRuntime.handleWorkerError(rSwarm, "w1", wLiveState, new Error("Insufficient Balance"));
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(rWorkerSteers.length, 0, "handleWorkerError must wait for whenIdle() instead of stranding steer()");
		rWorker.status = "idle";
		resolveIdle();
		await errPromise;
		assert.equal(rWorkerSteers.length, 0, "auto-fallback never strands message in steer()");
		assert.equal(rWorkerFollowups.length, 1, "auto-fallback wakes worker via followup() once idle");

		// 7d. SSE GET /events streams initial snapshot, arm event, and closes cleanly on peer.signal abort!
		const unregApi = registerSwarmApi(rCtx, rRuntime, rStore);
		const sseHandler = rCtx.webServer._route.handler;
		const peerAc = new AbortController();
		const sseEvents = [];
		let sseEnded = false;
		const sseReq = new EventEmitter();
		sseReq.method = "GET";
		sseReq.url = "/dsh-plugin-swarm/api/events?sessionId=r7-sse-session";
		sseReq.headers = {};
		const sseRes = new EventEmitter();
		sseRes.statusCode = 200;
		sseRes.headersSent = false;
		sseRes.writableEnded = false;
		sseRes.destroyed = false;
		sseRes.setHeader = () => {};
		sseRes.flushHeaders = () => {};
		sseRes.write = (chunk) => {
			const str = String(chunk);
			if (str.startsWith("data: ")) sseEvents.push(JSON.parse(str.slice(6).trim()));
			return true;
		};
		sseRes.end = () => {
			sseEnded = true;
			sseRes.writableEnded = true;
		};
		await sseHandler(sseReq, sseRes, { principal: { kind: "owner" }, signal: peerAc.signal });
		assert.equal(sseEvents[0]?.type, "snapshot", "SSE delivers initial snapshot");
		rRuntime.setSessionArmed("r7-sse-session", true);
		assert.ok(sseEvents.some((e) => e.type === "arm" && e.armed === true), "SSE streams arm toggle events");
		peerAc.abort();
		assert.equal(sseEnded, true, "SSE closes cleanly when peer.signal aborts");
		unregApi();

		await rRuntime.dispose();
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
	console.log("PASS 7: compaction replace filter, telemetry drafts/fork/stopped, lock rejection, fallback whenIdle, brief [done], and SSE peer.signal verified");

	// ── 8. Per-agent output speed (`t/s`) telemetry, DSH compact stream decoding, fork isolation & status formatting ──
	const { extractStreamFirstTokenTime } = await import("../lib/telemetry.js");
	const { formatStatusText } = await import("../lib/tools.js");

	// 8a. Packed AssistantStreamRecord first-token time extraction (matches @deepseek-ai/dsh-llm)
	assert.equal(
		extractStreamFirstTokenTime([
			{ type: "chunk", time: 1000, chunk: { type: "block-start", index: 0, blockType: "reasoning" } },
			{ type: "reasoning-chunks", time0: 1200, index: 0, dt: [50, 50], texts: ["", "thinking", " more"] }
		]),
		1250,
		"extractStreamFirstTokenTime skips empty leading fragments using dt offsets"
	);
	assert.equal(
		extractStreamFirstTokenTime([
			{ type: "tool-call-chunks", time0: 2500, index: 0, dt: [], id: "c1", name: "read", args: [""] }
		]),
		2500,
		"extractStreamFirstTokenTime treats name-bearing tool-call-chunks as first token at time0"
	);

	// 8b. Independent per-agent decode speed (live events, in-step retry attempt, hydration, fork isolation)
	const spdCtx = new Context();
	const spdTel = new SwarmTelemetry(spdCtx);
	const alphaScope = createScope(spdCtx, "spd-alpha");
	const betaScope = createScope(spdCtx, "spd-beta");

	// Alpha: hydrated with 1 inherited parent event (must be ignored) + 1 own step (200 output tokens in 2000ms => 100 t/s)
	const alphaEvents = [
		{
			seq: 0,
			time: 10_000,
			type: "assistant/message",
			data: {
				turn: 1,
				step: 1,
				message: { role: "assistant", content: [{ type: "text", text: "Parent slow output" }] },
				stream: [{ type: "text-chunks", time0: 1000, index: 0, dt: [], texts: ["Parent slow output"] }],
				usage: { inputTokens: 10, outputTokens: 9, totalTokens: 19 }
			}
		},
		{ seq: 1, time: 20_000, type: "turn/start", data: { turn: 1 } },
		{ seq: 2, time: 20_100, type: "step/start", data: { turn: 1, step: 1 } },
		{
			seq: 3,
			time: 22_500,
			type: "assistant/message",
			data: {
				turn: 1,
				step: 1,
				message: { role: "assistant", content: [{ type: "text", text: "Alpha done" }] },
				stream: [{ type: "reasoning-chunks", time0: 20_500, index: 0, dt: [100], texts: ["hmm", " ok"] }],
				usage: { inputTokens: 100, outputTokens: 200, totalTokens: 300 }
			}
		}
	];
	const alphaAgent = {
		id: "spd-alpha",
		status: "idle",
		ctx: alphaScope.ctx,
		session: { id: "spd-alpha", inheritedEventCount: 1, snapshotEvents: () => alphaEvents }
	};
	const betaAgent = {
		id: "spd-beta",
		status: "running",
		ctx: betaScope.ctx,
		session: { id: "spd-beta", inheritedEventCount: 0, snapshotEvents: () => [] }
	};
	const dispAlpha = spdTel.observeAgent({ rootSessionId: "spd-root" }, "alpha", alphaAgent);
	const dispBeta = spdTel.observeAgent({ rootSessionId: "spd-root" }, "beta", betaAgent);

	const alphaLive1 = spdTel.getMemberLive("spd-alpha", "waiting");
	assert.equal(alphaLive1.speed.tps, 100, "alpha hydrated exact own speed (200 tok / 2s = 100 t/s), ignoring inherited parent event");
	assert.equal(alphaLive1.speed.estimated, false);
	assert.equal(alphaLive1.speed.lastStepTps, 100);

	// Alpha step 2 via live session events with in-step assistant/attempt retry preserving firstTokenTime:
	// step 2: first token at 30_000 (from retry attempt), message at 34_000 (4s), 600 output tok => lastStepTps = 150, avg = 800 / 6s = 133 t/s
	spdCtx.emit("session/event", alphaAgent.session, { seq: 4, time: 29_500, type: "step/start", data: { turn: 1, step: 2 } });
	spdCtx.emit("session/event", alphaAgent.session, {
		seq: 5,
		time: 31_000,
		type: "assistant/attempt",
		data: {
			turn: 1,
			step: 2,
			stream: [{ type: "text-chunks", time0: 30_000, index: 0, dt: [], texts: ["partial"] }]
		}
	});
	spdCtx.emit("session/event", alphaAgent.session, {
		seq: 6,
		time: 34_000,
		type: "assistant/message",
		data: {
			turn: 1,
			step: 2,
			message: { role: "assistant", content: [{ type: "text", text: "Alpha step 2" }] },
			stream: [{ type: "text-chunks", time0: 32_000, index: 0, dt: [], texts: ["Alpha step 2"] }],
			usage: { inputTokens: 100, outputTokens: 600, totalTokens: 700 }
		}
	});
	const alphaLive2 = spdTel.getMemberLive("spd-alpha", "waiting");
	assert.equal(alphaLive2.speed.tps, 133, "alpha cumulative avg speed updates cleanly (800 tok / 6s = 133 t/s)");
	assert.equal(alphaLive2.speed.lastStepTps, 150, "alpha lastStepTps reflects retry-preserved first-token decode window");

	// Beta: streaming Step 1 with provider live usage chunk (50 output tokens over 1s => ~50 exact live t/s)
	const nowMs = Date.now();
	betaScope.ctx.emit("agent/assistant-stream", { frame: { type: "start", turn: 1, step: 1 } });
	betaScope.ctx.emit("agent/assistant-stream", {
		frame: { type: "chunk", time: nowMs - 1000, chunk: { type: "reasoning-delta", index: 0, text: "Analyzing beta task..." } }
	});
	betaScope.ctx.emit("agent/assistant-stream", {
		frame: { type: "chunk", time: nowMs, chunk: { type: "usage", usage: { inputTokens: 50, outputTokens: 50 } } }
	});
	const betaLive = spdTel.getMemberLive("spd-beta", "working");
	assert.ok(betaLive.speed.tps >= 40 && betaLive.speed.tps <= 60, `beta reports independent live speed (~50 t/s, got ${betaLive.speed.tps})`);
	assert.equal(betaLive.speed.estimated, false, "live provider usage chunk is exact (not estimated)");
	assert.equal(spdTel.getMemberLive("spd-alpha", "waiting").speed.tps, 133, "beta streaming does not affect alpha speed");

	// Transcript per-message tps & formatStatusText speed output
	const spdTxItems = buildTranscriptFromEvents(alphaEvents.slice(1));
	assert.equal(spdTxItems.find((i) => i.kind === "assistant")?.tps, 100, "buildTranscriptFromEvents computes per-reply tps");
	const statusOut = formatStatusText({
		title: "Speed Test",
		active: true,
		monitorEnabled: true,
		board: [],
		channels: [{ name: "main" }],
		members: [
			{ name: "alpha", status: "waiting", provider: "newapi", model: "ds", workspaceMode: "inherit", helpers: [], live: alphaLive2 },
			{ name: "beta", status: "working", provider: "newapi", model: "ds", workspaceMode: "inherit", helpers: [], live: betaLive }
		]
	});
	assert.ok(statusOut.includes("133 t/s"), "formatStatusText includes alpha speed");
	assert.ok(statusOut.includes(`${betaLive.speed.tps} t/s`), "formatStatusText includes beta speed");

	dispAlpha();
	dispBeta();
	spdTel.dispose();
	console.log("PASS 8: per-agent output speed (t/s) tracking, DSH stream decoding, fork isolation, transcript tps & UI rendering verified");
} finally {
	if (originalDshHome === undefined) delete process.env.DSH_HOME;
	else process.env.DSH_HOME = originalDshHome;
	rmSync(tmpRoot, { recursive: true, force: true });
}
