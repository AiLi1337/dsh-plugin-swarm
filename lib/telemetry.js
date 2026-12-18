// @ts-check
/**
 * Real-time telemetry & live transcript engine for Swarm members.
 *
 * Hooks directly into DSH's `agent/assistant-stream`, `session/event`,
 * `agent/status`, and `agent/error` events for both the Coordinator and every
 * spawned worker, enabling:
 * - Instant live phase tracking (`thinking` / `responding` / `tool` / `idle` / `error`)
 * - Real-time streaming reasoning (thinking) & text previews on every member card
 * - Live active tool calls with compact argument summaries & elapsed timers
 * - Cumulative token usage accounting (`input`, `output`, `cacheRead`, `reasoning`, `total`)
 * - Full structured chronological transcripts (incoming messages, thinking blocks,
 *   tool call cards + results, assistant replies, plus live in-flight streaming blocks)
 * - In-memory event retention + disk `.v4.jsonl.zstd` fallback so even killed/stopped
 *   workers remain inspectable!
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { resolveDshHome } from "./state.js";

const MAX_LIVE_BUFFER = 48_000;
const MAX_CACHED_EVENTS = 400;
const STREAM_THROTTLE_MS = 120;

/** Collapse whitespace and take a clean tail preview for compact member cards. */
function tailPreview(text, maxChars = 160) {
	if (typeof text !== "string" || !text) return "";
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxChars) return collapsed;
	return `…${collapsed.slice(-(maxChars - 1))}`;
}

/** Collapse whitespace and take a clean head preview. */
function headPreview(text, maxChars = 160) {
	if (typeof text !== "string" || !text) return "";
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxChars) return collapsed;
	return `${collapsed.slice(0, maxChars - 1)}…`;
}

/** Append text to a bounded rolling buffer (keeping the tail). */
function appendBounded(buf, delta, maxLen = MAX_LIVE_BUFFER) {
	if (!delta) return buf;
	const next = buf + delta;
	return next.length > maxLen ? next.slice(-maxLen) : next;
}

/** Extract a short human-readable summary of a tool's JSON arguments. */
export function summarizeToolArgs(name, rawArgs) {
	if (!rawArgs) return "";
	try {
		const obj = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
		if (!obj || typeof obj !== "object") return headPreview(String(rawArgs), 90);
		// Pick the most informative argument first (command, path, file, query, message, action, etc.)
		const priorityKeys = [
			"command",
			"CommandLine",
			"cmd",
			"path",
			"Path",
			"file_path",
			"filePath",
			"pattern",
			"query",
			"url",
			"action",
			"name",
			"message",
			"title"
		];
		const parts = [];
		for (const k of priorityKeys) {
			if (obj[k] !== undefined && obj[k] !== null && obj[k] !== "") {
				const val = typeof obj[k] === "string" ? obj[k] : JSON.stringify(obj[k]);
				parts.push(k === "action" && name === "swarm" ? val : `${k}=${headPreview(val, 64)}`);
				if (parts.length >= 2) break;
			}
		}
		if (parts.length > 0) return parts.join(", ");
		const firstKey = Object.keys(obj)[0];
		if (!firstKey) return "";
		const v = obj[firstKey];
		return `${firstKey}=${headPreview(typeof v === "string" ? v : JSON.stringify(v), 70)}`;
	} catch {
		return headPreview(String(rawArgs), 90);
	}
}

/** Format raw JSON arguments nicely for the Inspector detail view. */
function prettyJson(raw) {
	if (typeof raw !== "string") return JSON.stringify(raw ?? {}, null, 2);
	try {
		return JSON.stringify(JSON.parse(raw), null, 2);
	} catch {
		return raw;
	}
}

