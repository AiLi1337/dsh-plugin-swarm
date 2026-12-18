// @ts-check
/**
 * Swarm state store, durable JSON persistence, mention/channel/screenshot parsing,
 * Overview plan storage, and live change pub-sub for the host API / SSE stream.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Valid roster name: lowercase, starts with a-z0-9, up to 24 chars of a-z0-9_-. */
export const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

/** Valid channel name: lowercase, starts with a-z0-9, up to 24 chars of a-z0-9_-. */
export const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

/** Reserved names that cannot be assigned to workers. */
export function isReservedWorkerName(name) {
	return (
		name === "all" ||
		name === "coordinator" ||
		name.startsWith("coordinator-") ||
		name === "user" ||
		name === "system" ||
		name === "monitor"
	);
}

/** Validate a single worker roster name and throw a clear error if invalid. */
export function assertValidWorkerName(name) {
	if (typeof name !== "string" || !WORKER_NAME_RE.test(name)) {
		throw new Error(
			`Invalid worker name "${String(name)}": must be 1-24 lowercase characters matching /^[a-z0-9][a-z0-9_-]{0,23}$/.`
		);
	}
	if (isReservedWorkerName(name)) {
		throw new Error(`Invalid worker name "${name}": reserved roster name.`);
	}
}

/** Validate a channel name. */
export function assertValidChannelName(name) {
	const cleaned = String(name ?? "").trim().replace(/^#/, "").toLowerCase();
	if (!CHANNEL_NAME_RE.test(cleaned)) {
		throw new Error(
			`Invalid channel name "${String(name)}": must be 1-24 lowercase characters matching /^[a-z0-9][a-z0-9_-]{0,23}$/.`
		);
	}
	return cleaned;
}

/** Resolve $DSH_HOME (defaults to ~/.dsh). */
export function resolveDshHome() {
	const envHome = process.env.DSH_HOME?.trim();
	if (envHome) return envHome;
	return join(process.env.USERPROFILE ?? process.env.HOME ?? ".", ".dsh");
}

/** Directory where persisted swarm snapshots live. */
export function resolveStateDir() {
	return join(resolveDshHome(), "swarm-state");
}

/** Safe filename from a session ID. */
function safeSessionFileName(sessionId) {
	return `${String(sessionId).replace(/[^A-Za-z0-9._-]/g, "_")}.json`;
}

/** Strip fenced code blocks and inline code spans so code examples don't trigger mentions. */
function stripCodeSpans(text) {
	return String(text ?? "")
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`[^`\n]*`/g, " ");
}

/**
 * Extract valid `@mentions` from markdown prose while ignoring fenced code
 * blocks, inline code spans, and email addresses.
 * Supports:
 * - Exact member names (`@parser`, `@coordinator`, `@all`)
 * - Numbered group prefixes (`@coder` matches `coder-1`, `coder-2`, ... when no exact `coder` exists)
 * @param {string} text
 * @param {Iterable<string>} knownNames
 * @returns {string[]}
 */
export function extractMentions(text, knownNames) {
	if (typeof text !== "string" || text.length === 0) return [];
	const knownList = Array.from(knownNames, (n) => n.toLowerCase());
	const known = new Set(knownList);
	known.add("all");
	known.add("coordinator");

	const stripped = stripCodeSpans(text);
	const found = [];
	const seen = new Set();
	// Require start-of-string or a non-word character before `@` to skip emails.
	const re = /(?:^|[^A-Za-z0-9_.-])@([a-z0-9][a-z0-9_-]{0,23})(?![A-Za-z0-9_-])/gi;
	let match;
	while ((match = re.exec(stripped)) !== null) {
		const candidate = match[1].toLowerCase();
		if (known.has(candidate)) {
			if (!seen.has(candidate)) {
				seen.add(candidate);
				found.push(candidate);
			}
			continue;
		}
		// Check numbered group prefix (`@coder` -> `coder-1`, `coder-2`, ...)
		const prefixRe = new RegExp(`^${candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d+$`);
		const groupMatches = knownList.filter((n) => prefixRe.test(n));
		for (const gm of groupMatches) {
			if (!seen.has(gm)) {
				seen.add(gm);
				found.push(gm);
			}
		}
	}
	return found;
}

/**
 * Extract `@#channel` mentions from prose (ignoring code spans).
 * `@#main` is ignored (use `@all` instead).
 */
export function extractChannelMentions(text, knownChannels) {
	if (typeof text !== "string" || text.length === 0) return [];
	const known = new Set(Array.from(knownChannels, (c) => c.toLowerCase()));
	const stripped = stripCodeSpans(text);
	const found = [];
	const seen = new Set();
	const re = /(?:^|[^A-Za-z0-9_.-])@#([a-z0-9][a-z0-9_-]{0,23})(?![A-Za-z0-9_-])/gi;
	let match;
	while ((match = re.exec(stripped)) !== null) {
		const ch = match[1].toLowerCase();
		if (ch !== "main" && known.has(ch) && !seen.has(ch)) {
			seen.add(ch);
			found.push(ch);
		}
	}
	return found;
}

/**
 * Check whether a local path is safe and absolute (rejects UNC/mixed-slash network paths
 * like `\\host\share`, `//host/share`, `\/host\share`, `/\host\share`, and Windows drive-less
 * root-relative paths like `\foo` or device paths `\\?\`).
 */
export function isSafeLocalAbsolutePath(filePath) {
	if (typeof filePath !== "string" || !filePath) return false;
	if (/^[\\/]{2}/.test(filePath)) return false;
	if (process.platform === "win32") {
		return /^[A-Za-z]:[\\/]/.test(filePath);
	}
	return isAbsolute(filePath);
}

/**
 * Extract `Screenshot: <path> | <caption>` lines from a board post (Antigravity `swarm_pane` convention).
 * Strips fenced code blocks first and rejects relative, UNC, and mixed-slash network paths.
 */
export function extractScreenshots(text) {
	if (typeof text !== "string" || !/screenshot:/i.test(text)) return [];
	const stripped = String(text).replace(/```[\s\S]*?```/g, " ");
	const results = [];
	const re = /^\s*Screenshot:\s*(.+?)\s*(?:\|\s*(.+?))?\s*$/gim;
	let match;
	while ((match = re.exec(stripped)) !== null) {
		const filePath = match[1].trim().replace(/^["'`]|["'`]$/g, "");
		const caption = (match[2] ?? "").trim();
		if (
			filePath &&
			isSafeLocalAbsolutePath(filePath) &&
			/\.(png|jpe?g|webp|gif)$/i.test(filePath)
		) {
			results.push({ path: filePath, caption });
		}
	}
	return results;
}

/** Detect whether a board post marks completion via `[done]` (including markdown bold `**[done]**`). */
export function isDonePost(text) {
	const stripped = stripCodeSpans(text);
	return /(?:^|[\s(（])[*_`~]*\[done\][*_`~]*(?:[\s:：)）.,!！?？-]|$)/i.test(stripped);
}

/** Ensure default `#main` channel exists on a channels map. */
function ensureMainChannel(rawChannels) {
	const channels = rawChannels && typeof rawChannels === "object" ? { ...rawChannels } : {};
	if (!channels.main) {
		channels.main = {
			name: "main",
			topic: "Shared swarm coordination channel",
			createdBy: "system",
			archived: false,
			createdAt: new Date().toISOString()
		};
	}
	return channels;
}

/**
 * In-memory + JSON-persisted store for all swarms indexed by coordinator
 * root session ID, plus reverse lookup from any worker session ID to its
 * owning swarm & roster name.
 */
export class SwarmStore {
	/** @param {{ stateDir?: string, telemetry?: import("./telemetry.js").SwarmTelemetry }} [options] */
	constructor(options = {}) {
		this.stateDir = options.stateDir ?? resolveStateDir();
		this.telemetry = options.telemetry ?? null;
		/** @type {Map<string, any>} rootSessionId -> swarm */
		this.swarms = new Map();
		/** @type {Map<string, { rootSessionId: string, name: string }>} memberSessionId -> identity */
		this.sessionIndex = new Map();
		/** @type {Map<string, Set<(snapshot: any) => void>>} rootSessionId -> listeners */
		this.listeners = new Map();
		/** @type {Set<(rootSessionId: string, snapshot: any) => void>} */
		this.globalListeners = new Set();
		this._persistSeq = 0;
		this._diskIndexed = false;
	}

	/** Attach a SwarmTelemetry provider so snapshots automatically carry live activity. */
	setTelemetry(telemetry) {
		this.telemetry = telemetry;
	}

	/** Lazily scan persisted swarm JSON files on disk so worker sessionIds resolve after cold restart. */
	_scanStateDirForSession(targetSessionId) {
		if (!existsSync(this.stateDir)) return;
		try {
			const entries = readdirSync(this.stateDir, { withFileTypes: true });
			for (const entry of entries) {
				if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
				const fullPath = join(this.stateDir, entry.name);
				try {
					const raw = JSON.parse(readFileSync(fullPath, "utf8"));
					if (!raw || typeof raw !== "object" || typeof raw.rootSessionId !== "string") continue;
					if (entry.name !== safeSessionFileName(raw.rootSessionId)) continue;
					// Never overwrite in-memory sessionIndex for swarms already loaded.
					if (this.swarms.has(raw.rootSessionId)) continue;
					const members = raw.members ?? {};
					let matched = raw.rootSessionId === targetSessionId;
					for (const [mName, member] of Object.entries(members)) {
						if (member?.sessionId) {
							this.sessionIndex.set(member.sessionId, {
								rootSessionId: raw.rootSessionId,
								name: mName
							});
							if (member.sessionId === targetSessionId) matched = true;
						}
					}
					if (matched) {
						this.loadIfExists(raw.rootSessionId);
					}
				} catch {
					// Skip malformed state files.
				}
			}
			this._diskIndexed = true;
		} catch {
			// Ignore unreadable stateDir.
		}
	}

	/** Load persisted swarm state for a rootSessionId if present on disk. */
	loadIfExists(rootSessionId) {
		const existing = this.swarms.get(rootSessionId);
		if (existing !== undefined) return existing;
		const filePath = join(this.stateDir, safeSessionFileName(rootSessionId));
		if (!existsSync(filePath)) return undefined;
		try {
			const raw = JSON.parse(readFileSync(filePath, "utf8"));
			if (!raw || typeof raw !== "object" || raw.rootSessionId !== rootSessionId) return undefined;
			const members = {};
			for (const [mName, member] of Object.entries(raw.members ?? {})) {
				const copy = {
					channels: ["main"],
					donePostId: null,
					doneSummary: "",
					worktreeRoot: "",
					workspacesBaseDir: "",
					...member
				};
				if (!Array.isArray(copy.channels) || copy.channels.length === 0) copy.channels = ["main"];
				if (mName === "coordinator") {
					// After process restart, coordinator is never mid-turn until bindCoordinator syncs live status.
					if (copy.status === "working") copy.status = "waiting";
				} else if (copy.status !== "killed") {
					copy.status = "stopped";
				}
				members[mName] = copy;
				if (copy.sessionId) {
					this.sessionIndex.set(copy.sessionId, { rootSessionId, name: mName });
				}
			}
			const board = Array.isArray(raw.board)
				? raw.board.map((p) => ({ channel: "main", ...p }))
				: [];
			const maxBoardId = board.reduce(
				(acc, p) => (Number.isSafeInteger(p?.id) && p.id > acc ? p.id : acc),
				0
			);
			const rawNext = Number(raw.nextPostId);
			const nextPostId = Math.max(
				1,
				Number.isSafeInteger(rawNext) && rawNext > 0 ? rawNext : 0,
				maxBoardId + 1
			);
			const swarm = {
				version: 2,
				rootSessionId,
				active: Boolean(raw.active),
				title: String(raw.title ?? ""),
				titleIsAuto: Boolean(raw.titleIsAuto),
				goal: String(raw.goal ?? ""),
				monitorEnabled: raw.monitorEnabled !== false,
				createdAt: raw.createdAt ?? new Date().toISOString(),
				updatedAt: raw.updatedAt ?? new Date().toISOString(),
				nextPostId,
				channels: ensureMainChannel(raw.channels),
				plan: raw.plan && typeof raw.plan === "object" ? raw.plan : null,
				screenshots: Array.isArray(raw.screenshots) ? raw.screenshots : [],
				members,
				board
			};
			this.swarms.set(rootSessionId, swarm);
			return swarm;
		} catch {
			return undefined;
		}
	}

	/** Resolve any sessionId (coordinator or worker) to its swarm and roster identity. */
	resolveBySessionId(sessionId) {
		if (!sessionId) return undefined;
		const direct = this.sessionIndex.get(sessionId);
		if (direct) {
			const swarm = this.swarms.get(direct.rootSessionId) ?? this.loadIfExists(direct.rootSessionId);
			if (swarm) return { swarm, memberName: direct.name };
		}
		const loaded = this.loadIfExists(sessionId);
		if (loaded) return { swarm: loaded, memberName: "coordinator" };

		// Cold restart fallback: scan stateDir once (or again if unindexed) to resolve worker sessionIds.
		if (!this._diskIndexed) {
			this._scanStateDirForSession(sessionId);
			const afterScan = this.sessionIndex.get(sessionId);
			if (afterScan) {
				const swarm = this.swarms.get(afterScan.rootSessionId) ?? this.loadIfExists(afterScan.rootSessionId);
				if (swarm) return { swarm, memberName: afterScan.name };
			}
		}
		return undefined;
	}

	/** Get or create a swarm rooted at a coordinator session. */
	ensureSwarm(rootSessionId, { title = "", goal = "", provider, model, reasoningEffort, workspacePath = "" } = {}) {
		let swarm = this.loadIfExists(rootSessionId);
		const now = new Date().toISOString();
		if (!swarm) {
			const explicitTitle = String(title ?? "").trim();
			const autoTitle = goal ? goal.slice(0, 60) : "Swarm";
			swarm = {
				version: 2,
				rootSessionId,
				active: true,
				title: explicitTitle || autoTitle,
				titleIsAuto: !explicitTitle,
				goal,
				monitorEnabled: true,
				createdAt: now,
				updatedAt: now,
				nextPostId: 1,
				channels: ensureMainChannel(null),
				plan: null,
				screenshots: [],
				members: {
					coordinator: {
						name: "coordinator",
						sessionId: rootSessionId,
						addedBy: "user",
						workspaceMode: "inherit",
						workspacePath,
						worktreeRoot: "",
						workspacesBaseDir: "",
						branchName: "",
						provider: provider ?? "",
						model: model ?? "",
						reasoningEffort: reasoningEffort ?? "",
						channels: ["main"],
						status: "waiting",
						brief: "",
						donePostId: null,
						doneSummary: "",
						helpers: [],
						createdAt: now,
						lastActiveAt: now,
						killedAt: null
					}
				},
				board: []
			};
			this.swarms.set(rootSessionId, swarm);
			this.sessionIndex.set(rootSessionId, { rootSessionId, name: "coordinator" });
		} else {
			const wasInactive = !swarm.active;
			swarm.active = true;
			const explicitTitle = String(title ?? "").trim();
			if (wasInactive) {
				// Starting a fresh swarm in the same session after stop/clear: reset stale run state.
				if (explicitTitle) {
					swarm.title = explicitTitle;
					swarm.titleIsAuto = false;
				} else if (goal) {
					swarm.title = goal.slice(0, 60);
					swarm.titleIsAuto = true;
				}
				swarm.plan = null;
				swarm.screenshots = [];
				swarm.monitorEnabled = true;
				for (const m of Object.values(swarm.members)) {
					if (m && m.name !== "coordinator" && m.status !== "killed") {
						m.donePostId = null;
						m.doneSummary = "";
					}
				}
			} else if (explicitTitle && (!swarm.title || swarm.title === "Swarm" || swarm.titleIsAuto)) {
				swarm.title = explicitTitle;
				swarm.titleIsAuto = false;
			}
			if (goal) swarm.goal = goal;
			const coord = swarm.members.coordinator;
			if (coord) {
				if (provider) coord.provider = provider;
				if (model) coord.model = model;
				if (reasoningEffort !== undefined) coord.reasoningEffort = reasoningEffort;
				if (workspacePath) coord.workspacePath = workspacePath;
				if (wasInactive) {
					coord.donePostId = null;
					coord.doneSummary = "";
					coord.status = "waiting";
				}
				coord.lastActiveAt = now;
			}
			swarm.updatedAt = now;
		}
		this.persist(swarm);
		this.notify(swarm);
		return swarm;
	}

	/** Remove killed worker entries from a swarm's roster (used on `/swarm clear` so role names can be reused). */
	pruneKilledMembers(swarm) {
		if (!swarm?.members) return [];
		let changed = false;
		const prunedSessionIds = [];
		for (const [mName, member] of Object.entries(swarm.members)) {
			if (mName === "coordinator") continue;
			if (member.status === "killed") {
				if (member.sessionId) {
					this.sessionIndex.delete(member.sessionId);
					prunedSessionIds.push(member.sessionId);
				}
				delete swarm.members[mName];
				changed = true;
			}
		}
		if (swarm.members.coordinator) {
			const coord = swarm.members.coordinator;
			const nextHelpers = (coord.helpers ?? []).filter((h) => Boolean(swarm.members[h]));
			if (nextHelpers.length !== (coord.helpers ?? []).length) {
				coord.helpers = nextHelpers;
				changed = true;
			}
			if (coord.donePostId !== null || coord.doneSummary !== "") {
				coord.donePostId = null;
				coord.doneSummary = "";
				changed = true;
			}
		}
		if (swarm.plan !== null) {
			swarm.plan = null;
			changed = true;
		}
		if (changed) {
			swarm.updatedAt = new Date().toISOString();
			this.persist(swarm);
			this.notify(swarm);
		}
		return prunedSessionIds;
	}

	/** Register a new worker record in a swarm. */
	addMember(swarm, record) {
		if (!Array.isArray(record.channels) || record.channels.length === 0) {
			record.channels = ["main"];
		}
		if (record.donePostId === undefined) record.donePostId = null;
		if (record.doneSummary === undefined) record.doneSummary = "";
		swarm.members[record.name] = record;
		if (record.sessionId) {
			this.sessionIndex.set(record.sessionId, {
				rootSessionId: swarm.rootSessionId,
				name: record.name
			});
		}
		const creator = swarm.members[record.addedBy];
		if (creator && Array.isArray(creator.helpers) && !creator.helpers.includes(record.name)) {
			creator.helpers.push(record.name);
		}
		swarm.updatedAt = new Date().toISOString();
		this.persist(swarm);
		this.notify(swarm);
	}

	/** Update mutable fields of an existing member. */
	updateMember(swarm, memberName, patch) {
		const member = swarm.members[memberName];
		if (!member) return undefined;
		Object.assign(member, patch);
		swarm.updatedAt = new Date().toISOString();
		this.persist(swarm);
		this.notify(swarm);
		return member;
	}

	/** Append a post to the shared message board (and capture `[done]` + `Screenshot:` flags). */
	appendPost(swarm, { author, body, kind = "post", channel = "main", mentions, channelMentions }) {
		const bodyStr = String(body ?? "");
		const resolvedMentions =
			Array.isArray(mentions)
				? mentions
				: extractMentions(bodyStr, Object.keys(swarm.members));
		const resolvedChannelMentions =
			Array.isArray(channelMentions)
				? channelMentions
				: extractChannelMentions(bodyStr, Object.keys(swarm.channels ?? { main: true }));
		// Only real `"post"` messages can mark `[done]` — briefs mentioning "[done]" instructions
		// or monitor/system notices must NEVER mark coordinator/workers as done!
		const doneFlag = kind === "post" && isDonePost(bodyStr);

		const post = {
			id: swarm.nextPostId++,
			timestamp: new Date().toISOString(),
			author,
			kind,
			channel: channel || "main",
			mentions: resolvedMentions,
			channelMentions: resolvedChannelMentions,
			isDone: doneFlag,
			body: bodyStr
		};
		swarm.board.push(post);
		if (swarm.board.length > 500) {
			swarm.board = swarm.board.slice(-500);
		}

		// A fresh user post re-opens coordinator completion status so the stall monitor resumes watching.
		if (author === "user" && swarm.members.coordinator?.donePostId) {
			swarm.members.coordinator.donePostId = null;
			swarm.members.coordinator.doneSummary = "";
		}

		// Record `[done]` status on author member so Overview displays completion badge!
		if (doneFlag && swarm.members[author]) {
			const cleanLine = bodyStr
				.replace(/@[a-z0-9][a-z0-9_-]*/gi, "")
				.replace(/\[done\]/i, "")
				.replace(/\s+/g, " ")
				.trim();
			swarm.members[author].donePostId = post.id;
			swarm.members[author].doneSummary = cleanLine.slice(0, 140);
		}

		// Capture flagged screenshots (`Screenshot: <path> | <caption>`) for Overview timeline.
		const shots = extractScreenshots(bodyStr);
		if (shots.length > 0) {
			if (!Array.isArray(swarm.screenshots)) swarm.screenshots = [];
			for (let i = 0; i < shots.length; i++) {
				swarm.screenshots.push({
					id: `shot-${post.id}-${i + 1}`,
					postId: post.id,
					author,
					path: shots[i].path,
					caption: shots[i].caption || `From @${author} (#${post.id})`,
					timestamp: post.timestamp
				});
			}
			if (swarm.screenshots.length > 60) {
				swarm.screenshots = swarm.screenshots.slice(-60);
			}
		}

		swarm.updatedAt = post.timestamp;
		this.persist(swarm);
		this.notify(swarm);
		return post;
	}

	/** Set swarm title. */
	setTitle(swarm, title) {
		const cleaned = String(title ?? "").trim();
		if (cleaned) {
			swarm.title = cleaned;
			swarm.titleIsAuto = false;
		}
		swarm.updatedAt = new Date().toISOString();
		this.persist(swarm);
		this.notify(swarm);
	}

	/** Set Overview plan (`goal`, `tasks`, `threads` — matching Antigravity `swarm_pane`). */
	setPlan(swarm, plan) {
		swarm.plan = plan;
		if (plan?.goal?.title && (!swarm.title || swarm.title === "Swarm" || swarm.titleIsAuto)) {
			swarm.title = plan.goal.title;
			swarm.titleIsAuto = false;
		}
		swarm.updatedAt = new Date().toISOString();
		this.persist(swarm);
		this.notify(swarm);
	}

	/** Deactivate or update flags on swarm. */
	updateSwarm(swarm, patch) {
		Object.assign(swarm, patch, { updatedAt: new Date().toISOString() });
		this.persist(swarm);
		this.notify(swarm);
	}

	/** Produce a plain JSON-safe snapshot for API / UI / tool output (enriched with live telemetry). */
	snapshot(swarm, telemetryOverride) {
		if (!swarm) return null;
		const tel = telemetryOverride ?? this.telemetry;
		const orderedMembers = Object.values(swarm.members).sort((a, b) => {
			if (a.name === "coordinator") return -1;
			if (b.name === "coordinator") return 1;
			return String(a.createdAt).localeCompare(String(b.createdAt));
		});
		const channelsObj = ensureMainChannel(swarm.channels);
		const channels = Object.values(channelsObj).map((ch) => ({
			name: ch.name,
			topic: ch.topic ?? "",
			createdBy: ch.createdBy ?? "system",
			archived: Boolean(ch.archived),
			memberCount:
				ch.name === "main"
					? orderedMembers.filter((m) => m.status !== "killed").length
					: orderedMembers.filter(
							(m) => m.status !== "killed" && (m.name === "coordinator" || (m.channels ?? []).includes(ch.name))
						).length
		}));

		return {
			rootSessionId: swarm.rootSessionId,
			active: swarm.active,
			title: swarm.title,
			goal: swarm.goal,
			monitorEnabled: swarm.monitorEnabled,
			createdAt: swarm.createdAt,
			updatedAt: swarm.updatedAt,
			plan: swarm.plan ? JSON.parse(JSON.stringify(swarm.plan)) : null,
			channels,
			screenshots: (swarm.screenshots ?? []).map((s) => ({
				id: s.id,
				postId: s.postId,
				author: s.author,
				caption: s.caption,
				timestamp: s.timestamp
			})),
			members: orderedMembers.map((m) => ({
				name: m.name,
				sessionId: m.sessionId,
				addedBy: m.addedBy,
				workspaceMode: m.workspaceMode,
				workspacePath: m.workspacePath,
				branchName: m.branchName,
				provider: m.provider,
				model: m.model,
				reasoningEffort: m.reasoningEffort,
				channels: [...(m.channels ?? ["main"])],
				brief: m.brief ? String(m.brief).slice(0, 320) : "",
				donePostId: m.donePostId ?? null,
				doneSummary: m.doneSummary ?? "",
				status: m.status,
				helpers: [...(m.helpers ?? [])],
				createdAt: m.createdAt,
				lastActiveAt: m.lastActiveAt,
				killedAt: m.killedAt,
				live: tel ? tel.getMemberLive(m.sessionId, m.status) : null
			})),
			board: swarm.board.map((p) => ({
				...p,
				channel: p.channel || "main",
				mentions: [...(p.mentions ?? [])],
				channelMentions: [...(p.channelMentions ?? [])]
			}))
		};
	}

	/** Atomic write to disk so crashes never corrupt the state file (with Windows EPERM/EBUSY fallback). */
	persist(swarm) {
		let tmpPath = "";
		try {
			mkdirSync(this.stateDir, { recursive: true });
			const filePath = join(this.stateDir, safeSessionFileName(swarm.rootSessionId));
			const payload = JSON.stringify(swarm, null, 2);
			tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++this._persistSeq}.tmp`;
			writeFileSync(tmpPath, payload, "utf8");
			try {
				renameSync(tmpPath, filePath);
				tmpPath = "";
			} catch (err) {
				try {
					unlinkSync(tmpPath);
				} catch {}
				tmpPath = "";
				// On Windows, AV/indexer/readers can briefly lock `filePath` with EPERM/EBUSY.
				if (err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")) {
					writeFileSync(filePath, payload, "utf8");
				}
			}
		} catch {
			if (tmpPath) {
				try {
					unlinkSync(tmpPath);
				} catch {}
			}
			// Persistence failures must not crash the live swarm loop.
		}
	}

	/** Subscribe to updates for a specific rootSessionId. */
	subscribe(rootSessionId, listener) {
		let set = this.listeners.get(rootSessionId);
		if (!set) {
			set = new Set();
			this.listeners.set(rootSessionId, set);
		}
		set.add(listener);
		return () => {
			set.delete(listener);
			if (set.size === 0) this.listeners.delete(rootSessionId);
		};
	}

	/** Subscribe to updates across all swarms. */
	subscribeAll(listener) {
		this.globalListeners.add(listener);
		return () => {
			this.globalListeners.delete(listener);
		};
	}

	/** Emit latest snapshot to all subscribers. */
	notify(swarm) {
		const snap = this.snapshot(swarm);
		const scoped = this.listeners.get(swarm.rootSessionId);
		if (scoped) {
			for (const fn of scoped) {
				try {
					fn(snap);
				} catch {
					// Isolate subscriber failures.
				}
			}
		}
		for (const fn of this.globalListeners) {
			try {
				fn(swarm.rootSessionId, snap);
			} catch {
				// Isolate subscriber failures.
			}
		}
	}
}
