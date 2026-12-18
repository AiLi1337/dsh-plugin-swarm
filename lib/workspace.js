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
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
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

/** Check whether `target` is strictly inside `rootDir` (never equal to `rootDir` or a sibling prefix). */
function isStrictlyInside(rootDir, target) {
	const normRoot = process.platform === "win32" ? resolve(rootDir).toLowerCase() : resolve(rootDir);
	const normTarget = process.platform === "win32" ? resolve(target).toLowerCase() : resolve(target);
	const rel = relative(normRoot, normTarget);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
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
 * @returns {Promise<{ workspaceMode: 'inherit' | 'share' | 'branch', workspacePath: string, worktreeRoot: string, branchName: string, repoRoot: string, workspacesBaseDir: string }>}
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
			worktreeRoot: "",
			branchName: "",
			repoRoot: "",
			workspacesBaseDir: ""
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

	// Verify the repository has at least one commit (HEAD is valid) before attempting worktree/clone.
	try {
		await git(["rev-parse", "--verify", "HEAD"], repoRoot);
	} catch {
		throw new Error(
			`workspace="${mode}" requires at least one Git commit in "${repoRoot}" (unborn HEAD). Create an initial commit or use workspace="inherit".`
		);
	}

	const slug = shortSwarmSlug(rootSessionId);
	const rootDir = resolve(workspacesBaseDir ?? join(resolveDshHome(), "swarm-workspaces"));
	const swarmDir = join(rootDir, slug);
	mkdirSync(swarmDir, { recursive: true });

	const stamp = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
	const targetDir = resolve(join(swarmDir, `${workerName}-${stamp}`));
	const branchName = `dsh-swarm/${slug}/${workerName}-${stamp}`;

	// Preserve subdirectory offset when baseCwd is inside a monorepo/subdirectory of repoRoot.
	const subRel = relative(repoRoot, resolve(baseCwd));
	const hasSubDir = Boolean(subRel && !subRel.startsWith("..") && !isAbsolute(subRel));

	if (mode === "share") {
		// git worktree add -b <branch> <path> HEAD
		await git(["worktree", "add", "-b", branchName, targetDir, "HEAD"], repoRoot);
		const candidateSub = hasSubDir ? resolve(join(targetDir, subRel)) : targetDir;
		const effectivePath = hasSubDir && existsSync(candidateSub) ? candidateSub : targetDir;
		return {
			workspaceMode: "share",
			workspacePath: effectivePath,
			worktreeRoot: targetDir,
			branchName,
			repoRoot,
			workspacesBaseDir: rootDir
		};
	}

	if (mode === "branch") {
		// Isolated local clone on a dedicated branch.
		await git(["clone", "--local", repoRoot, targetDir], repoRoot);
		try {
			await git(["checkout", "-b", branchName], targetDir);
		} catch (err) {
			try {
				rmSync(targetDir, { recursive: true, force: true });
			} catch {}
			throw err;
		}
		const candidateSub = hasSubDir ? resolve(join(targetDir, subRel)) : targetDir;
		const effectivePath = hasSubDir && existsSync(candidateSub) ? candidateSub : targetDir;
		return {
			workspaceMode: "branch",
			workspacePath: effectivePath,
			worktreeRoot: targetDir,
			branchName,
			repoRoot,
			workspacesBaseDir: rootDir
		};
	}

	throw new Error(`Unsupported workspace mode "${String(mode)}". Expected "inherit", "share", or "branch".`);
}

/**
 * Clean up an isolated worker workspace on `kill`.
 * Never removes an `inherit` workspace.
 * @param {{ workspaceMode?: string, workspacePath?: string, worktreeRoot?: string, repoRoot?: string, workspacesBaseDir?: string }} record
 * @param {{ workspacesBaseDir?: string }} [options]
 */
export async function cleanupWorkspace(record, options = {}) {
	if (!record || record.workspaceMode === "inherit") return;
	const rawTarget = record.worktreeRoot || record.workspacePath;
	if (!rawTarget) return;
	const target = resolve(rawTarget);
	const safeRoot = resolve(
		options?.workspacesBaseDir || record.workspacesBaseDir || join(resolveDshHome(), "swarm-workspaces")
	);
	// Guardrail: never delete anything outside (or equal to) our managed swarm-workspaces root.
	if (!isStrictlyInside(safeRoot, target)) return;

	const repoRoot =
		record.workspaceMode === "share"
			? record.repoRoot || (existsSync(target) ? await detectGitRoot(target) : null)
			: null;

	if (record.workspaceMode === "share" && repoRoot) {
		try {
			await git(["worktree", "remove", "--force", target], repoRoot);
		} catch {
			// Fall through to rmSync + prune below.
		}
	}

	if (existsSync(target)) {
		try {
			rmSync(target, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup on Windows if a file handle is briefly busy.
		}
	}

	// Always prune stale .git/worktrees entries even if `worktree remove` threw above.
	if (record.workspaceMode === "share" && repoRoot) {
		try {
			await git(["worktree", "prune"], repoRoot);
		} catch {
			// Ignore prune failures on deleted/moved repos.
		}
	}
}