/** Extract plain text from ContentBlock[]. */
function extractBlocksText(blocks, blockType = "text") {
	if (!Array.isArray(blocks)) return "";
	return blocks
		.filter((b) => b && typeof b === "object" && b.type === blockType && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

/** Sum usage deltas safely. */
function addUsage(acc, usage) {
	if (!usage || typeof usage !== "object") return;
	const input = Number(usage.inputTokens ?? 0) || 0;
	const output = Number(usage.outputTokens ?? 0) || 0;
	const cacheRead = Number(usage.cacheReadTokens ?? 0) || 0;
	const cacheWrite = Number(usage.cacheWriteTokens ?? 0) || 0;
	const reasoning = Number(usage.reasoningTokens ?? 0) || 0;
	const stepTotal = Number(usage.totalTokens ?? 0) || input + output + cacheRead + cacheWrite;
	acc.input += input;
	acc.output += output;
	acc.cacheRead += cacheRead;
	acc.cacheWrite += cacheWrite;
	acc.reasoning += reasoning;
	acc.total += stepTotal;
}

/**
 * Best-effort reader for a persisted DSH v4 `.jsonl.zstd` session file on disk,
 * used only when a worker is cold/stopped/killed and not in memory.
 */
function readPersistedSessionEvents(sessionId) {
	if (!sessionId || typeof zlib.zstdDecompressSync !== "function") return [];
	try {
		const sessionsRoot = join(resolveDshHome(), "sessions");
		if (!existsSync(sessionsRoot)) return [];
		const targetFile = `${sessionId}.v4.jsonl.zstd`;
		const candidates = [join(sessionsRoot, targetFile)];
		// Also check one level of workspace/profile subdirectories if present.
		for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				candidates.push(join(sessionsRoot, entry.name, targetFile));
			}
		}
		const found = candidates.find((p) => existsSync(p));
		if (!found) return [];

		const raw = readFileSync(found);
		// Zstd magic header: 28 b5 2f fd — split concatenated zstd frames.
		const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
		const offsets = [];
		let idx = 0;
		while ((idx = raw.indexOf(magic, idx)) !== -1) {
			offsets.push(idx);
			idx += 4;
		}
		const events = [];
		for (let i = 0; i < offsets.length; i++) {
			const start = offsets[i];
			const end = i + 1 < offsets.length ? offsets[i + 1] : raw.length;
			try {
				const frameText = zlib.zstdDecompressSync(raw.subarray(start, end)).toString("utf8");
				for (const line of frameText.split(/\r?\n/)) {
					if (!line.trim()) continue;
					const parsed = JSON.parse(line);
					if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
						events.push(parsed);
					}
				}
			} catch {
				// Skip malformed frame.
			}
		}
		return events;
	} catch {
		return [];
	}
}

