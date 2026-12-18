// @ts-check
/**
 * Zero-dependency compatibility helpers matching DeepSeek Harness (`dsh`)
 * runtime contracts, so `dsh-plugin-swarm` works reliably whether installed
 * via `link:`, `file:`, `github:`, or npm without bare-specifier resolution
 * issues outside `~/.dsh/profiles/node_modules`.
 */

import { randomUUID } from "node:crypto";

/** Deep-freeze a plain JSON-shaped object/array (matching `dsh-llm`'s `freezeMessage`). */
function deepFreeze(value) {
	if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
	Object.freeze(value);
	if (Array.isArray(value)) {
		for (const item of value) deepFreeze(item);
	} else {
		for (const key of Object.keys(value)) deepFreeze(value[key]);
	}
	return value;
}

/** Bound a notice summary to DSH's 120-character ContextInjectionRow limit. */
export function boundSummary(text, maxChars = 120) {
	const singleLine = String(text ?? "").replace(/\s+/g, " ").trim();
	if (singleLine.length <= maxChars) return singleLine;
	return `${singleLine.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** Format a provider/model pair cleanly without duplicating `provider/` prefix. */
export function formatModelRoute(provider, model) {
	if (!provider && !model) return "(default)";
	if (!provider) return model;
	if (!model) return provider;
	if (model.startsWith(`${provider}/`)) return model;
	return `${provider}/${model}`;
}

/** Construct an immutable DSH user message (`createUserMessage` contract, format v4 compliant). */
export function makeUserMessage({ content, source }) {
	if (!source || typeof source.kind !== "string" || source.kind.length === 0 || source.kind === "plugin") {
		throw new Error('DSH session format v4 requires a producer-owned source.kind (never "plugin").');
	}
	return deepFreeze({
		id: randomUUID(),
		role: "user",
		content: structuredClone(content),
		source: structuredClone(source)
	});
}

/** Read an agent's current delegation depth from session header + runtime options. */
export function resolveChildDepth(parent, maxDepth = 6) {
	const headerDepth = Number(parent?.session?.header?.delegationDepth ?? 0);
	const runtimeDepth = Number(parent?.options?.subagentDepth ?? 0);
	const childDepth = Math.max(headerDepth, runtimeDepth) + 1;
	if (maxDepth !== undefined && childDepth > maxDepth) {
		throw new Error(`Swarm worker delegation depth ${childDepth} exceeds maxDepth ${maxDepth}.`);
	}
	return childDepth;
}

/** Resolve parent's active provider/model/reasoning route for delegation inheritance. */
export function parentAgentOptionsForDelegation(parent) {
	// Prefer DSH's live AgentModel.current() (captures pending UI selections even before first turn).
	const liveModel = typeof parent?.model?.current === "function" ? parent.model.current() : undefined;
	const reqHeader = parent?.session?.requestHeader?.();
	let requestConfig = reqHeader?.config;
	if (!liveModel && requestConfig && reqHeader?.adapterDefaults?.reasoningEffort === true) {
		const { reasoningEffort: _defaultEffort, ...withoutDefaultEffort } = requestConfig;
		requestConfig = withoutDefaultEffort;
	}
	const chosen = liveModel ?? requestConfig;
	if (!chosen) return { ...(parent?.options ?? {}) };
	const {
		provider: _p,
		model: _m,
		reasoningEffort: _r,
		...rest
	} = parent?.options ?? {};
	return {
		...rest,
		...(chosen.provider !== undefined ? { provider: chosen.provider } : {}),
		...(chosen.model !== undefined ? { model: chosen.model } : {}),
		...(chosen.reasoningEffort !== undefined ? { reasoningEffort: chosen.reasoningEffort } : {})
	};
}

/**
 * Apply a live model switch on an agent using DSH 0.2.2+'s official `agent.model.select()`
 * API (which records a durable `model/selection` event for the next step without violating
 * `prepareRequest`'s immutability check). Falls back gracefully on mock/legacy agents.
 */
export function selectAgentModel(agent, selection) {
	if (!agent || !selection?.provider || !selection?.model) return false;
	const payload = {
		provider: selection.provider,
		model: selection.model,
		...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {})
	};
	if (typeof agent.model?.select === "function") {
		try {
			agent.model.select(payload);
			return true;
		} catch {
			return false;
		}
	}
	if (agent.session?.append) {
		try {
			agent.session.append("model/selection", payload);
			return true;
		} catch {
			return false;
		}
	}
	return false;
}

/** Merge requested worker route over parent's inherited options. */
export function resolveChildAgentOptions(parent, requested, childDepth) {
	const parentOpts = parentAgentOptionsForDelegation(parent);
	const resolved = {
		...(parentOpts.provider !== undefined ? { provider: parentOpts.provider } : {}),
		...(parentOpts.model !== undefined ? { model: parentOpts.model } : {}),
		...(parentOpts.reasoningEffort !== undefined ? { reasoningEffort: parentOpts.reasoningEffort } : {}),
		...(parentOpts.maxTokens !== undefined ? { maxTokens: parentOpts.maxTokens } : {}),
		...(requested ?? {}),
		subagentDepth: childDepth
	};
	if (
		(resolved.provider !== parentOpts.provider || resolved.model !== parentOpts.model) &&
		requested?.reasoningEffort === undefined
	) {
		delete resolved.reasoningEffort;
	}
	return resolved;
}

/** Capture parent's explicit sandbox/permission preset override + pin approval policy to `'never'`. */
export function captureDelegatedPolicyOverrides(parent) {
	const preset = parent?.ctx?.get?.("permissionPresets")?.current?.(parent.session);
	return {
		permissionPreset: preset === "auto" || preset === "danger-full-access" ? preset : undefined,
		sandboxMode: parent?.ctx?.get?.("sandboxPolicy")?.overrideOf?.(parent.session),
		approvalPolicy: parent?.ctx?.get?.("approval") === undefined ? undefined : "never"
	};
}

/** Record captured delegation policy onto the child's session log. */
export function appendDelegatedPolicyOverrides(childSession, overrides) {
	if (!childSession?.append || !overrides) return;
	if (overrides.sandboxMode !== undefined) {
		childSession.append("sandbox/mode", {
			mode: overrides.sandboxMode,
			source: "delegation"
		});
	}
	if (overrides.approvalPolicy !== undefined) {
		childSession.append("approval/policy", {
			policy: overrides.approvalPolicy,
			source: "delegation"
		});
	}
	if (overrides.permissionPreset !== undefined) {
		childSession.append("permission/preset", {
			preset: overrides.permissionPreset
		});
	}
}

const SUBAGENT_DELEGATION_CONTEXT =
	"You are a delegated swarm worker: your permission scope was fixed when you were started and cannot be widened from inside this session — operations that require approval are rejected automatically. When the task needs access beyond that scope, do not retry the denied operation; report the limitation on the shared swarm board so the coordinator can handle it.";

/** Join the parent's preset composition and register standard delegation context. */
export function applyChildComposition(childCtx, parent) {
	childCtx?.get?.("agentPresets")?.composeFrom?.(childCtx, parent?.ctx);
	const sp = childCtx?.get?.("systemPrompt");
	if (sp?.context) {
		const order = typeof sp.getContextOrder === "function" ? sp.getContextOrder("SUBAGENT_DELEGATION") : 120;
		sp.context({
			name: "subagent:delegation",
			order,
			text: SUBAGENT_DELEGATION_CONTEXT
		});
	}
}

/** Build a v3 continuable subagent descriptor matching `@deepseek-ai/dsh-subagent`. */
export function makeSubagentDescriptor({ provider, label, agentProvider, agentModel, agentReasoningEffort }) {
	return {
		version: 3,
		mode: "continuable",
		provider,
		label,
		...(agentProvider !== undefined ? { agentProvider } : {}),
		...(agentModel !== undefined ? { agentModel } : {}),
		...(agentReasoningEffort !== undefined ? { agentReasoningEffort } : {})
	};
}

/**
 * Convert a swarm worker name into a valid DSH subagent catalog name
 * matching `/^[a-z][a-z0-9-]{0,31}$/` and never `"lead"`.
 */
export function toCatalogAgentName(workerName) {
	let slug = String(workerName ?? "worker")
		.toLowerCase()
		.replace(/_/g, "-")
		.replace(/[^a-z0-9-]/g, "");
	if (!/^[a-z]/.test(slug)) slug = `w-${slug}`;
	if (slug === "lead") slug = "swarm-lead";
	return slug.slice(0, 32);
}

/**
 * Pick a unique DSH `subagent/catalog` name within `parentSession` so
 * `assertReleasedV4Relationships` never encounters duplicate sibling names
 * (e.g. `api_1` vs `api-1`, `lead` vs `swarm-lead`, or a restarted swarm reusing a name).
 */
function pickUniqueCatalogName(parentSession, baseSlug, reservedNames) {
	const existing = new Set();
	if (reservedNames) {
		for (const n of reservedNames) existing.add(String(n));
	}
	try {
		const fromSeq = Number(parentSession?.inheritedEventCount ?? 0);
		const events =
			typeof parentSession?.snapshotEvents === "function"
				? parentSession.snapshotEvents(Number.isFinite(fromSeq) && fromSeq > 0 ? fromSeq : 0)
				: [];
		for (const ev of events) {
			if (ev?.type === "subagent/catalog" && typeof ev.data?.name === "string") {
				existing.add(ev.data.name);
			}
		}
	} catch {
		// Fall back to baseSlug if snapshotEvents is unavailable.
	}

	if (!existing.has(baseSlug)) return baseSlug;
	for (let i = 2; i < 10_000; i++) {
		const suffix = `-${i}`;
		const candidate = `${baseSlug.slice(0, Math.max(1, 32 - suffix.length))}${suffix}`;
		if (candidate !== "lead" && !existing.has(candidate)) return candidate;
	}
	return `${baseSlug.slice(0, 23)}-${randomUUID().slice(0, 8)}`;
}

/**
 * Register a spawned worker in its parent's native `subagent/catalog` log so
 * DSH's built-in Subagent Sidebar Chat (`dsh-resource://subagentchat/session/...`)
 * and Session Panel natively recognize and open the worker conversation.
 */
export function appendSubagentCatalogEntry(parentSession, childHeader, workerName, label, reservedNames) {
	if (!parentSession?.append || !childHeader?.id) return false;
	try {
		const baseSlug = toCatalogAgentName(workerName);
		const uniqueName = pickUniqueCatalogName(parentSession, baseSlug, reservedNames);
		const rawCreatedAt = Number(childHeader.createdAt);
		const childCreatedAt = Number.isSafeInteger(rawCreatedAt) && rawCreatedAt >= 0 ? rawCreatedAt : Date.now();
		parentSession.append("subagent/catalog", {
			version: 3,
			childId: childHeader.id,
			childCreatedAt,
			mode: "continuable",
			label: String(label || `@${workerName}`).slice(0, 80),
			name: uniqueName
		});
		if (reservedNames) reservedNames.add(uniqueName);
		return true;
	} catch {
		// Non-fatal if catalog schema or session state rejects it.
		return false;
	}
}

/** Extract the final non-empty assistant text/image output from a slice of session events. */
export function finalAssistantOutput(events) {
	if (!Array.isArray(events)) return undefined;
	let lastVisibleContent;
	let lastAnyContent;
	const streamed = [];
	for (const event of events) {
		if (!event || typeof event !== "object") continue;
		if (event.type === "assistant/message") {
			const content = event.data?.message?.content;
			if (Array.isArray(content) && content.length > 0) {
				lastAnyContent = content;
				const hasVisibleText = content.some(
					(b) => b && b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0
				);
				if (hasVisibleText) {
					lastVisibleContent = content;
				}
			}
		}
		if (event.type === "assistant/message" || event.type === "assistant/attempt") {
			const stream = event.data?.stream;
			if (Array.isArray(stream)) {
				for (const record of stream) {
					if (!record || typeof record !== "object") continue;
					// DSH 0.2.2+ compacted AssistantStreamRecord format (`dsh-llm/src/assistant-stream.ts`)
					if (record.type === "text-chunks" && Array.isArray(record.texts)) {
						for (const t of record.texts) {
							if (typeof t === "string") streamed.push(t);
						}
					} else if (
						record.type === "chunk" &&
						record.chunk &&
						record.chunk.type === "text-delta" &&
						typeof record.chunk.text === "string"
					) {
						streamed.push(record.chunk.text);
					} else if (record.type === "text-delta" && typeof record.text === "string") {
						streamed.push(record.text);
					}
				}
			}
		}
	}
	if (lastVisibleContent) return lastVisibleContent;
	const joined = streamed.join("");
	if (joined.trim().length > 0) return [{ type: "text", text: joined }];
	return lastAnyContent;
}
