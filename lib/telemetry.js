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

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { resolveDshHome } from "./state.js";

const zstdDecompressAsync = typeof zlib.zstdDecompress === "function" ? promisify(zlib.zstdDecompress) : null;

const MAX_LIVE_BUFFER = 48_000;
const MAX_CACHED_EVENTS = 400;
const STREAM_THROTTLE_MS = 120;

/** Check whether a SessionEvent is a compaction/model-only replacement (non-append surfaceOp). */
function isReplacementSurfaceEvent(ev) {
	return Boolean(ev && ev.surfaceOp && ev.surfaceOp !== "append");
}

/** Encode a single path segment matching DSH `dsh-session-persistence-jsonl` `encodeSegment()`. */
function encodeDshSegment(raw) {
	if (!raw) return "";
	if (raw === ".") return "~002E";
	if (raw === "..") return "~002E~002E";
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		const ch = raw[i];
		if (/^[A-Za-z0-9._-]$/.test(ch)) {
			out += ch;
		} else {
			out += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
		}
	}
	return out;
}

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
	const stepTotal = Number(usage.totalTokens ?? 0) || input + output + cacheRead + cacheWrite + reasoning;
	acc.input += input;
	acc.output += output;
	acc.cacheRead += cacheRead;
	acc.cacheWrite += cacheWrite;
	acc.reasoning += reasoning;
	acc.total += stepTotal;
}

/** Provider-reported completion tokens matching DSH `dsh-session-stats` semantics. */
function extractOutputTokens(usage) {
	if (!usage || typeof usage !== "object") return null;
	const value = usage.outputTokens;
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Whether a single StreamChunk counts as a model token delta (matches `@deepseek-ai/dsh-llm`). */
function isTokenDeltaChunk(chunk) {
	if (!chunk || typeof chunk !== "object") return false;
	if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") {
		return typeof chunk.text === "string" && chunk.text !== "";
	}
	if (chunk.type === "tool-call-delta") {
		return (typeof chunk.argumentsDelta === "string" && chunk.argumentsDelta !== "") || chunk.name !== undefined;
	}
	return false;
}

/**
 * Extract the timestamp of the first token delta from a durable compact
 * `AssistantStreamRecord[]` (matches `assistantStreamFirstTokenTime` in `@deepseek-ai/dsh-llm`).
 * @param {any} stream
 * @returns {number | null}
 */
export function extractStreamFirstTokenTime(stream) {
	if (!Array.isArray(stream) || stream.length === 0) return null;
	for (const rec of stream) {
		if (!rec || typeof rec !== "object") continue;
		if (rec.type === "chunk") {
			if (isTokenDeltaChunk(rec.chunk) && typeof rec.time === "number" && Number.isFinite(rec.time)) {
				return rec.time;
			}
			continue;
		}
		if (rec.type === "tool-call-chunks" && rec.name !== undefined && typeof rec.time0 === "number" && Number.isFinite(rec.time0)) {
			return rec.time0;
		}
		if (rec.type === "text-chunks" || rec.type === "reasoning-chunks" || rec.type === "tool-call-chunks") {
			const fragments = rec.type === "tool-call-chunks" ? rec.args : rec.texts;
			if (!Array.isArray(fragments) || typeof rec.time0 !== "number" || !Number.isFinite(rec.time0)) continue;
			const dt = Array.isArray(rec.dt) ? rec.dt : [];
			let t = rec.time0;
			for (let i = 0; i < fragments.length; i++) {
				if (i > 0) {
					const stepDt = Number(dt[i - 1]);
					if (Number.isFinite(stepDt)) t += stepDt;
				}
				if (typeof fragments[i] === "string" && fragments[i] !== "") {
					return t;
				}
			}
		}
	}
	return null;
}

/** Lightweight CJK/ASCII-aware token estimate used ONLY while Step 1 is streaming before provider `usage` arrives. */
function estimateChunkTokens(chunk) {
	let text = "";
	if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") {
		text = typeof chunk.text === "string" ? chunk.text : "";
	} else if (chunk.type === "tool-call-delta") {
		text = (typeof chunk.name === "string" ? chunk.name : "") + (typeof chunk.argumentsDelta === "string" ? chunk.argumentsDelta : "");
	}
	if (!text) return 0;
	let cjk = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0x2e80) cjk += 1;
	}
	const ascii = text.length - cjk;
	return cjk * 0.65 + ascii * 0.27;
}

/** Round tokens/sec matching DSH `formatTokensPerSecond`: integer >= 10, 1 decimal below 10. */
function roundTps(tps) {
	if (!Number.isFinite(tps) || tps <= 0) return null;
	const clamped = Math.max(0, tps);
	return clamped >= 10 ? Math.round(clamped) : Math.round(clamped * 10) / 10;
}