/** Convert a sequence of DSH SessionEvents into clean structured transcript items. */
export function buildTranscriptFromEvents(events, limit = 120) {
	if (!Array.isArray(events) || events.length === 0) return [];
	const items = [];
	const toolByCallId = new Map();

	for (const ev of events) {
		if (!ev || typeof ev !== "object") continue;
		const time = Number(ev.time ?? 0) || 0;
		const seq = Number(ev.seq ?? 0) || 0;

		if (ev.type === "user/message") {
			const msg = ev.data;
			const kind = msg?.source?.kind ?? "user";
			// Skip internal runtime-context snapshots / system noise in transcript view.
			if (kind === "runtime-context" || msg?.source?.form === "snapshot") continue;
			const text = extractBlocksText(msg?.content, "text").trim();
			if (!text) continue;
			items.push({
				id: `u-${seq}`,
				seq,
				time,
				kind: "user",
				sourceKind: kind,
				summary: msg?.source?.summary ?? "",
				text: text.length > 6000 ? `${text.slice(0, 6000)}\n…(truncated)` : text
			});
			continue;
		}

		if (ev.type === "assistant/message") {
			const msg = ev.data?.message;
			const content = Array.isArray(msg?.content) ? msg.content : [];
			const turn = Number(ev.data?.turn ?? 0);
			const step = Number(ev.data?.step ?? 0);
			const reasoning = extractBlocksText(content, "reasoning").trim();
			const text = extractBlocksText(content, "text").trim();
			const toolCalls = content.filter((b) => b && b.type === "tool-call");

			if (reasoning) {
				items.push({
					id: `r-${seq}`,
					seq,
					time,
					turn,
					step,
					kind: "reasoning",
					chars: reasoning.length,
					text: reasoning.length > 16_000 ? `${reasoning.slice(0, 16_000)}\n…(truncated)` : reasoning
				});
			}

			for (const tc of toolCalls) {
				const entry = {
					id: `tc-${seq}-${tc.id}`,
					seq,
					time,
					turn,
					step,
					kind: "tool",
					callId: String(tc.id ?? ""),
					name: String(tc.name ?? "tool"),
					argsPreview: summarizeToolArgs(tc.name, tc.arguments),
					argsFormatted: prettyJson(tc.arguments).slice(0, 4000),
					status: "running",
					output: "",
					isError: false,
					durationMs: null
				};
				items.push(entry);
				if (entry.callId) toolByCallId.set(entry.callId, entry);
			}

			if (text) {
				items.push({
					id: `a-${seq}`,
					seq,
					time,
					turn,
					step,
					kind: "assistant",
					model: msg?.source?.model ? `${msg.source.provider ? `${msg.source.provider}/` : ""}${msg.source.model}` : "",
					usage: ev.data?.usage ?? null,
					interrupted: Boolean(ev.data?.interrupted),
					text: text.length > 12_000 ? `${text.slice(0, 12_000)}\n…(truncated)` : text
				});
			}
			continue;
		}

		if (ev.type === "tool/call") {
			const callId = String(ev.data?.callId ?? "");
			if (callId && toolByCallId.has(callId)) continue;
			const entry = {
				id: `tc-${seq}-${callId}`,
				seq,
				time,
				turn: Number(ev.data?.turn ?? 0),
				step: Number(ev.data?.step ?? 0),
				kind: "tool",
				callId,
				name: String(ev.data?.name ?? "tool"),
				argsPreview: summarizeToolArgs(ev.data?.name, ev.data?.arguments),
				argsFormatted: prettyJson(ev.data?.arguments).slice(0, 4000),
				status: "running",
				output: "",
				isError: false,
				durationMs: null
			};
			items.push(entry);
			if (callId) toolByCallId.set(callId, entry);
			continue;
		}

		if (ev.type === "tool/result") {
			const msg = ev.data?.message;
			const callId = String(msg?.toolCallId ?? msg?.source?.callId ?? "");
			const isError = Boolean(msg?.isError || ev.data?.error);
			const outText = extractBlocksText(msg?.content, "text").trim();
			const errReason = ev.data?.error?.reason || ev.data?.error?.name || "";
			const combined = outText || errReason || "(empty result)";
			const clipped = combined.length > 5000 ? `${combined.slice(0, 5000)}\n…(truncated)` : combined;

			const existing = callId ? toolByCallId.get(callId) : undefined;
			if (existing) {
				existing.status = isError ? "error" : "ok";
				existing.isError = isError;
				existing.output = clipped;
				if (time && existing.time && time >= existing.time) {
					existing.durationMs = time - existing.time;
				}
			} else {
				items.push({
					id: `tr-${seq}`,
					seq,
					time,
					kind: "tool",
					callId,
					name: "tool",
					argsPreview: "",
					argsFormatted: "",
					status: isError ? "error" : "ok",
					isError,
					output: clipped,
					durationMs: null
				});
			}
			continue;
		}

		if (ev.type === "turn/end" && ev.data?.reason?.kind === "error") {
			items.push({
				id: `err-${seq}`,
				seq,
				time,
				turn: Number(ev.data?.turn ?? 0),
				kind: "error",
				text: String(ev.data.reason.error?.message ?? "Turn failed")
			});
		}
	}

	return items.length > limit ? items.slice(-limit) : items;
}

export class SwarmTelemetry {
	/** @param {import("@deepseek-ai/cordis").Context} [rootCtx] */
	constructor(rootCtx) {
		this.rootCtx = rootCtx ?? null;
		/** @type {Map<string, any>} sessionId -> live state record */
		this.states = new Map();
		/** @type {Map<string, Set<(payload: any) => void>>} rootSessionId -> stream listeners */
		this.streamListeners = new Map();
		/** @type {Map<string, ReturnType<typeof setTimeout>>} throttle timers keyed by `${rootId}:${member}` */
		this.throttleTimers = new Map();
		this.rootDisposers = [];

		// Unscoped root listener receives every session's events regardless of scope key.
		if (this.rootCtx?.on) {
			this.rootDisposers.push(
				this.rootCtx.on("session/event", (session, event) => {
					const sid = session?.id;
					if (!sid) return;
					const st = this.states.get(sid);
					if (!st) return;
					this.handleSessionEvent(st, event);
				})
			);
		}
	}

