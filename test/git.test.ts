import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  ensureGitRepo,
  getBoundedDiff,
  restoreSnapshot,
  snapshotWorkingTree,
} from "../src/git.ts";
import { runProc } from "../src/proc.ts";

const tempDirs: string[] = [];

async function initTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-loop-git-test-"));
  tempDirs.push(dir);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };

  await runProc("git", ["init"], { cwd: dir, env });
  await fs.writeFile(path.join(dir, "README.md"), "base\n", "utf8");
  await runProc("git", ["add", "README.md"], { cwd: dir, env });
  await runProc("git", ["commit", "-m", "initial"], { cwd: dir, env });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("git snapshots, bounded diff & rollback", () => {
  it("captures tracked and untracked files without altering git log or staging index", async () => {
    const repo = await initTempRepo();
    const info = await ensureGitRepo(repo, false);
    assert.equal(info.isDirty, false);

    const baseSnap = await snapshotWorkingTree(
      repo,
      "refs/agent-loop/test-run/base",
      "base",
    );

    // Modify tracked file and add untracked file without staging
    await fs.writeFile(path.join(repo, "README.md"), "updated\n", "utf8");
    await fs.writeFile(path.join(repo, "new-file.txt"), "hello world\n", "utf8");

    const r1Snap = await snapshotWorkingTree(
      repo,
      "refs/agent-loop/test-run/round-1",
      "round 1",
      baseSnap.commitHash,
    );

    const diff = await getBoundedDiff(repo, baseSnap.treeHash, r1Snap.treeHash);
    assert.equal(diff.isEmpty, false);
    assert.deepEqual(diff.changedFiles.sort(), ["README.md", "new-file.txt"]);
    assert.match(diff.diff, /\+hello world/);

    // Ensure git log on branch still only has 1 commit and index has no staged new-file.txt
    const logRes = await runProc("git", ["rev-list", "--count", "HEAD"], { cwd: repo });
    assert.equal(logRes.stdout.trim(), "1");
    const stagedRes = await runProc("git", ["diff", "--cached", "--name-only"], { cwd: repo });
    assert.equal(stagedRes.stdout.trim(), "");
  });

  it("truncates oversized diffs with a clear notice", async () => {
    const repo = await initTempRepo();
    const baseSnap = await snapshotWorkingTree(
      repo,
      "refs/agent-loop/trunc/base",
      "base",
    );

    const bigContent = "line-of-text-0123456789\n".repeat(400);
    await fs.writeFile(path.join(repo, "big.txt"), bigContent, "utf8");
    const r1Snap = await snapshotWorkingTree(
      repo,
      "refs/agent-loop/trunc/round-1",
      "round 1",
      baseSnap.commitHash,
    );

    const diff = await getBoundedDiff(repo, baseSnap.treeHash, r1Snap.treeHash, 500);
    assert.equal(diff.truncated, true);
    assert.ok(diff.totalBytes > 500);
    assert.match(diff.diff, /Diff truncated at 500/);
  });

  it("restores working tree cleanly to base snapshot and removes newer untracked files", async () => {
    const repo = await initTempRepo();
    const baseSnap = await snapshotWorkingTree(
      repo,
      "refs/agent-loop/rb/base",
      "base",
    );

    await fs.writeFile(path.join(repo, "README.md"), "mutated\n", "utf8");
    await fs.writeFile(path.join(repo, "extra.txt"), "should disappear\n", "utf8");
    await snapshotWorkingTree(
      repo,
      "refs/agent-loop/rb/round-1",
      "round 1",
      baseSnap.commitHash,
    );

    const rb = await restoreSnapshot(repo, baseSnap.refName);
    assert.equal(rb.restoredTree, baseSnap.treeHash);

    const readme = await fs.readFile(path.join(repo, "README.md"), "utf8");
    assert.equal(readme, "base\n");
    await assert.rejects(() => fs.stat(path.join(repo, "extra.txt")));
  });

  it("throws a clear error when repository path does not exist", async () => {
    await assert.rejects(
      () => ensureGitRepo("/tmp/nonexistent-agent-loop-dir-xyz", false),
      /Repository path does not exist/,
    );
  });
});