/** Default empty speed reading attached to member live snapshots. */
function emptySpeed() {
	return { tps: null, estimated: false, lastStepTps: null, decodeTokens: 0, decodeMs: 0 };
}

/**
 * Structurally scan concatenated Zstd frames (and skippable frames) using the
 * RFC 8878 frame header & block header format so arbitrary compressed payload
 * bytes matching the 4-byte magic never corrupt frame boundaries.
 * @param {Buffer} buf
 * @returns {Array<[number, number]>}
 */
function scanZstdFrames(buf) {
	const frames = [];
	let offset = 0;
	const len = buf.length;
	while (offset + 4 <= len) {
		const magic = buf.readUInt32LE(offset);
		// Skippable frame: 0x184D2A50 .. 0x184D2A5F
		if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
			if (offset + 8 > len) break;
			const skipSize = buf.readUInt32LE(offset + 4);
			const next = offset + 8 + skipSize;
			if (next > len) break;
			offset = next;
			continue;
		}
		// Standard Zstd frame magic: 0xFD2FB528
		if (magic !== 0xfd2fb528) break;
		const frameStart = offset;
		let pos = offset + 4;
		if (pos >= len) break;

		const fhd = buf[pos++];
		// RFC 8878: reserved bits 3..4 in Frame_Header_Descriptor MUST be 0.
		if ((fhd & 0x18) !== 0) break;
		const fcsFlag = (fhd >>> 6) & 0x03;
		const singleSegment = Boolean((fhd >>> 5) & 0x01);
		const hasChecksum = Boolean((fhd >>> 2) & 0x01);
		const dictIdFlag = fhd & 0x03;

		if (!singleSegment) pos += 1; // Window_Descriptor
		const dictIdBytes = dictIdFlag === 0 ? 0 : dictIdFlag === 1 ? 1 : dictIdFlag === 2 ? 2 : 4;
		pos += dictIdBytes;
		const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
		pos += fcsBytes;
		if (pos > len) break;

		let valid = true;
		while (true) {
			if (pos + 3 > len) {
				valid = false;
				break;
			}
			const bh = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
			pos += 3;
			const lastBlock = Boolean(bh & 1);
			const blockType = (bh >>> 1) & 0x03;
			const blockSize = bh >>> 3;
			if (blockType === 3) {
				valid = false;
				break;
			}
			// RLE block (type 1) stores only 1 byte on disk; raw (0) and compressed (2) store blockSize bytes.
			const payloadSize = blockType === 1 ? 1 : blockSize;
			if (pos + payloadSize > len) {
				valid = false;
				break;
			}
			pos += payloadSize;
			if (lastBlock) break;
		}
		if (!valid) break;
		if (hasChecksum) {
			if (pos + 4 > len) break;
			pos += 4;
		}
		frames.push([frameStart, pos]);
		offset = pos;
	}
	return frames;
}

/** Parse JSONL text into SessionEvent[] (skipping the `type: "session"` header line). */
function parseSessionJsonl(text, out) {
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed && typeof parsed === "object" && typeof parsed.type === "string" && parsed.type !== "session") {
				out.push(parsed);
			}
		} catch {
			// Skip malformed or torn tail line.
		}
	}
}

/**
 * Read a persisted DSH session log via official `sessionPersistence` service when
 * available, falling back to scanning DSH's two-level on-disk layout
 * (`<DSH_HOME>/sessions/<projectKey>/<sessionId>/session.v4.jsonl[.zstd]`).
 */
