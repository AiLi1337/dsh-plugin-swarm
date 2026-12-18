// @ts-check
/**
 * Host HTTP + SSE endpoints for the Swarm Right-Sidebar Web UI panel.
 *
 * Mounted under `/dsh-plugin-swarm/api`:
 * - `GET  /state?sessionId=...`                   Full swarm snapshot (with live telemetry, plan, channels, screenshots)
 * - `GET  /events?sessionId=...`                  SSE live stream (both state snapshots AND ~120ms live thinking/tool/text deltas)
 * - `GET  /transcript?sessionId=...&member=...`   Full structured member transcript (thinking blocks, tool calls/results, replies, live stream)
 * - `GET  /models`                                Available provider/model routes for UI model switcher
 * - `GET  /artifact?sessionId=...&id=...`         Serve a registered screenshot image safely for the Overview timeline
 * - `POST /post`                                  Body `{ sessionId, message, channel? }` -> post on board as `user`
 * - `POST /model`                                 Body `{ sessionId, name, model, reason? }` -> live model switch
 * - `POST /cancel`                                Body `{ sessionId, name }` -> interrupt active turn
 * - `POST /monitor`                               Body `{ sessionId, enabled }` -> toggle stall monitor
 * - `POST /kill`                                  Body `{ sessionId, name }` -> kill a worker permanently
 * - `POST /start`                                 Body `{ sessionId, goal, title? }` -> activate swarm from UI
 * - `POST /stop`                                  Body `{ sessionId, clear? }` -> stop or clear swarm
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { boundSummary, makeUserMessage } from "./dsh-compat.js";

/** Read JSON body with a 512 KB cap. */
function readJsonBody(req) {
	return new Promise((resolve, reject) => {
		let total = 0;
		const chunks = [];
		req.on("data", (chunk) => {
			total += chunk.length;
			if (total > 512 * 1024) {
				reject(new Error("Request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				const raw = Buffer.concat(chunks).toString("utf8").trim();
				resolve(raw ? JSON.parse(raw) : {});
			} catch {
				reject(new Error("Invalid JSON body"));
			}
		});
		req.on("error", reject);
	});
}

function sendJson(res, status, payload) {
	res.statusCode = status;
	res.setHeader("content-type", "application/json; charset=utf-8");
	res.setHeader("cache-control", "no-store");
	res.end(JSON.stringify(payload));
}

function imageMimeType(filePath) {
	switch (extname(filePath).toLowerCase()) {
		case ".png":
			return "image/png";
		case ".jpg":
		case ".jpeg":
			return "image/jpeg";
		case ".webp":
			return "image/webp";
		case ".gif":
			return "image/gif";
		default:
			return null;
	}
}

/**
 * Register the `/dsh-plugin-swarm/api` HTTP + SSE routes on `ctx.webServer`.
 * @param {import("@deepseek-ai/cordis").Context} ctx
 * @param {import("./runtime.js").SwarmRuntime} runtime
 * @param {import("./state.js").SwarmStore} store
 */
export function registerSwarmApi(ctx, runtime, store) {
	if (!ctx.get("webServer")?.register) return () => {};

	return ctx.webServer.register({
		kind: "prefix",
		path: "/dsh-plugin-swarm/api",
		handler: async (req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const pathname = url.pathname.replace(/\/+$/, "") || "/";
			const method = req.method ?? "GET";

			try {
				// ── GET /state?sessionId=... ──
				if (method === "GET" && pathname === "/dsh-plugin-swarm/api/state") {
					const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
					if (!sessionId) {
						sendJson(res, 400, { ok: false, message: "sessionId is required" });
						return;
					}
					const resolved = store.resolveBySessionId(sessionId);
					if (resolved) {
						const coordAgent = ctx.get("agents")?.get(resolved.swarm.rootSessionId);
						if (coordAgent) runtime.bindCoordinator(coordAgent, resolved.swarm);
					}
					sendJson(res, 200, {
						ok: true,
						swarm: resolved ? store.snapshot(resolved.swarm) : null,
						viewingMember: resolved?.memberName ?? null
					});
					return;
				}

				// ── GET /transcript?sessionId=...&member=... ──
				if (method === "GET" && pathname === "/dsh-plugin-swarm/api/transcript") {
					const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
					const member = url.searchParams.get("member")?.trim() ?? "";
					if (!sessionId || !member) {
						sendJson(res, 400, { ok: false, message: "sessionId and member are required" });
						return;
					}
					const resolved = store.resolveBySessionId(sessionId);
					if (!resolved) {
						sendJson(res, 404, { ok: false, message: "Swarm not found" });
						return;
					}
					const transcript = runtime.getMemberTranscript(resolved.swarm.rootSessionId, member);
					if (!transcript) {
						sendJson(res, 404, { ok: false, message: `Member "${member}" not found` });
						return;
					}
					sendJson(res, 200, { ok: true, transcript });
					return;
				}

				// ── GET /models ──
				if (method === "GET" && pathname === "/dsh-plugin-swarm/api/models") {
					const models = await runtime.listAvailableModels(true);
					sendJson(res, 200, { ok: true, models });
					return;
				}

				// ── GET /artifact?sessionId=...&id=... (registered screenshot images only) ──
				if (method === "GET" && pathname === "/dsh-plugin-swarm/api/artifact") {
					const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
					const id = url.searchParams.get("id")?.trim() ?? "";
					if (!sessionId || !id) {
						sendJson(res, 400, { ok: false, message: "sessionId and id are required" });
						return;
					}
					const resolved = store.resolveBySessionId(sessionId);
					const shot = resolved?.swarm?.screenshots?.find((s) => s.id === id);
					if (!shot || !shot.path || !existsSync(shot.path)) {
						sendJson(res, 404, { ok: false, message: "Artifact not found" });
						return;
					}
					const mime = imageMimeType(shot.path);
					if (!mime) {
						sendJson(res, 400, { ok: false, message: "Unsupported artifact type" });
						return;
					}
					const stat = statSync(shot.path);
					if (stat.size > 15 * 1024 * 1024) {
						sendJson(res, 413, { ok: false, message: "Artifact exceeds 15MB limit" });
						return;
					}
					res.statusCode = 200;
					res.setHeader("content-type", mime);
					res.setHeader("cache-control", "private, max-age=300");
					res.end(readFileSync(shot.path));
					return;
				}

				// ── GET /events?sessionId=... (SSE live stream: snapshots + real-time telemetry/thinking) ──
				if (method === "GET" && pathname === "/dsh-plugin-swarm/api/events") {
					const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
					if (!sessionId) {
						sendJson(res, 400, { ok: false, message: "sessionId is required" });
						return;
					}
					res.statusCode = 200;
					res.setHeader("content-type", "text/event-stream; charset=utf-8");
					res.setHeader("cache-control", "no-cache, no-transform");
					res.setHeader("connection", "keep-alive");
					res.flushHeaders?.();

					const writeEvent = (payload) => {
						if (res.writableEnded) return;
						res.write(`data: ${JSON.stringify(payload)}\n\n`);
					};

					let watchedRootId = null;
					let unsubTelemetry = null;

					const attachTelemetry = (rootId) => {
						if (!rootId || watchedRootId === rootId) return;
						if (unsubTelemetry) {
							unsubTelemetry();
							unsubTelemetry = null;
						}
						watchedRootId = rootId;
						unsubTelemetry = runtime.telemetry.subscribeStream(rootId, (telemetryPayload) => {
							writeEvent(telemetryPayload);
						});
					};

					// Send initial snapshot immediately.
					const initial = store.resolveBySessionId(sessionId);
					if (initial) {
						const coordAgent = ctx.get("agents")?.get(initial.swarm.rootSessionId);
						if (coordAgent) runtime.bindCoordinator(coordAgent, initial.swarm);
						attachTelemetry(initial.swarm.rootSessionId);
					}
					writeEvent({
						type: "snapshot",
						swarm: initial ? store.snapshot(initial.swarm) : null,
						viewingMember: initial?.memberName ?? null
					});

					const unsubscribeStore = store.subscribeAll((rootId, snapshot) => {
						const matchesRoot = rootId === sessionId;
						const memberMatch = snapshot?.members?.find((m) => m.sessionId === sessionId);
						if (!matchesRoot && !memberMatch) return;
						attachTelemetry(rootId);
						writeEvent({
							type: "snapshot",
							swarm: snapshot,
							viewingMember: memberMatch?.name ?? "coordinator"
						});
					});

					const heartbeat = setInterval(() => {
						if (!res.writableEnded) res.write(": keepalive\n\n");
					}, 20_000);
					heartbeat.unref?.();

					const cleanup = () => {
						clearInterval(heartbeat);
						unsubscribeStore();
						if (unsubTelemetry) unsubTelemetry();
					};
					req.on("close", cleanup);
					req.on("error", cleanup);
					return;
				}

				// ── POST /post ──
				if (method === "POST" && pathname === "/dsh-plugin-swarm/api/post") {
					const body = await readJsonBody(req);
					const sessionId = String(body.sessionId ?? "").trim();
					const message = String(body.message ?? "").trim();
					const channel = body.channel ? String(body.channel).trim() : undefined;
					if (!sessionId || !message) {
						sendJson(res, 400, { ok: false, message: "sessionId and message are required" });
						return;
					}
					const resolved = store.resolveBySessionId(sessionId);
					if (!resolved || !resolved.swarm.active) {
						sendJson(res, 404, { ok: false, message: "No active swarm for this session" });
						return;
					}
					const result = await runtime.postToBoard(resolved.swarm, "user", message, {
						kind: "post",
						channel
					});
					sendJson(res, 200, {
						ok: true,
						post: result.post,
						woken: result.woken,
						errors: result.errors
					});
					return;
				}

				// ── POST /model ──
				if (method === "POST" && pathname === "/dsh-plugin-swarm/api/model") {
					const body = await readJsonBody(req);
					const sessionId = String(body.sessionId ?? "").trim();
					const name = String(body.name ?? "").trim();
					const model = String(body.model ?? "").trim();
					const reason = String(body.reason ?? "switched from UI").trim();
					if (!sessionId || !name || !model) {
						sendJson(res, 400, { ok: false, message: "sessionId, name, and model are required" });
						return;
					}
					const resolved = store.resolveBySessionId(sessionId);
					if (!resolved) {
						sendJson(res, 404, { ok: false, message: "Swarm not found" });
						return;
					}
					const result = await runtime.switchMemberModel(
						resolved.swarm.rootSessionId,
						{ name, model, reason },
						undefined,
						{ asUser: true }
					);
					sendJson(res, 200, { ok: true, result });
					return;
				}

				// ── POST /cancel ──
				if (method === "POST" && pathname === "/dsh-plugin-swarm/api/cancel") {
					const body = await readJsonBody(req);
					const sessionId = String(body.sessionId ?? "").trim();
					const name = String(body.name ?? "").trim();
					if (!sessionId || !name) {
						sendJson(res, 400, { ok: false, message: "sessionId and name are required" });
						return;
					}
					const resolved = store.resolveBySessionId(sessionId);
					if (!resolved) {
						sendJson(res, 404, { ok: false, message: "Swarm not found" });
						return;
					}
					const result = runtime.cancelMember(resolved.swarm.rootSessionId, name);
					sendJson(res, 200, { ok: true, result });
					return;
				}

				// ── POST /monitor ──
				if (method === "POST" && pathname === "/dsh-plugin-swarm/api/monitor") {
					const body = await readJsonBody(req);
					const sessionId = String(body.sessionId ?? "").trim();
					if (!sessionId) {
						sendJson(res, 400, { ok: false, message: "sessionId is required" });
						return;
					}
					const resolved = store.resolveBySessionId(sessionId);
					if (!resolved) {
						sendJson(res, 404, { ok: false, message: "Swarm not found" });
						return;
					}
					const enabled = Boolean(body.enabled);
					store.updateSwarm(resolved.swarm, { monitorEnabled: enabled });
					sendJson(res, 200, { ok: true, monitorEnabled: enabled });
					return;
				}

				// ── POST /kill ──
				if (method === "POST" && pathname === "/dsh-plugin-swarm/api/kill") {
					const body = await readJsonBody(req);
					const sessionId = String(body.sessionId ?? "").trim();
					const name = String(body.name ?? "").trim();
					if (!sessionId || !name) {
						sendJson(res, 400, { ok: false, message: "sessionId and name are required" });
						return;
					}
					const resolved = store.resolveBySessionId(sessionId);
					if (!resolved) {
						sendJson(res, 404, { ok: false, message: "Swarm not found" });
						return;
					}
					const killed = await runtime.killWorker(resolved.swarm.rootSessionId, name, { asUser: true });
					sendJson(res, 200, { ok: true, member: killed });
					return;
				}

				// ── POST /start ──
				if (method === "POST" && pathname === "/dsh-plugin-swarm/api/start") {
					const body = await readJsonBody(req);
					const sessionId = String(body.sessionId ?? "").trim();
					const goal = String(body.goal ?? "").trim();
					const title = String(body.title ?? "").trim();
					if (!sessionId || !goal) {
						sendJson(res, 400, { ok: false, message: "sessionId and goal are required" });
						return;
					}
					const agent = ctx.get("agents")?.get(sessionId);
					if (!agent) {
						sendJson(res, 404, {
							ok: false,
							message: "Session agent is not currently live. Send a message in this chat or run `/swarm <goal>`."
						});
						return;
					}
					const swarm = runtime.activateSwarm(agent, { goal, title });
					const post = store.appendPost(swarm, {
						author: "user",
						body: `@coordinator ${goal}`,
						kind: "post",
						mentions: ["coordinator"]
					});
					agent.followup(
						makeUserMessage({
							content: [
								{
									type: "text",
									text: [
										`[Swarm Activated — Board #${post.id}]`,
										`You are now the Coordinator of this swarm. Do NOT implement the whole task solo.`,
										`User goal: ${goal}`,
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
								summary: boundSummary(`Swarm 已启动：${goal}`)
							}
						})
					);
					sendJson(res, 200, { ok: true, swarm: store.snapshot(swarm) });
					return;
				}

				// ── POST /stop ──
				if (method === "POST" && pathname === "/dsh-plugin-swarm/api/stop") {
					const body = await readJsonBody(req);
					const sessionId = String(body.sessionId ?? "").trim();
					const clear = Boolean(body.clear);
					if (!sessionId) {
						sendJson(res, 400, { ok: false, message: "sessionId is required" });
						return;
					}
					const resolved = store.resolveBySessionId(sessionId);
					if (!resolved) {
						sendJson(res, 404, { ok: false, message: "Swarm not found" });
						return;
					}
					await runtime.disposeAllWorkersForRoot(resolved.swarm.rootSessionId, {
						cleanupWorkspaces: clear,
						deactivate: true
					});
					store.appendPost(resolved.swarm, {
						author: "system",
						body: clear
							? "Swarm cleared from UI panel (all workers killed & isolated workspaces removed)."
							: "Swarm stopped from UI panel.",
						kind: "system",
						mentions: []
					});
					sendJson(res, 200, { ok: true, swarm: store.snapshot(resolved.swarm) });
					return;
				}

				sendJson(res, 404, { ok: false, message: "not found" });
			} catch (err) {
				sendJson(res, 500, {
					ok: false,
					message: err instanceof Error ? err.message : String(err)
				});
			}
		}
	});
}
