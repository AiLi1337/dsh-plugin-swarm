// @ts-check
/**
 * Swarm state store, durable JSON persistence, mention parsing, and live
 * change pub-sub for the host API / SSE stream.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Valid roster name: lowercase, starts with a-z0-9, up to 24 chars of a-z0-9_-. */
export const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

/** Reserved names that cannot be assigned to workers. */
export function isReservedWorkerName(name) {
	return (
		name === "all" ||
		name === "coordinator" ||
		name.startsWith("coordinator-") ||
		name === "user" ||
		name === "system"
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

/**
 * Extract valid `@mentions` from markdown prose while ignoring fenced code
 * blocks, inline code spans, and email addresses.
 * @param {string} text
 * @param {Iterable<string>} knownNames
 * @returns {string[]}
 */
export function extractMentions(text, knownNames) {
	if (typeof text !== "string" || text.length === 0) return [];
	const known = new Set(Array.from(knownNames, (n) => n.toLowerCase()));
	known.add("all");
	known.add("coordinator");

	// Strip fenced code blocks and inline code so code examples don't wake agents.
	const stripped = text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`[^`\n]*`/g, " ");

	const found = [];
	const seen = new Set();
	// Require start-of-string or a non-word character before `@` to skip emails.
	const re = /(?:^|[^A-Za-z0-9_.-])@([a-z0-9][a-z0-9_-]{0,23})(?![A-Za-z0-9_-])/gi;
	let match;
	while ((match = re.exec(stripped)) !== null) {
		const candidate = match[1].toLowerCase();
		if (known.has(candidate) && !seen.has(candidate)) {
			seen.add(candidate);
			found.push(candidate);
		}
	}
	return found;
}

/**
 * In-memory + JSON-persisted store for all swarms indexed by coordinator
 * root session ID, plus reverse lookup from any worker session ID to its
 * owning swarm & roster name.
 */
export class SwarmStore {
	/** @param {{ stateDir?: string }} [options] */
	constructor(options = {}) {
		this.stateDir = options.stateDir ?? resolveStateDir();
		/** @type {Map<string, any>} rootSessionId -> swarm */
		this.swarms = new Map();
		/** @type {Map<string, { rootSessionId: string, name: string }>} memberSessionId -> identity */
		this.sessionIndex = new Map();
		/** @type {Map<string, Set<(snapshot: any) => void>>} rootSessionId -> listeners */
		this.listeners = new Map();
		/** @type {Set<(rootSessionId: string, snapshot: any) => void>} */
		this.globalListeners = new Set();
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
			// On cold reload, any previously working/waiting worker is not yet loaded -> stopped.
			const members = {};
			for (const [mName, member] of Object.entries(raw.members ?? {})) {
				const copy = { ...member };
				if (mName !== "coordinator" && copy.status !== "killed") {
					copy.status = "stopped";
				}
				members[mName] = copy;
				if (copy.sessionId) {
					this.sessionIndex.set(copy.sessionId, { rootSessionId, name: mName });
				}
			}
			const swarm = {
				version: 1,
				rootSessionId,
				active: Boolean(raw.active),
				title: String(raw.title ?? ""),
				goal: String(raw.goal ?? ""),
				monitorEnabled: raw.monitorEnabled !== false,
				createdAt: raw.createdAt ?? new Date().toISOString(),
				updatedAt: raw.updatedAt ?? new Date().toISOString(),
				nextPostId: Number(raw.nextPostId ?? ((raw.board?.length ?? 0) + 1)),
				members,
				board: Array.isArray(raw.board) ? raw.board : []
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
			const swarm = this.swarms.get(direct.rootSessionId);
			if (swarm) return { swarm, memberName: direct.name };
		}
		const loaded = this.loadIfExists(sessionId);
		if (loaded) return { swarm: loaded, memberName: "coordinator" };
		return undefined;
	}

	/** Get or create a swarm rooted at a coordinator session. */
	ensureSwarm(rootSessionId, { title = "", goal = "", provider, model, reasoningEffort, workspacePath = "" } = {}) {
		let swarm = this.loadIfExists(rootSessionId);
		const now = new Date().toISOString();
		if (!swarm) {
			swarm = {
				version: 1,
				rootSessionId,
				active: true,
				title: title || (goal ? goal.slice(0, 60) : "Swarm"),
				goal,
				monitorEnabled: true,
				createdAt: now,
				updatedAt: now,
				nextPostId: 1,
				members: {
					coordinator: {
						name: "coordinator",
						sessionId: rootSessionId,
						addedBy: "user",
						workspaceMode: "inherit",
						workspacePath,
						branchName: "",
						provider: provider ?? "",
						model: model ?? "",
						reasoningEffort: reasoningEffort ?? "",
						status: "waiting",
						brief: "",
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
			swarm.active = true;
			if (title && (!swarm.title || swarm.title === "Swarm")) swarm.title = title;
			if (goal) swarm.goal = goal;
			const coord = swarm.members.coordinator;
			if (coord) {
				if (provider) coord.provider = provider;
				if (model) coord.model = model;
				if (reasoningEffort !== undefined) coord.reasoningEffort = reasoningEffort;
				if (workspacePath) coord.workspacePath = workspacePath;
				coord.lastActiveAt = now;
			}
			swarm.updatedAt = now;
		}
		this.persist(swarm);
		this.notify(swarm);
		return swarm;
	}

	/** Register a new worker record in a swarm. */
	addMember(swarm, record) {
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

	/** Append a post to the shared message board. */
	appendPost(swarm, { author, body, kind = "post", mentions }) {
		const resolvedMentions =
			Array.isArray(mentions)
				? mentions
				: extractMentions(body, Object.keys(swarm.members));
		const post = {
			id: swarm.nextPostId++,
			timestamp: new Date().toISOString(),
			author,
			kind,
			mentions: resolvedMentions,
			body: String(body ?? "")
		};
		swarm.board.push(post);
		// Keep board bounded in memory/disk (retain latest 500 posts).
		if (swarm.board.length > 500) {
			swarm.board = swarm.board.slice(-500);
		}
		swarm.updatedAt = post.timestamp;
		this.persist(swarm);
		this.notify(swarm);
		return post;
	}

	/** Set swarm title. */
	setTitle(swarm, title) {
		swarm.title = String(title ?? "").trim() || swarm.title;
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

	/** Produce a plain JSON-safe snapshot for API / UI / tool output. */
	snapshot(swarm) {
		if (!swarm) return null;
		const orderedMembers = Object.values(swarm.members).sort((a, b) => {
			if (a.name === "coordinator") return -1;
			if (b.name === "coordinator") return 1;
			return String(a.createdAt).localeCompare(String(b.createdAt));
		});
		return {
			rootSessionId: swarm.rootSessionId,
			active: swarm.active,
			title: swarm.title,
			goal: swarm.goal,
			monitorEnabled: swarm.monitorEnabled,
			createdAt: swarm.createdAt,
			updatedAt: swarm.updatedAt,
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
				status: m.status,
				helpers: [...(m.helpers ?? [])],
				createdAt: m.createdAt,
				lastActiveAt: m.lastActiveAt,
				killedAt: m.killedAt
			})),
			board: swarm.board.map((p) => ({ ...p, mentions: [...p.mentions] }))
		};
	}

	/** Atomic write to disk so crashes never corrupt the state file. */
	persist(swarm) {
		try {
			mkdirSync(this.stateDir, { recursive: true });
			const filePath = join(this.stateDir, safeSessionFileName(swarm.rootSessionId));
			const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
			writeFileSync(tmpPath, JSON.stringify(swarm, null, 2), "utf8");
			renameSync(tmpPath, filePath);
		} catch {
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
