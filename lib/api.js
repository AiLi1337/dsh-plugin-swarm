// @ts-check
/**
 * Host HTTP + SSE endpoints for the Swarm Right-Sidebar Web UI panel.
 *
 * Mounted under `/dsh-plugin-swarm/api`:
 * - `GET  /state?sessionId=...`   Return full swarm snapshot for a session (or null)
 * - `GET  /events?sessionId=...`  Server-Sent Events live stream of swarm state updates
 * - `POST /post`                  Body `{ sessionId, message }` -> post on board as `user`
 * - `POST /kill`                  Body `{ sessionId, name }` -> kill a worker permanently
 * - `POST /start`                 Body `{ sessionId, goal, title? }` -> activate swarm from UI
 * - `POST /stop`                  Body `{ sessionId, clear? }` -> stop or clear swarm
 */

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
					sendJson(res, 200, {
						ok: true,
						swarm: resolved ? store.snapshot(resolved.swarm) : null,
						viewingMember: resolved?.memberName ?? null
					});
					return;
				}

				// ── GET /events?sessionId=... (SSE live stream) ──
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

					// Send initial snapshot immediately.
					const initial = store.resolveBySessionId(sessionId);
					writeEvent({
						swarm: initial ? store.snapshot(initial.swarm) : null,
						viewingMember: initial?.memberName ?? null
					});

					const unsubscribe = store.subscribeAll((rootId, snapshot) => {
						// Deliver if this SSE client is watching the root coordinator OR any member of this swarm.
						const matchesRoot = rootId === sessionId;
						const memberMatch = snapshot?.members?.find((m) => m.sessionId === sessionId);
						if (!matchesRoot && !memberMatch) return;
						writeEvent({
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
						unsubscribe();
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
					if (!sessionId || !message) {
						sendJson(res, 400, { ok: false, message: "sessionId and message are required" });
						return;
					}
					const resolved = store.resolveBySessionId(sessionId);
					if (!resolved || !resolved.swarm.active) {
						sendJson(res, 404, { ok: false, message: "No active swarm for this session" });
						return;
					}
					const result = await runtime.postToBoard(resolved.swarm, "user", message, { kind: "post" });
					sendJson(res, 200, {
						ok: true,
						post: result.post,
						woken: result.woken,
						errors: result.errors
					});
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
										`3. IMMEDIATELY spawn parallel workers via \`swarm({ action: "add", name, brief, workspace })\` (prefer \`workspace: "share"\` when multiple workers edit files concurrently, or clearly partition file ownership; use \`workspace: "inherit"\` for read-only reviewers/verifiers).`,
										`4. End your turn immediately after spawning workers — you will be automatically woken when workers post back with \`@coordinator\`.`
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
