import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runProc } from "./proc.ts";
import type { BoundedDiff, GitSnapshot } from "./types.ts";
import { assertSafeSnapshotRef } from "./validate.ts";

async function git(
  repoPath: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const res = await runProc("git", args, { cwd: repoPath, env });
  if (res.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  return res.stdout;
}

export interface RepoInfo {
  root: string;
  currentBranch: string;
  headCommit: string;
  isDirty: boolean;
}

/**
 * Verifies the target path is a git repository with an existing HEAD commit.
 */
export async function ensureGitRepo(
  repoPath: string,
  allowDirty: boolean,
): Promise<RepoInfo> {
  const absPath = path.resolve(repoPath);
  let stat;
  try {
    stat = await fs.stat(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error(`Repository path does not exist: ${absPath}`);
    }
    throw err;
  }
  if (!stat.isDirectory()) {
    throw new Error(`Repository path is not a directory: ${absPath}`);
  }

  const root = (await git(absPath, ["rev-parse", "--show-toplevel"])).trim();

  let headCommit: string;
  try {
    headCommit = (await git(root, ["rev-parse", "--verify", "HEAD"])).trim();
  } catch {
    throw new Error(
      `Repository at ${root} has no commits yet. Please create an initial commit before running agent-loop.`,
    );
  }

  let currentBranch: string;
  const branchRes = await runProc("git", ["symbolic-ref", "--short", "HEAD"], {
    cwd: root,
  });
  if (branchRes.exitCode === 0 && branchRes.stdout.trim()) {
    currentBranch = branchRes.stdout.trim();
  } else {
    currentBranch = `detached@${headCommit.slice(0, 8)}`;
  }

  const statusOut = await git(root, ["status", "--porcelain"]);
  const isDirty = statusOut.trim().length > 0;
  if (isDirty && !allowDirty) {
    throw new Error(
      `Repository ${root} has uncommitted changes. Commit/stash them first or pass --allow-dirty.`,
    );
  }

  return { root, currentBranch, headCommit, isDirty };
}

/**
 * Creates and checks out a dedicated branch for the run.
 */
export async function createWorkingBranch(
  repoPath: string,
  branchName: string,
): Promise<void> {
  await git(repoPath, ["checkout", "-b", branchName]);
}

/**
 * Captures the full working tree (tracked + untracked non-ignored files) into a git ref
 * using a temporary GIT_INDEX_FILE so the user's index and branch history stay untouched.
 */
export async function snapshotWorkingTree(
  repoPath: string,
  refName: string,
  message: string,
  parentCommit?: string,
): Promise<GitSnapshot> {
  const safeRef = assertSafeSnapshotRef(refName);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-loop-idx-"));
  const tmpIndexPath = path.join(tmpDir, "index");

  // Do NOT pre-create tmpIndexPath: git treats an empty 0-byte file as a corrupt index.
  const indexEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_INDEX_FILE: tmpIndexPath,
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "agent-loop",
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "agent-loop@local",
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "agent-loop",
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "agent-loop@local",
  };

  try {
    await git(repoPath, ["add", "-A"], indexEnv);
    const treeHash = (await git(repoPath, ["write-tree"], indexEnv)).trim();

    const commitArgs = ["commit-tree", treeHash];
    if (parentCommit) {
      commitArgs.push("-p", parentCommit);
    }
    commitArgs.push("-m", message);

    const commitHash = (await git(repoPath, commitArgs, indexEnv)).trim();
    await git(repoPath, ["update-ref", safeRef, commitHash]);

    return { refName: safeRef, commitHash, treeHash };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Computes git diff stat + diff between two tree hashes, bounded to maxBytes.
 */
export async function getBoundedDiff(
  repoPath: string,
  fromTree: string,
  toTree: string,
  maxBytes = 40_000,
): Promise<BoundedDiff> {
  const changedRaw = await git(repoPath, ["diff", "--name-only", fromTree, toTree]);
  const changedFiles = changedRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (changedFiles.length === 0) {
    return {
      stat: "",
      diff: "",
      truncated: false,
      totalBytes: 0,
      isEmpty: true,
      changedFiles: [],
    };
  }

  const stat = (await git(repoPath, ["diff", "--stat", fromTree, toTree])).trimEnd();
  const fullDiff = await git(repoPath, ["diff", fromTree, toTree]);
  const fullBuf = Buffer.from(fullDiff, "utf8");
  const totalBytes = fullBuf.byteLength;

  if (totalBytes <= maxBytes) {
    return {
      stat,
      diff: fullDiff,
      truncated: false,
      totalBytes,
      isEmpty: false,
      changedFiles,
    };
  }

  const sliced = fullBuf.subarray(0, maxBytes).toString("utf8");
  const lastNewline = sliced.lastIndexOf("\n");
  const cleanSlice = lastNewline > 0 ? sliced.slice(0, lastNewline) : sliced;
  const notice = `\n\n[Diff truncated at ${maxBytes} of ${totalBytes} bytes. ${changedFiles.length} changed files: ${changedFiles.join(", ")}]`;

  return {
    stat,
    diff: cleanSlice + notice,
    truncated: true,
    totalBytes,
    isEmpty: false,
    changedFiles,
  };
}

/**
 * Restores a repository working tree cleanly to the tree referenced by refName,
 * saving a safety snapshot ref first.
 */
export async function restoreSnapshot(
  repoPath: string,
  refName: string,
): Promise<{ safetyRef: string; restoredTree: string }> {
  const safeTargetRef = assertSafeSnapshotRef(refName);
  const safetyRef = `refs/agent-loop/pre-rollback-${Date.now()}`;
  await snapshotWorkingTree(repoPath, safetyRef, `Pre-rollback safety snapshot before restoring ${safeTargetRef}`);

  const treeHash = (await git(repoPath, ["rev-parse", "--verify", `${safeTargetRef}^{tree}`])).trim();
  await git(repoPath, ["read-tree", "--reset", "-u", treeHash]);
  await git(repoPath, ["clean", "-fd"]);

  return { safetyRef, restoredTree: treeHash };
}

/**
 * Collects a compact repository overview for Round 0 planning.
 */
export async function getRepoOverview(repoPath: string): Promise<string> {
  const branchRes = await runProc("git", ["symbolic-ref", "--short", "HEAD"], {
    cwd: repoPath,
  });
  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "(detached HEAD)";

  const logRes = await runProc("git", ["log", "-n", "5", "--oneline"], {
    cwd: repoPath,
  });
  const recentCommits =
    logRes.exitCode === 0 && logRes.stdout.trim()
      ? logRes.stdout.trim()
      : "(no commits)";

  const filesRaw = await git(repoPath, [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  const allFiles = filesRaw
    .split(/\r?\n/)
    .map((f) => f.trim())
    .filter(Boolean);

  const maxFiles = 150;
  const shown = allFiles.slice(0, maxFiles);
  const filesBlock =
    allFiles.length > maxFiles
      ? `${shown.join("\n")}\n[... ${allFiles.length - maxFiles} more files omitted ...]`
      : shown.join("\n") || "(empty repository)";

  return [
    `Branch: ${branch}`,
    `Recent commits:\n${recentCommits}`,
    `Repository files (${allFiles.length} total):\n${filesBlock}`,
  ].join("\n\n");
}
