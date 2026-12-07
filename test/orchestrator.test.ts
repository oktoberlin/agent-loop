import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  createMockImplementer,
  createMockReviewer,
} from "../src/adapters/mock-adapters.ts";
import { restoreSnapshot } from "../src/git.ts";
import { runOrchestrator } from "../src/orchestrator.ts";
import { runProc } from "../src/proc.ts";
import { loadManifest } from "../src/store.ts";
import type { RunConfig } from "../src/types.ts";

const tempDirs: string[] = [];
const originalHomeEnv = process.env.AGENT_LOOP_HOME;

async function setupEnvAndRepo(): Promise<{ repo: string; storeHome: string }> {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "agent-loop-orch-repo-"));
  const storeHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-loop-orch-home-"));
  tempDirs.push(repo, storeHome);
  process.env.AGENT_LOOP_HOME = storeHome;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };

  await runProc("git", ["init"], { cwd: repo, env });
  await fs.writeFile(path.join(repo, "README.md"), "init\n", "utf8");
  await runProc("git", ["add", "README.md"], { cwd: repo, env });
  await runProc("git", ["commit", "-m", "initial"], { cwd: repo, env });

  return { repo, storeHome };
}

function baseConfig(repo: string, overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    repo,
    goal: "Create app.txt containing fixed",
    reviewer: "mock",
    implementer: "mock",
    maxRounds: 4,
    maxImplementerTurns: 10,
    testCmd:
      'node -e "process.exit(require(\'fs\').readFileSync(\'app.txt\',\'utf8\').includes(\'fixed\') ? 0 : 1)"',
    timeoutMin: 5,
    maxDiffBytes: 40_000,
    keepReviewerSession: true,
    allowDirty: false,
    noBranch: false,
    verbose: false,
    ...overrides,
  };
}

