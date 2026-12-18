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

import { open, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { boundSummary, makeUserMessage } from "./dsh-compat.js";
import { isSafeLocalAbsolutePath, resolveDshHome } from "./state.js";

/** Create an HTTP-tagged Error. */
function httpError(statusCode, message) {
	const err = new Error(message);
	err.statusCode = statusCode;
	return err;
}

/** Read JSON object body with a 512 KB cap and abort/close safety. */
function readJsonBody(req) {
	return new Promise((resolvePromise, reject) => {
		let total = 0;
		let settled = false;
		const chunks = [];
		const cleanup = () => {
			req.removeListener?.("data", onData);
			req.removeListener?.("end", onEnd);
			req.removeListener?.("error", onError);
			req.removeListener?.("aborted", onAborted);
			req.removeListener?.("close", onClose);
		};
		const fail = (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};
		const onData = (chunk) => {
			if (settled) return;
			total += chunk.length;
			if (total > 512 * 1024) {
				req.pause?.();
				fail(httpError(413, "Request body too large"));
				return;
			}
			chunks.push(chunk);
		};
		const onEnd = () => {
			if (settled) return;
			try {
				const raw = Buffer.concat(chunks).toString("utf8").trim();
				const parsed = raw ? JSON.parse(raw) : {};
				if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
					fail(httpError(400, "JSON body must be an object"));
					return;
				}
				settled = true;
				cleanup();
				resolvePromise(parsed);
			} catch {
				fail(httpError(400, "Invalid JSON body"));
			}
		};
		const onError = (err) => fail(err);
		const onAborted = () => fail(httpError(400, "Request aborted"));
		const onClose = () => {
			if (!settled && !req.complete) {
				fail(httpError(400, "Request closed prematurely"));
			}
		};
		req.on("data", onData);
		req.on("end", onEnd);
		req.on("error", onError);
		req.once?.("aborted", onAborted);
		req.once?.("close", onClose);
	});
}

function sendJson(res, status, payload) {
	if (res.headersSent || res.writableEnded || res.destroyed) return;
	res.statusCode = status;
	res.setHeader("content-type", "application/json; charset=utf-8");
	res.setHeader("cache-control", "no-store");
	res.end(JSON.stringify(payload));
}