async function readPersistedSessionEvents(rootCtx, sessionId) {
	if (!sessionId) return [];

	// 1. Prefer DSH's native SessionPersistence service (handles zstd/none, SQLite, v3->v4, custom roots).
	const sp = rootCtx?.get?.("sessionPersistence");
	if (sp?.open) {
		let handle;
		try {
			handle = await sp.open(sessionId, "read");
			const loaded = await handle.read();
			const evs = Array.isArray(loaded) ? loaded : Array.isArray(loaded?.events) ? loaded.events : null;
			if (evs) return evs;
		} catch {
			// Fall through to filesystem fallback.
		} finally {
			try {
				await handle?.close?.();
			} catch {}
		}
	}

	// 2. Async filesystem fallback matching DSH 0.2.2+ two-level layout (`encodeSegment`) + legacy flat layout.
	try {
		const sessionsRoot = join(resolveDshHome(), "sessions");
		if (!existsSync(sessionsRoot)) return [];
		const encodedId = encodeDshSegment(sessionId);
		const candidates = [
			join(sessionsRoot, encodedId, "session.v4.jsonl.zstd"),
			join(sessionsRoot, encodedId, "session.v4.jsonl"),
			join(sessionsRoot, sessionId, "session.v4.jsonl.zstd"),
			join(sessionsRoot, sessionId, "session.v4.jsonl"),
			join(sessionsRoot, `${sessionId}.v4.jsonl.zstd`),
			join(sessionsRoot, `${sessionId}.v4.jsonl`)
		];
		const dirEntries = await readdir(sessionsRoot, { withFileTypes: true });
		for (const entry of dirEntries) {
			if (!entry.isDirectory()) continue;
			const projectDir = join(sessionsRoot, entry.name);
			candidates.push(join(projectDir, encodedId, "session.v4.jsonl.zstd"));
			candidates.push(join(projectDir, encodedId, "session.v4.jsonl"));
			if (encodedId !== sessionId) {
				candidates.push(join(projectDir, sessionId, "session.v4.jsonl.zstd"));
				candidates.push(join(projectDir, sessionId, "session.v4.jsonl"));
			}
			candidates.push(join(projectDir, `${sessionId}.v4.jsonl.zstd`));
		}

		const found = candidates.find((p) => existsSync(p));
		if (!found) return [];

		const events = [];
		if (found.endsWith(".jsonl")) {
			parseSessionJsonl(await readFile(found, "utf8"), events);
			return events;
		}
		if (!zstdDecompressAsync) return [];
		const raw = await readFile(found);
		const frames = scanZstdFrames(raw);
		for (const [start, end] of frames) {
			try {
				const outBuf = await zstdDecompressAsync(raw.subarray(start, end));
				parseSessionJsonl(outBuf.toString("utf8"), events);
			} catch {
				// Skip malformed frame.
			}
		}
		return events;
	} catch {
		return [];
	}
}

/** Render a concise placeholder when a user message contains only non-text attachment blocks. */
function summarizeAttachmentBlocks(blocks) {
	if (!Array.isArray(blocks)) return "";
	const tags = [];
	for (const b of blocks) {
		if (!b || typeof b !== "object" || b.type === "text") continue;
		if (b.type === "image") tags.push("[image]");
		else if (b.type === "file") tags.push(`[file${b.name ? `: ${b.name}` : ""}]`);
		else if (typeof b.type === "string") tags.push(`[${b.type}]`);
	}
	return tags.join(" ");
}