afterEach(async () => {
  if (originalHomeEnv === undefined) {
    delete process.env.AGENT_LOOP_HOME;
  } else {
    process.env.AGENT_LOOP_HOME = originalHomeEnv;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("orchestrator end-to-end", () => {
  it("runs Round 0 plan -> Round 1 bug -> Round 2 fix -> test pass -> approved, and supports rollback", async () => {
    const { repo, storeHome } = await setupEnvAndRepo();
    const logs: string[] = [];

    const manifest = await runOrchestrator(baseConfig(repo), {
      reviewer: createMockReviewer("default"),
      implementer: createMockImplementer("default"),
      log: (line) => logs.push(line),
      runId: "test-happy-run",
    });

    assert.equal(manifest.status, "approved");
    assert.equal(manifest.workingBranch, "agent-loop/test-happy-run");
    assert.equal(manifest.rounds.length, 3); // Round 0, Round 1, Round 2
    assert.equal(manifest.rounds[1]?.testResult?.passed, false);
    assert.equal(manifest.rounds[2]?.testResult?.passed, true);
    assert.equal(manifest.rounds[2]?.review.decision.verdict, "APPROVED");

    const appContent = await fs.readFile(path.join(repo, "app.txt"), "utf8");
    assert.equal(appContent, "fixed\n");

    // Verify artifacts were persisted outside repo under AGENT_LOOP_HOME
    const loaded = await loadManifest("test-happy-run");
    assert.equal(loaded.status, "approved");
    await fs.stat(path.join(storeHome, "runs", "test-happy-run", "round-02-review.json"));

    // Verify rollback to round-1 and then to base
    await restoreSnapshot(repo, manifest.rounds[1]!.snapshot!.refName);
    assert.equal(await fs.readFile(path.join(repo, "app.txt"), "utf8"), "v1-buggy\n");

    await restoreSnapshot(repo, manifest.baseSnapshot.refName);
    await assert.rejects(() => fs.stat(path.join(repo, "app.txt")));
  });

  it("overrides premature reviewer APPROVED when --test-cmd fails", async () => {
    const { repo } = await setupEnvAndRepo();

    const manifest = await runOrchestrator(baseConfig(repo), {
      reviewer: createMockReviewer("premature-approve"),
      implementer: createMockImplementer("premature-approve"),
      log: () => {},
      runId: "test-gate-run",
    });

    assert.equal(manifest.status, "approved");
    assert.equal(manifest.rounds.length, 3);
    assert.equal(manifest.rounds[1]?.review.overriddenByTestGate, true);
    assert.equal(manifest.rounds[1]?.review.decision.verdict, "CHANGES_REQUESTED");
    assert.equal(manifest.rounds[2]?.testResult?.passed, true);
    assert.equal(manifest.rounds[2]?.review.decision.verdict, "APPROVED");
  });

  it("aborts early on 2 consecutive empty-diff rounds (stall protection)", async () => {
    const { repo } = await setupEnvAndRepo();

    const manifest = await runOrchestrator(
      baseConfig(repo, { maxRounds: 5, testCmd: undefined }),
      {
        reviewer: createMockReviewer("stall"),
        implementer: createMockImplementer("stall"),
        log: () => {},
        runId: "test-stall-run",
      },
    );

    assert.equal(manifest.status, "stalled");
    assert.equal(manifest.rounds.length, 3); // Round 0 + Round 1 + Round 2 (stopped before 3..5)
    assert.match(manifest.stopReason ?? "", /2 consecutive rounds/);
  });

  it("stops cleanly when reviewer returns BLOCKED", async () => {
    const { repo } = await setupEnvAndRepo();

    const manifest = await runOrchestrator(
      baseConfig(repo, { testCmd: undefined }),
      {
        reviewer: createMockReviewer("blocked"),
        implementer: createMockImplementer("blocked"),
        log: () => {},
        runId: "test-blocked-run",
      },
    );

    assert.equal(manifest.status, "blocked");
    assert.equal(manifest.rounds.length, 2); // Round 0 + Round 1
  });

  it("detects A -> B -> A oscillation via git treeHash and stops cleanly", async () => {
    const { repo } = await setupEnvAndRepo();

    const manifest = await runOrchestrator(
      baseConfig(repo, { maxRounds: 5, testCmd: undefined }),
      {
        reviewer: createMockReviewer("oscillate"),
        implementer: createMockImplementer("oscillate"),
        log: () => {},
        runId: "test-oscillate-run",
      },
    );

    assert.equal(manifest.status, "stalled");
    assert.equal(manifest.rounds.length, 4); // Round 0 + Round 1 + Round 2 + Round 3
    assert.match(manifest.stopReason ?? "", /Oscillation detected/);
  });

  it("injects STRATEGY RESET on 2 identical test failures and aborts on 3", async () => {
    const { repo, storeHome } = await setupEnvAndRepo();

    const manifest = await runOrchestrator(
      baseConfig(repo, { maxRounds: 5 }),
      {
        reviewer: createMockReviewer("repeat-fail"),
        implementer: createMockImplementer("repeat-fail"),
        log: () => {},
        runId: "test-repeat-fail-run",
      },
    );

    assert.equal(manifest.status, "stalled");
    assert.equal(manifest.rounds.length, 4); // Round 0 + 3 failing rounds
    assert.match(
      manifest.stopReason ?? "",
      /3 consecutive rounds with identical test failure/,
    );

    const r2Prompt = await fs.readFile(
      path.join(storeHome, "runs", "test-repeat-fail-run", "round-02-review-prompt.txt"),
      "utf8",
    );
    assert.match(r2Prompt, /STRATEGY RESET REQUIRED/);
  });

  it("tracks bestSnapshot and auto-rolls back regression to last passing round", async () => {
    const { repo, storeHome } = await setupEnvAndRepo();

    const manifest = await runOrchestrator(
      baseConfig(repo, { maxRounds: 4, autoRollbackOnRegression: true }),
      {
        reviewer: createMockReviewer("regression"),
        implementer: createMockImplementer("regression"),
        log: () => {},
        runId: "test-regression-run",
      },
    );

    assert.equal(manifest.status, "approved");
    assert.equal(manifest.rounds.length, 4); // Round 0..3
    assert.equal(manifest.rounds[1]?.testResult?.passed, true);
    assert.equal(manifest.rounds[2]?.testResult?.passed, false);
    assert.equal(manifest.rounds[2]?.rolledBackRegressionToRound, 1);
    assert.equal(manifest.rounds[3]?.testResult?.passed, true);
    assert.equal(manifest.bestSnapshot?.round, 3);

    const r2Prompt = await fs.readFile(
      path.join(storeHome, "runs", "test-regression-run", "round-02-review-prompt.txt"),
      "utf8",
    );
    assert.match(r2Prompt, /Regression Auto-Rollback Notice/);

    const appContent = await fs.readFile(path.join(repo, "app.txt"), "utf8");
    assert.equal(appContent, "fixed-clean\n");
  });
});