	/** Ensure a mutable telemetry record exists for a member sessionId. */
	ensureState(rootSessionId, memberName, sessionId) {
		let st = this.states.get(sessionId);
		if (!st) {
			st = {
				rootSessionId,
				memberName,
				sessionId,
				phase: "idle", // idle | thinking | responding | tool | error
				turn: 0,
				step: 0,
				turnStartedAt: null,
				totalActiveMs: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 },
				activeTools: new Map(), // callId -> { callId, name, argsPreview, startedAt }
				liveThinking: "",
				liveText: "",
				liveToolDrafts: new Map(), // id -> { id, name, args }
				lastThinkingPreview: "",
				lastAction: "",
				lastError: "",
				cachedEvents: [],
				lastSeenSeq: -1,
				agentRef: null,
				updatedAt: Date.now()
			};
			this.states.set(sessionId, st);
		} else {
			st.rootSessionId = rootSessionId;
			st.memberName = memberName;
		}
		return st;
	}

	/** Process a single committed SessionEvent with seq deduplication. */
	handleSessionEvent(st, event) {
		if (!event || typeof event !== "object") return;
		const seq = typeof event.seq === "number" ? event.seq : -1;
		if (seq >= 0 && seq <= st.lastSeenSeq) return;
		if (seq >= 0) st.lastSeenSeq = seq;

		const rootId = st.rootSessionId;
		const memberName = st.memberName;
		st.updatedAt = Date.now();
		this.recordCachedEvent(st, event);

		if (event.type === "turn/start") {
			st.turn = Number(event.data?.turn ?? st.turn + 1);
			st.step = 0;
			st.turnStartedAt = Number(event.time ?? Date.now());
			st.phase = "thinking";
			st.lastError = "";
			st.activeTools.clear();
			this.emitUpdate(rootId, memberName, st, true);
		} else if (event.type === "step/start") {
			st.turn = Number(event.data?.turn ?? st.turn);
			st.step = Number(event.data?.step ?? st.step + 1);
			st.phase = "thinking";
			this.emitUpdate(rootId, memberName, st, true);
		} else if (event.type === "assistant/message") {
			addUsage(st.tokens, event.data?.usage);
			const content = event.data?.message?.content;
			const reasoning = extractBlocksText(content, "reasoning");
			if (reasoning) st.lastThinkingPreview = tailPreview(reasoning, 160);
			const text = extractBlocksText(content, "text");
			if (text) st.lastAction = headPreview(text, 140);
			st.liveThinking = "";
			st.liveText = "";
			st.liveToolDrafts.clear();
			this.emitUpdate(rootId, memberName, st, true);
		} else if (event.type === "tool/call") {
			const callId = String(event.data?.callId ?? `call-${seq}`);
			const name = String(event.data?.name ?? "tool");
			const argsPreview = summarizeToolArgs(name, event.data?.arguments);
			st.activeTools.set(callId, {
				callId,
				name,
				argsPreview,
				startedAt: Number(event.time ?? Date.now())
			});
			st.phase = "tool";
			st.lastAction = argsPreview ? `${name}: ${argsPreview}` : name;
			this.emitUpdate(rootId, memberName, st, true);
		} else if (event.type === "tool/result") {
			const callId = String(event.data?.message?.toolCallId ?? event.data?.message?.source?.callId ?? "");
			if (callId) st.activeTools.delete(callId);
			if (st.activeTools.size === 0 && st.agentRef?.status === "running") {
				st.phase = "thinking";
			}
			this.emitUpdate(rootId, memberName, st, true);
		} else if (event.type === "turn/end") {
			if (st.turnStartedAt) {
				st.totalActiveMs += Math.max(0, Date.now() - st.turnStartedAt);
				st.turnStartedAt = null;
			}
			st.activeTools.clear();
			st.liveThinking = "";
			st.liveText = "";
			st.liveToolDrafts.clear();
			if (event.data?.reason?.kind === "error") {
				st.phase = "error";
				st.lastError = String(event.data.reason.error?.message ?? "Turn failed");
			} else {
				st.phase = "idle";
			}
			this.emitUpdate(rootId, memberName, st, true);
		}
	}

	/** Attach real-time stream & session event observers to any live agent (coordinator or worker). */
	observeAgent(swarm, memberName, agent) {
		if (!agent?.id || !agent?.ctx) return () => {};
		const rootId = swarm.rootSessionId;
		const st = this.ensureState(rootId, memberName, agent.id);
		st.agentRef = agent;

		// Hydrate cumulative usage & cached events from any existing session log.
		this.hydrateFromSession(st, agent.session);
		if (agent.status === "running" && !st.turnStartedAt) {
			st.turnStartedAt = Date.now();
			if (st.phase === "idle") st.phase = "thinking";
		}

		const disposers = [];

		// 1. Live streaming chunks (thinking deltas, text deltas, tool call deltas, usage)
		disposers.push(
			agent.ctx.on("agent/assistant-stream", ({ frame }) => {
				if (!frame) return;
				st.updatedAt = Date.now();
				if (frame.type === "start") {
					st.turn = Number(frame.turn ?? st.turn);
					st.step = Number(frame.step ?? st.step);
					st.liveThinking = "";
					st.liveText = "";
					st.liveToolDrafts.clear();
					if (!st.turnStartedAt) st.turnStartedAt = Date.now();
					st.phase = "thinking";
					st.lastError = "";
					this.emitUpdate(rootId, memberName, st, true);
					return;
				}
				if (frame.type === "chunk" && frame.chunk) {
					const c = frame.chunk;
					if (c.type === "block-start") {
						if (c.blockType === "reasoning") st.phase = "thinking";
						else if (c.blockType === "text") st.phase = "responding";
						else if (c.blockType === "tool-call") st.phase = "tool";
						this.emitUpdate(rootId, memberName, st, false);
					} else if (c.type === "reasoning-delta" && typeof c.text === "string") {
						st.phase = "thinking";
						st.liveThinking = appendBounded(st.liveThinking, c.text);
						st.lastThinkingPreview = tailPreview(st.liveThinking, 160);
						this.emitUpdate(rootId, memberName, st, false);
					} else if (c.type === "text-delta" && typeof c.text === "string") {
						st.phase = "responding";
						st.liveText = appendBounded(st.liveText, c.text);
						this.emitUpdate(rootId, memberName, st, false);
					} else if (c.type === "tool-call-delta") {
						st.phase = "tool";
						const id = String(c.id ?? c.index ?? "tc");
						const prev = st.liveToolDrafts.get(id) ?? { id, name: "", args: "" };
						if (c.name) prev.name = c.name;
						if (c.argumentsDelta) prev.args = appendBounded(prev.args, c.argumentsDelta, 4000);
						st.liveToolDrafts.set(id, prev);
						if (prev.name) {
							st.lastAction = `${prev.name}(${summarizeToolArgs(prev.name, prev.args)})`;
						}
						this.emitUpdate(rootId, memberName, st, false);
					} else if (c.type === "usage" && c.usage) {
						st.liveUsage = c.usage;
						this.emitUpdate(rootId, memberName, st, false);
					}
					return;
				}
				if (frame.type === "end") {
					st.liveThinking = "";
					st.liveText = "";
					st.liveToolDrafts.clear();
					st.liveUsage = null;
					this.emitUpdate(rootId, memberName, st, true);
				}
			})
		);

		// 2. Scoped session/event fallback (deduplicated via lastSeenSeq with root listener).
		disposers.push(
			agent.ctx.on("session/event", (session, event) => {
				if (session?.id && session.id !== agent.id) return;
				this.handleSessionEvent(st, event);
			})
		);

		// 3. Agent status flips (`idle` <-> `running`)
		disposers.push(
			agent.ctx.on("agent/status", ({ status }) => {
				st.updatedAt = Date.now();
				if (status === "running") {
					if (!st.turnStartedAt) st.turnStartedAt = Date.now();
					if (st.phase === "idle" || st.phase === "error") st.phase = "thinking";
					st.lastError = "";
				} else {
					if (st.turnStartedAt) {
						st.totalActiveMs += Math.max(0, Date.now() - st.turnStartedAt);
						st.turnStartedAt = null;
					}
					st.activeTools.clear();
					st.liveThinking = "";
					st.liveText = "";
					st.liveToolDrafts.clear();
					if (st.phase !== "error") st.phase = "idle";
				}
				this.emitUpdate(rootId, memberName, st, true);
			})
		);

		// 4. Agent errors
		disposers.push(
			agent.ctx.on("agent/error", ({ error }) => {
				st.updatedAt = Date.now();
				st.phase = "error";
				st.lastError = error instanceof Error ? error.message : String(error ?? "Unknown error");
				st.activeTools.clear();
				st.liveThinking = "";
				st.liveText = "";
				if (st.turnStartedAt) {
					st.totalActiveMs += Math.max(0, Date.now() - st.turnStartedAt);
					st.turnStartedAt = null;
				}
				this.emitUpdate(rootId, memberName, st, true);
			})
		);

		return () => {
			for (const d of disposers) {
				try {
					d();
				} catch {}
			}
			// Flush final events into cache before detaching.
			this.hydrateFromSession(st, agent.session);
		};
	}

	/** Hydrate cached events & cumulative usage from a live session once. */
	hydrateFromSession(st, session) {
		if (!session?.snapshotEvents) return;
		try {
			const events = session.snapshotEvents();
			if (!Array.isArray(events) || events.length === 0) return;
			const freshTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
			let turn = 0;
			let step = 0;
			for (const ev of events) {
				if (ev?.type === "turn/start") turn = Number(ev.data?.turn ?? turn);
				else if (ev?.type === "step/start") step = Number(ev.data?.step ?? step);
				else if (ev?.type === "assistant/message") {
					addUsage(freshTokens, ev.data?.usage);
				}
			}
			st.turn = Math.max(st.turn, turn);
			st.step = Math.max(st.step, step);
			if (freshTokens.total > st.tokens.total) st.tokens = freshTokens;
			st.cachedEvents = events.length > MAX_CACHED_EVENTS ? events.slice(-MAX_CACHED_EVENTS) : [...events];
			const lastEv = events[events.length - 1];
			if (typeof lastEv?.seq === "number" && lastEv.seq > st.lastSeenSeq) {
				st.lastSeenSeq = lastEv.seq;
			}
		} catch {
			// Ignore session snapshot errors.
		}
	}

	recordCachedEvent(st, event) {
		st.cachedEvents.push(event);
		if (st.cachedEvents.length > MAX_CACHED_EVENTS) {
			st.cachedEvents = st.cachedEvents.slice(-MAX_CACHED_EVENTS);
		}
	}

	/** Compact live telemetry snapshot attached to every member in the swarm state. */
	getMemberLive(sessionId, memberStatus) {
		const st = this.states.get(sessionId);
		if (!st) {
			return {
				phase: memberStatus === "working" ? "thinking" : memberStatus === "killed" ? "killed" : "idle",
				turn: 0,
				step: 0,
				turnStartedAt: null,
				totalActiveMs: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 },
				activeTools: [],
				thinkingPreview: "",
				textPreview: "",
				lastAction: "",
				lastError: "",
				hasLiveStream: false
			};
		}

		const activeTools = [...st.activeTools.values()];
		// Include tool calls currently being streamed if not yet dispatched.
		if (activeTools.length === 0 && st.liveToolDrafts.size > 0) {
			for (const d of st.liveToolDrafts.values()) {
				if (d.name) {
					activeTools.push({
						callId: d.id,
						name: d.name,
						argsPreview: summarizeToolArgs(d.name, d.args),
						startedAt: st.updatedAt
					});
				}
			}
		}

		let phase = st.phase;
		if (memberStatus === "killed") phase = "killed";
		else if (memberStatus === "stopped" && phase !== "error") phase = "stopped";
		else if (memberStatus === "working" && phase === "idle") phase = "thinking";

		return {
			phase,
			turn: st.turn,
			step: st.step,
			turnStartedAt: st.turnStartedAt,
			totalActiveMs: st.totalActiveMs,
			tokens: { ...st.tokens },
			activeTools,
			thinkingPreview: st.liveThinking ? tailPreview(st.liveThinking, 180) : st.lastThinkingPreview,
			textPreview: st.liveText ? tailPreview(st.liveText, 160) : "",
			lastAction: st.lastAction,
			lastError: st.lastError,
			hasLiveStream: Boolean(st.liveThinking || st.liveText || activeTools.length > 0)
		};
	}

	/** Build full structured transcript + live streaming block for one member. */
	getMemberTranscript(swarm, memberName, liveAgent) {
		const member = swarm?.members?.[memberName];
		if (!member) return null;
		const st = this.states.get(member.sessionId);

		let rawEvents = [];
		if (liveAgent?.session?.snapshotEvents) {
			try {
				rawEvents = liveAgent.session.snapshotEvents();
			} catch {
				rawEvents = [];
			}
		}
		if ((!rawEvents || rawEvents.length === 0) && st?.cachedEvents?.length > 0) {
			rawEvents = st.cachedEvents;
		}
		if (!rawEvents || rawEvents.length === 0) {
			rawEvents = readPersistedSessionEvents(member.sessionId);
		}

		const items = buildTranscriptFromEvents(rawEvents, 160);
		const live = this.getMemberLive(member.sessionId, member.status);

		const streaming =
			st && (st.liveThinking || st.liveText || st.liveToolDrafts.size > 0)
				? {
						turn: st.turn,
						step: st.step,
						phase: st.phase,
						thinking: st.liveThinking,
						text: st.liveText,
						toolCalls: [...st.liveToolDrafts.values()].map((d) => ({
							id: d.id,
							name: d.name || "tool",
							argsPreview: summarizeToolArgs(d.name, d.args)
						}))
					}
				: null;

		return {
			memberName,
			sessionId: member.sessionId,
			status: member.status,
			live,
			items,
			streaming
		};
	}

	/** Subscribe to live telemetry/stream updates for a root swarm. */
	subscribeStream(rootSessionId, listener) {
		let set = this.streamListeners.get(rootSessionId);
		if (!set) {
			set = new Set();
			this.streamListeners.set(rootSessionId, set);
		}
		set.add(listener);
		return () => {
			set.delete(listener);
			if (set.size === 0) this.streamListeners.delete(rootSessionId);
		};
	}

	/** Throttled or immediate push of live member telemetry & streaming buffers to SSE subscribers. */
	emitUpdate(rootSessionId, memberName, st, immediate) {
		const set = this.streamListeners.get(rootSessionId);
		if (!set || set.size === 0) return;

		const key = `${rootSessionId}:${memberName}`;
		const flush = () => {
			this.throttleTimers.delete(key);
			const listeners = this.streamListeners.get(rootSessionId);
			if (!listeners || listeners.size === 0) return;
			const payload = {
				type: "telemetry",
				memberName,
				sessionId: st.sessionId,
				live: this.getMemberLive(st.sessionId, st.turnStartedAt ? "working" : "waiting"),
				streaming:
					st.liveThinking || st.liveText || st.liveToolDrafts.size > 0
						? {
								turn: st.turn,
								step: st.step,
								phase: st.phase,
								thinking: st.liveThinking,
								text: st.liveText,
								toolCalls: [...st.liveToolDrafts.values()].map((d) => ({
									id: d.id,
									name: d.name || "tool",
									argsPreview: summarizeToolArgs(d.name, d.args)
								}))
							}
						: null
			};
			for (const fn of listeners) {
				try {
					fn(payload);
				} catch {}
			}
		};

		if (immediate) {
			const pending = this.throttleTimers.get(key);
			if (pending) {
				clearTimeout(pending);
				this.throttleTimers.delete(key);
			}
			flush();
			return;
		}

		if (this.throttleTimers.has(key)) return;
		const timer = setTimeout(flush, STREAM_THROTTLE_MS);
		timer.unref?.();
		this.throttleTimers.set(key, timer);
	}

	dispose() {
		for (const d of this.rootDisposers) {
			try {
				d();
			} catch {}
		}
		this.rootDisposers = [];
		for (const t of this.throttleTimers.values()) clearTimeout(t);
		this.throttleTimers.clear();
		this.streamListeners.clear();
	}
}
