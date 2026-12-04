// @ts-check
/**
 * Workspace isolation manager for swarm workers:
 * - `inherit`: share creator's cwd directly (best for readers / verifiers).
 * - `share`: create a `git worktree` sharing the repo's `.git` object store.
 * - `branch`: create an isolated local `git clone` on a dedicated branch.
 *
 * Workspaces are placed under `$DSH_HOME/swarm-workspaces/<swarmId>/<worker>`
 * so they never leave untracked directories inside the user's repository.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveDshHome } from "./state.js";

const execFileAsync = promisify(execFile);

/** Run a git command with hidden console window on Windows. */
async function git(args, cwd) {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		windowsHide: true,
		maxBuffer: 10 * 1024 * 1024
	});
	return stdout.trim();
}

/** Detect git repository top-level root, or null if cwd is not inside a git repo. */
export async function detectGitRoot(cwd) {
	if (!cwd) return null;
	try {
		const root = await git(["rev-parse", "--show-toplevel"], cwd);
		return root ? resolve(root) : null;
	} catch {
		return null;
	}
}

/** Short filesystem-safe slug for a swarm root session ID. */
function shortSwarmSlug(rootSessionId) {
	return String(rootSessionId)
		.replace(/[^A-Za-z0-9]/g, "")
		.slice(0, 12) || "swarm";
}

/**
 * Provision a workspace for a worker according to `mode`.
 * @param {{
 *   mode: 'inherit' | 'share' | 'branch',
 *   baseCwd: string,
 *   rootSessionId: string,
 *   workerName: string,
 *   workspacesBaseDir?: string
 * }} params
 * @returns {Promise<{ workspaceMode: 'inherit' | 'share' | 'branch', workspacePath: string, branchName: string, repoRoot: string }>}
 */
export async function provisionWorkspace({
	mode,
	baseCwd,
	rootSessionId,
	workerName,
	workspacesBaseDir
}) {
	if (mode === "inherit") {
		return {
			workspaceMode: "inherit",
			workspacePath: baseCwd || "",
			branchName: "",
			repoRoot: ""
		};
	}

	if (!baseCwd) {
		throw new Error(`workspace="${mode}" requires the parent session to have a working directory (cwd).`);
	}

	const repoRoot = await detectGitRoot(baseCwd);
	if (!repoRoot) {
		throw new Error(
			`workspace="${mode}" requires a Git repository, but "${baseCwd}" is not inside one. Use workspace="inherit" instead.`
		);
	}

	const slug = shortSwarmSlug(rootSessionId);
	const rootDir = workspacesBaseDir ?? join(resolveDshHome(), "swarm-workspaces");
	const swarmDir = join(rootDir, slug);
	mkdirSync(swarmDir, { recursive: true });

	const stamp = Date.now().toString(36);
	const targetDir = join(swarmDir, `${workerName}-${stamp}`);
	const branchName = `dsh-swarm/${slug}/${workerName}-${stamp}`;

	if (mode === "share") {
		// git worktree add -b <branch> <path> HEAD
		await git(["worktree", "add", "-b", branchName, targetDir, "HEAD"], repoRoot);
		return {
			workspaceMode: "share",
			workspacePath: resolve(targetDir),
			branchName,
			repoRoot
		};
	}

	if (mode === "branch") {
		// Isolated local clone on a dedicated branch.
		await git(["clone", "--local", repoRoot, targetDir], repoRoot);
		await git(["checkout", "-b", branchName], targetDir);
		return {
			workspaceMode: "branch",
			workspacePath: resolve(targetDir),
			branchName,
			repoRoot
		};
	}

	throw new Error(`Unsupported workspace mode "${String(mode)}". Expected "inherit", "share", or "branch".`);
}

/**
 * Clean up an isolated worker workspace on `kill`.
 * Never removes an `inherit` workspace.
 * @param {{ workspaceMode?: string, workspacePath?: string, repoRoot?: string }} record
 */
export async function cleanupWorkspace(record) {
	if (!record || record.workspaceMode === "inherit" || !record.workspacePath) return;
	const target = resolve(record.workspacePath);
	const safeRoot = resolve(join(resolveDshHome(), "swarm-workspaces"));
	// Guardrail: never delete anything outside our managed swarm-workspaces root.
	if (!target.toLowerCase().startsWith(safeRoot.toLowerCase())) return;

	if (record.workspaceMode === "share") {
		const repoRoot = record.repoRoot || (await detectGitRoot(target));
		if (repoRoot) {
			try {
				await git(["worktree", "remove", "--force", target], repoRoot);
				await git(["worktree", "prune"], repoRoot);
			} catch {
				// Fall through to rmSync cleanup below.
			}
		}
	}

	if (existsSync(target)) {
		try {
			rmSync(target, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup on Windows if a file handle is briefly busy.
		}
	}
}