/** Convert a sequence of DSH SessionEvents into clean structured transcript items. */
export function buildTranscriptFromEvents(events, limit = 120) {
	if (!Array.isArray(events) || events.length === 0) return [];
	// Pre-slice huge logs to a bounded tail window BEFORE running JSON formatting so 200+ step
	// sessions stay O(1) fast instead of parsing thousands of discarded historical events.
	const maxScanEvents = Math.max(limit * 4, 600);
	const windowEvents = events.length > maxScanEvents ? events.slice(-maxScanEvents) : events;
	const items = [];
	const toolByCallId = new Map();
	/** @type {{ turn: number, step: number, firstTokenTime: number | null } | null} */
	let openStep = null;

	for (const ev of windowEvents) {
		if (!ev || typeof ev !== "object") continue;
		// Per DSH Session Format v4: replacement copies (`surfaceOp !== "append"`, e.g. compaction
		// summaries and tool-result pruner stubs) are model-only and MUST NOT overwrite durable transcripts.
		if (isReplacementSurfaceEvent(ev)) continue;
		const time = Number(ev.time ?? 0) || 0;
		const seq = Number(ev.seq ?? 0) || 0;

		if (ev.type === "step/start") {
			openStep = {
				turn: Number(ev.data?.turn ?? 0),
				step: Number(ev.data?.step ?? 0),
				firstTokenTime: null
			};
			continue;
		}

		if (ev.type === "assistant/attempt") {
			const turn = Number(ev.data?.turn ?? 0);
			const step = Number(ev.data?.step ?? 0);
			if (openStep && openStep.turn === turn && openStep.step === step && openStep.firstTokenTime === null) {
				const first = extractStreamFirstTokenTime(ev.data?.stream);
				if (first !== null) openStep.firstTokenTime = first;
			}
			continue;
		}

		if (ev.type === "step/end") {
			openStep = null;
			continue;
		}

		if (ev.type === "user/message") {
			const msg = ev.data;
			const kind = msg?.source?.kind ?? "user";
			// Skip internal runtime-context snapshots / system noise in transcript view.
			if (kind === "runtime-context" || msg?.source?.form === "snapshot") continue;
			const text = extractBlocksText(msg?.content, "text").trim() || summarizeAttachmentBlocks(msg?.content);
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
			const firstToken =
				openStep && openStep.turn === turn && openStep.step === step && openStep.firstTokenTime !== null
					? openStep.firstTokenTime
					: extractStreamFirstTokenTime(ev.data?.stream);
			openStep = null;
			const outTok = extractOutputTokens(ev.data?.usage);
			const decodeMs = firstToken !== null && time > firstToken ? time - firstToken : 0;
			const msgTps = outTok !== null && outTok > 0 && decodeMs > 0 ? roundTps(outTok / (decodeMs / 1000)) : null;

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

			// Emit assistant text BEFORE tool calls to match narrative order (explain -> invoke).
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
					tps: msgTps,
					interrupted: Boolean(ev.data?.interrupted),
					text: text.length > 12_000 ? `${text.slice(0, 12_000)}\n…(truncated)` : text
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
			continue;
		}

		if (ev.type === "tool/call") {
			const callId = String(ev.data?.callId ?? "");
			const existing = callId ? toolByCallId.get(callId) : undefined;
			if (existing) {
				// Update start time to actual tool execution start so durationMs excludes LLM/approval wait.
				if (time) existing.time = time;
				if (!existing.argsPreview && ev.data?.arguments !== undefined) {
					existing.argsPreview = summarizeToolArgs(ev.data?.name || existing.name, ev.data?.arguments);
					existing.argsFormatted = prettyJson(ev.data?.arguments).slice(0, 4000);
				}
				continue;
			}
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
			const outText = extractBlocksText(msg?.content, "text").trim() || summarizeAttachmentBlocks(msg?.content);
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

		if (ev.type === "turn/end") {
			const reasonKind = ev.data?.reason?.kind;
			// Finalize any dangling "running" tool calls so aborted/errored turns don't show ghost spinners.
			for (const entry of toolByCallId.values()) {
				if (entry.status === "running") {
					entry.status = reasonKind === "error" ? "error" : "aborted";
					entry.isError = reasonKind === "error";
					if (!entry.output) {
						entry.output = reasonKind === "error" ? "(turn failed before tool result)" : "(interrupted)";
					}
				}
			}
			if (reasonKind === "error") {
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
	}

	return items.length > limit ? items.slice(-limit) : items;
}

export class SwarmTelemetry {
	/** @param {import("@deepseek-ai/cordis").Context} [rootCtx] */
	constructor(rootCtx) {
		this.rootCtx = rootCtx ?? null;
		/** @type {Map<string, any>} sessionId -> live state record */
		this.states = new Map();
		/** @type {Map<string, { lastSeq: number, count: number, items: any[] }>} rendered transcript cache */
		this.transcriptCache = new Map();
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
				openStep: null, // { turn, step, startTime, firstTokenTime }
				decodeMs: 0,
				decodeTokens: 0,
				lastStepTps: null,
				streamFirstTokenAt: null,
				streamLastTokenAt: null,
				streamUsageOutputTokens: null,
				streamEstTokens: 0,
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
				terminalStatus: null,
				updatedAt: Date.now()
			};
			this.states.set(sessionId, st);
		} else {
			st.rootSessionId = rootSessionId;
			st.memberName = memberName;
		}
		return st;
	}

	/** Mark a member session as killed/stopped so late cancel events don't flip its UI status back to idle. */
	markTerminal(sessionId, status) {
		const st = this.states.get(sessionId);
		if (!st) return;
		st.terminalStatus = status;
		st.agentRef = null;
		st.activeTools.clear();
		st.liveThinking = "";
		st.liveText = "";
		st.liveToolDrafts.clear();
		st.openStep = null;
		st.streamFirstTokenAt = null;
		st.streamLastTokenAt = null;
		st.streamUsageOutputTokens = null;
		st.streamEstTokens = 0;
		if (st.turnStartedAt) {
			st.totalActiveMs += Math.max(0, Date.now() - st.turnStartedAt);
			st.turnStartedAt = null;
		}
		if (status === "killed") {
			st.phase = "killed";
		} else if (st.phase !== "error") {
			st.phase = "stopped";
		}
		const key = `${st.rootSessionId}:${st.memberName}`;
		const pending = this.throttleTimers.get(key);
		if (pending) {
			clearTimeout(pending);
			this.throttleTimers.delete(key);
		}
	}

	/** Evict telemetry and transcript cache for a permanently pruned sessionId. */
	forget(sessionId) {
		if (!sessionId) return;
		const st = this.states.get(sessionId);
		if (st) {
			const key = `${st.rootSessionId}:${st.memberName}`;
			const pending = this.throttleTimers.get(key);
			if (pending) {
				clearTimeout(pending);
				this.throttleTimers.delete(key);
			}
		}
		this.states.delete(sessionId);
		this.transcriptCache.delete(sessionId);
	}

	/** Clear last error state (e.g. after switching to a new model). */
	clearError(sessionId) {
		const st = this.states.get(sessionId);
		if (!st) return;
		st.lastError = "";
		if (st.phase === "error") st.phase = "idle";
	}

	/** Process a single committed SessionEvent with seq deduplication. */
	handleSessionEvent(st, event) {
		if (!event || typeof event !== "object") return;
		if (st.terminalStatus !== null) return;
		const seq = typeof event.seq === "number" ? event.seq : -1;
		if (seq >= 0 && seq <= st.lastSeenSeq) return;
		if (seq >= 0) st.lastSeenSeq = seq;
		// Skip compaction/pruner replacement events so they never pollute cachedEvents or live tool state.
		if (isReplacementSurfaceEvent(event)) return;

		const rootId = st.rootSessionId;
		const memberName = st.memberName;
		st.updatedAt = Date.now();
		this.recordCachedEvent(st, event);

		if (event.type === "turn/start") {
			st.turn = Number(event.data?.turn ?? st.turn + 1);
			st.step = 0;
			st.turnStartedAt = Number(event.time ?? Date.now());
			st.openStep = null;
			st.streamFirstTokenAt = null;
			st.streamLastTokenAt = null;
			st.streamUsageOutputTokens = null;
			st.streamEstTokens = 0;
			st.phase = "thinking";
			st.lastError = "";
			st.lastThinkingPreview = "";
			st.activeTools.clear();
			this.emitUpdate(rootId, memberName, st, true);
		} else if (event.type === "step/start") {
			st.turn = Number(event.data?.turn ?? st.turn);
			st.step = Number(event.data?.step ?? st.step + 1);
			st.openStep = {
				turn: st.turn,
				step: st.step,
				startTime: Number(event.time ?? Date.now()),
				firstTokenTime: null
			};
			st.phase = "thinking";
			st.lastThinkingPreview = "";
			this.emitUpdate(rootId, memberName, st, true);
		} else if (event.type === "assistant/attempt") {
			const turn = Number(event.data?.turn ?? st.turn);
			const step = Number(event.data?.step ?? st.step);
			if (st.openStep && st.openStep.turn === turn && st.openStep.step === step && st.openStep.firstTokenTime === null) {
				const first = extractStreamFirstTokenTime(event.data?.stream);
				if (first !== null) st.openStep.firstTokenTime = first;
			}
		} else if (event.type === "assistant/message") {
			addUsage(st.tokens, event.data?.usage);
			const msgTurn = Number(event.data?.turn ?? st.turn);
			const msgStep = Number(event.data?.step ?? st.step);
			const openMatches = st.openStep && st.openStep.turn === msgTurn && st.openStep.step === msgStep;
			const firstToken =
				(openMatches && st.openStep.firstTokenTime !== null ? st.openStep.firstTokenTime : null) ??
				extractStreamFirstTokenTime(event.data?.stream) ??
				st.streamFirstTokenAt;
			st.openStep = null;
			const outTok = extractOutputTokens(event.data?.usage);
			if (firstToken !== null && outTok !== null && outTok > 0) {
				const completedTime = Number(event.time ?? Date.now());
				const stepDecodeMs = Math.max(0, completedTime - firstToken);
				if (stepDecodeMs > 0) {
					st.decodeMs += stepDecodeMs;
					st.decodeTokens += outTok;
					st.lastStepTps = outTok / (stepDecodeMs / 1000);
				}
			}
			st.streamFirstTokenAt = null;
			st.streamLastTokenAt = null;
			st.streamUsageOutputTokens = null;
			st.streamEstTokens = 0;
			const content = event.data?.message?.content;
			const reasoning = extractBlocksText(content, "reasoning");
			if (reasoning) st.lastThinkingPreview = tailPreview(reasoning, 160);
			const text = extractBlocksText(content, "text");
			if (text) st.lastAction = headPreview(text, 140);
			st.liveThinking = "";
			st.liveText = "";
			st.liveToolDrafts.clear();
			this.emitUpdate(rootId, memberName, st, true);
		} else if (event.type === "step/end") {
			st.openStep = null;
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
			st.openStep = null;
			st.streamFirstTokenAt = null;
			st.streamLastTokenAt = null;
			st.streamUsageOutputTokens = null;
			st.streamEstTokens = 0;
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
		st.terminalStatus = null;

		// Hydrate cumulative usage & cached events from any existing session log.
		this.hydrateFromSession(st, agent.session);
		if (agent.status === "running" && !st.turnStartedAt) {
			st.turnStartedAt = Date.now();
			if (st.phase === "idle") st.phase = "thinking";
		}

		const disposers = [];

		// 1. Live streaming chunks (thinking deltas, text deltas, tool call deltas)
		disposers.push(
			agent.ctx.on("agent/assistant-stream", ({ frame }) => {
				if (!frame || st.terminalStatus !== null) return;
				st.updatedAt = Date.now();
				if (frame.type === "start") {
					st.turn = Number(frame.turn ?? st.turn);
					st.step = Number(frame.step ?? st.step);
					st.liveThinking = "";
					st.liveText = "";
					st.lastThinkingPreview = "";
					st.liveToolDrafts.clear();
					st.streamFirstTokenAt = null;
					st.streamLastTokenAt = null;
					st.streamUsageOutputTokens = null;
					st.streamEstTokens = 0;
					if (!st.turnStartedAt) st.turnStartedAt = Date.now();
					st.phase = "thinking";
					st.lastError = "";
					this.emitUpdate(rootId, memberName, st, true);
					return;
				}
				if (frame.type === "chunk" && frame.chunk) {
					const c = frame.chunk;
					if (c.type === "usage") {
						const outTok = extractOutputTokens(c.usage);
						if (outTok !== null) {
							st.streamUsageOutputTokens = outTok;
							this.emitUpdate(rootId, memberName, st, false);
						}
					} else if (isTokenDeltaChunk(c)) {
						const ts = typeof frame.time === "number" && Number.isFinite(frame.time) ? frame.time : Date.now();
						if (st.streamFirstTokenAt === null) st.streamFirstTokenAt = ts;
						if (st.openStep && st.openStep.firstTokenTime === null) st.openStep.firstTokenTime = ts;
						st.streamLastTokenAt = ts;
						st.streamEstTokens += estimateChunkTokens(c);
					}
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
						// Correlate streaming tool-call deltas by block index (subsequent chunks may carry id: "").
						const draftKey = c.index !== undefined && c.index !== null ? String(c.index) : String(c.id || "tc");
						const prev = st.liveToolDrafts.get(draftKey) ?? { id: c.id || draftKey, name: "", args: "" };
						if (c.id) prev.id = String(c.id);
						if (c.name) prev.name = c.name;
						// Keep HEAD of streaming JSON args (capped at 4000 chars) so leading JSON keys stay intact.
						if (c.argumentsDelta && prev.args.length < 4000) {
							prev.args += String(c.argumentsDelta).slice(0, 4000 - prev.args.length);
						}
						st.liveToolDrafts.set(draftKey, prev);
						if (prev.name) {
							st.lastAction = `${prev.name}(${summarizeToolArgs(prev.name, prev.args)})`;
						}
						this.emitUpdate(rootId, memberName, st, false);
					}
					return;
				}
				if (frame.type === "end") {
					st.liveThinking = "";
					st.liveText = "";
					st.liveToolDrafts.clear();
					st.streamFirstTokenAt = null;
					st.streamLastTokenAt = null;
					st.streamUsageOutputTokens = null;
					st.streamEstTokens = 0;
					if (frame.outcome?.kind === "abandoned" || frame.outcome?.eventType === "assistant/attempt") {
						if (st.activeTools.size === 0) st.phase = "thinking";
					}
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
				if (st.terminalStatus !== null) return;
				st.updatedAt = Date.now();
				if (status === "running") {
					if (!st.turnStartedAt) st.turnStartedAt = Date.now();
					if (st.phase === "idle" || st.phase === "error" || st.phase === "stopped") st.phase = "thinking";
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
					st.openStep = null;
					st.streamFirstTokenAt = null;
					st.streamLastTokenAt = null;
					st.streamUsageOutputTokens = null;
					st.streamEstTokens = 0;
					if (st.phase !== "error") st.phase = "idle";
				}
				this.emitUpdate(rootId, memberName, st, true);
			})
		);

		// 4. Agent errors
		disposers.push(
			agent.ctx.on("agent/error", ({ error }) => {
				if (st.terminalStatus !== null) return;
				st.updatedAt = Date.now();
				st.phase = "error";
				st.lastError = error instanceof Error ? error.message : String(error ?? "Unknown error");
				st.activeTools.clear();
				st.liveThinking = "";
				st.liveText = "";
				st.liveToolDrafts.clear();
				st.openStep = null;
				st.streamFirstTokenAt = null;
				st.streamLastTokenAt = null;
				st.streamUsageOutputTokens = null;
				st.streamEstTokens = 0;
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
			// Append only unseen tail events into cache before detaching (avoid O(N) full rescan on kill/stop).
			try {
				if (agent.session?.snapshotEvents) {
					const fromSeq = st.lastSeenSeq >= 0 ? st.lastSeenSeq + 1 : 0;
					const tail = agent.session.snapshotEvents(fromSeq);
					if (Array.isArray(tail)) {
						for (const ev of tail) {
							if (!ev || isReplacementSurfaceEvent(ev)) continue;
							this.recordCachedEvent(st, ev);
							if (typeof ev.seq === "number" && ev.seq > st.lastSeenSeq) st.lastSeenSeq = ev.seq;
						}
					}
				}
			} catch {}
			if (st.agentRef === agent) st.agentRef = null;
		};
	}

	/** Hydrate cached events, cumulative own usage, and mid-turn active tools from a live session. */
	hydrateFromSession(st, session) {
		if (!session?.snapshotEvents) return;
		try {
			const events = session.snapshotEvents();
			if (!Array.isArray(events) || events.length === 0) return;
			const inheritedCount = Number(session.inheritedEventCount ?? 0) || 0;
			const freshTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
			let turn = 0;
			let step = 0;
			let lastThinkingPreview = "";
			let lastAction = "";
			let lastError = "";
			let openStep = null;
			let freshDecodeMs = 0;
			let freshDecodeTokens = 0;
			let freshLastStepTps = null;
			const openTools = new Map();

			for (const ev of events) {
				if (!ev || isReplacementSurfaceEvent(ev)) continue;
				const seq = typeof ev.seq === "number" ? ev.seq : 0;
				// Ignore inherited parent events on forked workers so parent's old step/thinking/errors never bleed in.
				if (seq < inheritedCount) continue;
				if (ev.type === "turn/start") {
					turn = Number(ev.data?.turn ?? turn);
					step = 0;
					openStep = null;
					openTools.clear();
					lastError = "";
				} else if (ev.type === "step/start") {
					turn = Number(ev.data?.turn ?? turn);
					step = Number(ev.data?.step ?? step);
					openStep = {
						turn,
						step,
						startTime: Number(ev.time ?? Date.now()),
						firstTokenTime: null
					};
				} else if (ev.type === "assistant/attempt") {
					const aTurn = Number(ev.data?.turn ?? turn);
					const aStep = Number(ev.data?.step ?? step);
					if (openStep && openStep.turn === aTurn && openStep.step === aStep && openStep.firstTokenTime === null) {
						const first = extractStreamFirstTokenTime(ev.data?.stream);
						if (first !== null) openStep.firstTokenTime = first;
					}
				} else if (ev.type === "assistant/message") {
					addUsage(freshTokens, ev.data?.usage);
					const mTurn = Number(ev.data?.turn ?? turn);
					const mStep = Number(ev.data?.step ?? step);
					const openMatches = openStep && openStep.turn === mTurn && openStep.step === mStep;
					const firstToken =
						(openMatches && openStep.firstTokenTime !== null ? openStep.firstTokenTime : null) ??
						extractStreamFirstTokenTime(ev.data?.stream);
					openStep = null;
					const outTok = extractOutputTokens(ev.data?.usage);
					if (firstToken !== null && outTok !== null && outTok > 0) {
						const completedTime = Number(ev.time ?? 0);
						const stepDecodeMs = completedTime > firstToken ? completedTime - firstToken : 0;
						if (stepDecodeMs > 0) {
							freshDecodeMs += stepDecodeMs;
							freshDecodeTokens += outTok;
							freshLastStepTps = outTok / (stepDecodeMs / 1000);
						}
					}
					const content = ev.data?.message?.content;
					const r = extractBlocksText(content, "reasoning");
					if (r) lastThinkingPreview = tailPreview(r, 160);
					const t = extractBlocksText(content, "text");
					if (t) lastAction = headPreview(t, 140);
				} else if (ev.type === "step/end") {
					openStep = null;
				} else if (ev.type === "tool/call") {
					const callId = String(ev.data?.callId ?? `call-${seq}`);
					const name = String(ev.data?.name ?? "tool");
					const argsPreview = summarizeToolArgs(name, ev.data?.arguments);
					openTools.set(callId, {
						callId,
						name,
						argsPreview,
						startedAt: Number(ev.time ?? Date.now())
					});
					lastAction = argsPreview ? `${name}: ${argsPreview}` : name;
				} else if (ev.type === "tool/result") {
					const callId = String(ev.data?.message?.toolCallId ?? ev.data?.message?.source?.callId ?? "");
					if (callId) openTools.delete(callId);
				} else if (ev.type === "turn/end") {
					openStep = null;
					openTools.clear();
					if (ev.data?.reason?.kind === "error") {
						lastError = String(ev.data.reason.error?.message ?? "Turn failed");
					}
				}
			}
			if (turn > st.turn || (turn === st.turn && step > st.step)) {
				st.turn = turn;
				st.step = step;
			}
			if (freshTokens.total > st.tokens.total) st.tokens = freshTokens;
			if (freshDecodeTokens > st.decodeTokens || freshDecodeMs > st.decodeMs) {
				st.decodeMs = freshDecodeMs;
				st.decodeTokens = freshDecodeTokens;
				if (freshLastStepTps !== null) st.lastStepTps = freshLastStepTps;
			}
			if (!st.openStep && openStep && st.agentRef?.status === "running") {
				st.openStep = openStep;
			}
			if (!st.lastThinkingPreview && lastThinkingPreview) st.lastThinkingPreview = lastThinkingPreview;
			if (!st.lastAction && lastAction) st.lastAction = lastAction;
			if (!st.lastError && lastError) st.lastError = lastError;
			if (st.activeTools.size === 0 && openTools.size > 0 && st.agentRef?.status === "running") {
				for (const [k, v] of openTools) st.activeTools.set(k, v);
				st.phase = "tool";
			}
			const nonReplace = events.filter((e) => e && !isReplacementSurfaceEvent(e));
			st.cachedEvents =
				nonReplace.length > MAX_CACHED_EVENTS ? nonReplace.slice(-MAX_CACHED_EVENTS) : [...nonReplace];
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
				lastSeenSeq: -1,
				turnStartedAt: null,
				totalActiveMs: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 },
				speed: emptySpeed(),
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
		if (memberStatus === "killed" || st.terminalStatus === "killed") phase = "killed";
		else if ((memberStatus === "stopped" || st.terminalStatus === "stopped") && phase !== "error") phase = "stopped";
		else if (memberStatus === "working" && phase === "idle") phase = "thinking";

		const avgTps = st.decodeMs > 0 && st.decodeTokens > 0 ? st.decodeTokens / (st.decodeMs / 1000) : null;
		let liveTps = null;
		let liveEstimated = false;
		if (st.streamFirstTokenAt !== null && st.streamLastTokenAt !== null) {
			const liveElapsedMs = Math.max(0, Date.now() - st.streamFirstTokenAt);
			if (st.streamUsageOutputTokens !== null && st.streamUsageOutputTokens > 0 && liveElapsedMs >= 300) {
				liveTps = st.streamUsageOutputTokens / (liveElapsedMs / 1000);
			} else if (avgTps === null && st.streamEstTokens >= 8 && liveElapsedMs >= 800) {
				liveTps = st.streamEstTokens / (liveElapsedMs / 1000);
				liveEstimated = true;
			}
		}
		const primaryTps = avgTps !== null ? roundTps(avgTps) : liveTps !== null ? roundTps(liveTps) : null;

		return {
			phase,
			turn: st.turn,
			step: st.step,
			lastSeenSeq: st.lastSeenSeq,
			turnStartedAt: st.turnStartedAt,
			totalActiveMs: st.totalActiveMs,
			tokens: { ...st.tokens },
			speed: {
				tps: primaryTps,
				estimated: avgTps === null && liveEstimated,
				lastStepTps: st.lastStepTps !== null ? roundTps(st.lastStepTps) : null,
				decodeTokens: st.decodeTokens,
				decodeMs: st.decodeMs
			},
			activeTools,
			thinkingPreview: st.liveThinking ? tailPreview(st.liveThinking, 180) : st.lastThinkingPreview,
			textPreview: st.liveText ? tailPreview(st.liveText, 160) : "",
			lastAction: st.lastAction,
			lastError: st.lastError,
			hasLiveStream: Boolean(st.liveThinking || st.liveText || activeTools.length > 0)
		};
	}

	/** Build full structured transcript + live streaming block for one member. */
	async getMemberTranscript(swarm, memberName, liveAgent) {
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
			rawEvents = await readPersistedSessionEvents(this.rootCtx, member.sessionId);
		}

		const lastEv = rawEvents.length > 0 ? rawEvents[rawEvents.length - 1] : null;
		const lastSeq = typeof lastEv?.seq === "number" ? lastEv.seq : rawEvents.length;
		const cachedTx = this.transcriptCache.get(member.sessionId);
		let items;
		if (cachedTx && cachedTx.lastSeq === lastSeq && cachedTx.count === rawEvents.length) {
			items = cachedTx.items;
		} else {
			items = buildTranscriptFromEvents(rawEvents, 160);
			this.transcriptCache.set(member.sessionId, { lastSeq, count: rawEvents.length, items });
			if (this.transcriptCache.size > 128) {
				const oldest = this.transcriptCache.keys().next().value;
				if (oldest !== undefined) this.transcriptCache.delete(oldest);
			}
		}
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
		if (st.terminalStatus !== null) return;
		const set = this.streamListeners.get(rootSessionId);
		if (!set || set.size === 0) return;

		const key = `${rootSessionId}:${memberName}`;
		const flush = () => {
			this.throttleTimers.delete(key);
			if (st.terminalStatus !== null) return;
			const listeners = this.streamListeners.get(rootSessionId);
			if (!listeners || listeners.size === 0) return;
			const effectiveStatus = st.terminalStatus ?? (st.turnStartedAt ? "working" : "waiting");
			const payload = {
				type: "telemetry",
				memberName,
				sessionId: st.sessionId,
				live: this.getMemberLive(st.sessionId, effectiveStatus),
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
		this.transcriptCache.clear();
	}
}