function isJsonContentType(req) {
	const raw = req.headers?.["content-type"];
	if (typeof raw !== "string") return false;
	return raw.split(";", 1)[0].trim().toLowerCase() === "application/json";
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

/** Verify image magic bytes match the expected MIME type (defense-in-depth). */
function matchesImageMagic(buf, mime) {
	if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
	if (mime === "image/png") {
		return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
	}
	if (mime === "image/jpeg") {
		return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
	}
	if (mime === "image/gif") {
		return buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38;
	}
	if (mime === "image/webp") {
		return (
			buf[0] === 0x52 &&
			buf[1] === 0x49 &&
			buf[2] === 0x46 &&
			buf[3] === 0x46 &&
			buf[8] === 0x57 &&
			buf[9] === 0x45 &&
			buf[10] === 0x42 &&
			buf[11] === 0x50
		);
	}
	return false;
}

/** Check whether canonical path `targetReal` resides inside `rootReal`. */
function isWithinRealRoot(rootReal, targetReal) {
	const a = process.platform === "win32" ? resolve(rootReal).toLowerCase() : resolve(rootReal);
	const b = process.platform === "win32" ? resolve(targetReal).toLowerCase() : resolve(targetReal);
	const rel = relative(a, b);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Collect canonical allowed artifact roots for a swarm (member workspaces/repos + dedicated swarm-artifacts dir). */
async function collectAllowedArtifactRoots(swarm) {
	const rawRoots = new Set();
	for (const m of Object.values(swarm?.members ?? {})) {
		if (m?.workspacePath) rawRoots.add(m.workspacePath);
		if (m?.worktreeRoot) rawRoots.add(m.worktreeRoot);
		if (m?.repoRoot) rawRoots.add(m.repoRoot);
	}
	rawRoots.add(join(resolveDshHome(), "swarm-artifacts"));
	const canonical = [];
	for (const r of rawRoots) {
		try {
			canonical.push(await realpath(r));
		} catch {
			// Skip nonexistent root.
		}
	}
	return canonical;
}

/**
 * Register the `/dsh-plugin-swarm/api` HTTP + SSE routes on `ctx.webServer`.
 * @param {import("@deepseek-ai/cordis").Context} ctx
 * @param {import("./runtime.js").SwarmRuntime} runtime
 * @param {import("./state.js").SwarmStore} store
 */
export function registerSwarmApi(ctx, runtime, store) {
	if (!ctx.get("webServer")?.register) return () => {};

	/** @type {Set<() => void>} Active SSE cleanup callbacks closed on plugin unload. */
	const activeStreams = new Set();

	const unregister = ctx.webServer.register({
		kind: "prefix",
		auth: "required",
		path: "/dsh-plugin-swarm/api",
		handler: async (req, res, peer) => {
			// Fail-closed owner-only access (matches DSH rpc-host.ts & official plugins).
			if (!peer || peer.principal?.kind !== "owner") {
				sendJson(res, 403, { ok: false, message: "Forbidden: owner principal required" });
				return;
			}

			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const pathname = url.pathname.replace(/\/+$/, "") || "/";
			const method = req.method ?? "GET";

			if (method === "POST" && !isJsonContentType(req)) {
				sendJson(res, 415, { ok: false, message: "Content-Type must be application/json" });
				return;
			}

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
						viewingMember: resolved?.memberName ?? null,
						armed: runtime.isSessionArmed(sessionId)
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
					const transcript = await runtime.getMemberTranscript(resolved.swarm.rootSessionId, member);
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

				// ── GET /artifact?sessionId=...&id=... (registered screenshot images inside allowed swarm roots only) ──
				if (method === "GET" && pathname === "/dsh-plugin-swarm/api/artifact") {
					const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
					const id = url.searchParams.get("id")?.trim() ?? "";
					if (!sessionId || !id) {
						sendJson(res, 400, { ok: false, message: "sessionId and id are required" });
						return;
					}
					const resolved = store.resolveBySessionId(sessionId);
					const shot = resolved?.swarm?.screenshots?.find((s) => s.id === id);
					if (!shot || typeof shot.path !== "string" || !shot.path) {
						sendJson(res, 404, { ok: false, message: "Artifact not found" });
						return;
					}
					// Reject UNC/mixed-slash network paths (`\/host`, `/\host`, `\\host`, `//host`),
					// Windows drive-less root paths (`\foo`), device paths, and relative paths BEFORE any fs syscall.
					if (!isSafeLocalAbsolutePath(shot.path)) {
						sendJson(res, 403, { ok: false, message: "Artifact path is not allowed" });
						return;
					}
					const mime = imageMimeType(shot.path);
					if (!mime) {
						sendJson(res, 400, { ok: false, message: "Unsupported artifact type" });
						return;
					}
					let targetReal;
					try {
						targetReal = await realpath(shot.path);
					} catch {
						sendJson(res, 404, { ok: false, message: "Artifact not found" });
						return;
					}
					const allowedRoots = await collectAllowedArtifactRoots(resolved.swarm);
					if (!allowedRoots.some((rootReal) => isWithinRealRoot(rootReal, targetReal))) {
						sendJson(res, 403, { ok: false, message: "Artifact path outside allowed swarm workspace" });
						return;
					}
					let fh;
					try {
						fh = await open(targetReal, "r");
						const st = await fh.stat();
						if (!st.isFile()) {
							sendJson(res, 404, { ok: false, message: "Artifact not found" });
							return;
						}
						if (st.size > 15 * 1024 * 1024) {
							sendJson(res, 413, { ok: false, message: "Artifact exceeds 15MB limit" });
							return;
						}
						const buf = await fh.readFile();
						if (!matchesImageMagic(buf, mime)) {
							sendJson(res, 400, { ok: false, message: "Artifact is not a valid image file" });
							return;
						}
						if (res.headersSent || res.writableEnded || res.destroyed) return;
						res.statusCode = 200;
						res.setHeader("content-type", mime);
						res.setHeader("x-content-type-options", "nosniff");
						res.setHeader("cache-control", "private, max-age=300");
						res.end(buf);
					} finally {
						try {
							await fh?.close?.();
						} catch {}
					}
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

					let closed = false;
					let backpressured = false;
					let pendingControl = null;
					let watchedRootId = null;
					let unsubTelemetry = null;
					let unsubscribeStore = () => {};
					let unsubscribeArm = () => {};
					let heartbeat = null;
					const peerSignal = peer?.signal;

					const cleanup = () => {
						if (closed) return;
						closed = true;
						pendingControl = null;
						activeStreams.delete(closeStream);
						if (peerSignal) {
							try {
								peerSignal.removeEventListener("abort", closeStream);
							} catch {}
						}
						if (heartbeat) {
							clearInterval(heartbeat);
							heartbeat = null;
						}
						try {
							unsubscribeStore();
						} catch {}
						try {
							unsubscribeArm();
						} catch {}
						if (unsubTelemetry) {
							try {
								unsubTelemetry();
							} catch {}
							unsubTelemetry = null;
						}
					};

					const closeStream = () => {
						cleanup();
						if (!res.writableEnded && !res.destroyed) {
							try {
								res.end();
							} catch {}
						}
					};
					activeStreams.add(closeStream);

					if (peerSignal?.aborted) {
						closeStream();
						return;
					}
					peerSignal?.addEventListener?.("abort", closeStream, { once: true });

					const flushPending = () => {
						if (closed || res.writableEnded || res.destroyed) return;
						backpressured = false;
						if (pendingControl) {
							const nextPayload = pendingControl;
							pendingControl = null;
							writeEvent(nextPayload);
						}
					};

					const writeEvent = (payload) => {
						if (closed || res.writableEnded || res.destroyed) return;
						// Close stalled clients whose write buffer grew beyond 2 MB.
						if (typeof res.writableLength === "number" && res.writableLength > 2 * 1024 * 1024) {
							closeStream();
							return;
						}
						if (backpressured) {
							// Drop high-frequency telemetry deltas under backpressure; coalesce latest snapshot/arm.
							if (payload?.type !== "telemetry") pendingControl = payload;
							return;
						}
						try {
							const ok = res.write(`data: ${JSON.stringify(payload)}\n\n`);
							if (ok === false) {
								backpressured = true;
								res.once?.("drain", flushPending);
							}
						} catch {
							cleanup();
						}
					};

					const attachTelemetry = (rootId) => {
						if (closed || !rootId || watchedRootId === rootId) return;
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
						viewingMember: initial?.memberName ?? null,
						armed: runtime.isSessionArmed(sessionId)
					});

					unsubscribeArm = runtime.subscribeArmed((armedSid, armed) => {
						if (armedSid !== sessionId) return;
						writeEvent({ type: "arm", armed });
					});

					unsubscribeStore = store.subscribeAll((rootId, snapshot) => {
						const matchesRoot = rootId === sessionId;
						const memberMatch = snapshot?.members?.find((m) => m.sessionId === sessionId);
						if (!matchesRoot && !memberMatch) return;
						attachTelemetry(rootId);
						writeEvent({
							type: "snapshot",
							swarm: snapshot,
							viewingMember: memberMatch?.name ?? "coordinator",
							armed: runtime.isSessionArmed(sessionId)
						});
					});

					heartbeat = setInterval(() => {
						if (closed || res.writableEnded || res.destroyed) {
							cleanup();
							return;
						}
						try {
							res.write(": keepalive\n\n");
						} catch {
							cleanup();
						}
					}, 20_000);
					heartbeat.unref?.();

					// Attach lifecycle cleanup to `res` (in Node 24, `req` may emit `close` once request body ends).
					res.once("close", cleanup);
					res.once("error", cleanup);
					return;
				}

				// ── POST /arm (Composer toolbar 1-click Swarm toggle for next message) ──
				if (method === "POST" && pathname === "/dsh-plugin-swarm/api/arm") {
					const body = await readJsonBody(req);
					const sessionId = String(body.sessionId ?? "").trim();
					if (!sessionId || sessionId.length > 200) {
						sendJson(res, 400, { ok: false, message: "valid sessionId is required" });
						return;
					}
					const wantArmed = Boolean(body.armed);
					const existing = store.resolveBySessionId(sessionId);
					if (existing && existing.memberName !== "coordinator") {
						sendJson(res, 400, { ok: false, message: "Cannot arm Swarm inside a worker session" });
						return;
					}
					if (wantArmed && existing?.swarm?.active) {
						sendJson(res, 400, { ok: false, message: "Swarm is already active for this session" });
						return;
					}
					const agent = ctx.get("agents")?.get(sessionId);
					const sessionRec = ctx.get("sessions")?.get?.(sessionId);
					if (
						agent?.session?.header?.origin === "subagent" ||
						sessionRec?.header?.origin === "subagent"
					) {
						sendJson(res, 400, { ok: false, message: "Cannot arm Swarm inside a subagent session" });
						return;
					}
					const armed = runtime.setSessionArmed(sessionId, wantArmed);
					sendJson(res, 200, { ok: true, armed });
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
					const existing = store.resolveBySessionId(sessionId);
					if (existing && existing.memberName !== "coordinator") {
						sendJson(res, 400, {
							ok: false,
							message: "Cannot start a nested swarm inside a worker session. Open the Coordinator session instead."
						});
						return;
					}
					if (existing?.swarm?.active) {
						sendJson(res, 409, {
							ok: false,
							message: "Swarm is already active for this session."
						});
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
					if (agent.session?.header?.origin === "subagent") {
						sendJson(res, 400, {
							ok: false,
							message: "Cannot start a swarm inside a subagent session."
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
										`3. IMMEDIATELY spawn parallel workers via \`swarm({ action: "add", name, brief, workspace })\` — OMIT \`model\` so every worker inherits your active model; use \`workspace: "share"\` for concurrent editors (starts from committed Git HEAD) and \`workspace: "inherit"\` for readers/verifiers.`,
										`4. Call \`swarm({ action: "plan", goal_title, goal_line, plan_tasks, threads })\` so the Swarm Overview UI displays the goal, each worker's task, and work groups.`,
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
				const status = Number(err?.statusCode) || 500;
				const isFsError = Boolean(err?.code && /^(ENOENT|EISDIR|EACCES|EPERM|ENOTDIR)$/.test(String(err.code)));
				const message =
					status >= 500 && isFsError
						? "Internal server error"
						: err instanceof Error
							? err.message
							: String(err);
				sendJson(res, status, { ok: false, message });
			}
		}
	});

	return () => {
		for (const close of [...activeStreams]) {
			try {
				close();
			} catch {}
		}
		activeStreams.clear();
		try {
			unregister?.();
		} catch {}
	};
}
