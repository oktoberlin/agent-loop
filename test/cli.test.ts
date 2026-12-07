import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  createMockImplementer,
  createMockReviewer,
} from "../src/adapters/mock-adapters.ts";
import { main } from "../src/cli.ts";
import { loadLayeredConfig, saveConfigFile } from "../src/config.ts";
import { formatRunInspection } from "../src/inspect.ts";
import { runOrchestrator } from "../src/orchestrator.ts";
import { runProc } from "../src/proc.ts";
import { listRuns } from "../src/store.ts";

const tempDirs: string[] = [];
const originalHome = process.env.AGENT_LOOP_HOME;
const originalCwd = process.cwd();

async function makeTempRepo(): Promise<{ repo: string; home: string }> {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "agent-loop-cli-repo-"));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "agent-loop-cli-home-"));
  tempDirs.push(repo, home);
  process.env.AGENT_LOOP_HOME = home;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  await runProc("git", ["init"], { cwd: repo, env });
  await fs.writeFile(path.join(repo, "README.md"), "base\n", "utf8");
  await runProc("git", ["add", "README.md"], { cwd: repo, env });
  await runProc("git", ["commit", "-m", "init"], { cwd: repo, env });
  return { repo, home };
}

afterEach(async () => {
  process.chdir(originalCwd);
  if (originalHome === undefined) {
    delete process.env.AGENT_LOOP_HOME;
  } else {
    process.env.AGENT_LOOP_HOME = originalHome;
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true });
  }
});

describe("config layering, shorthand CLI, demo, inspect & pause", () => {
  it("merges global < project < explicit config precedence", async () => {
    const { repo, home } = await makeTempRepo();
    await saveConfigFile(path.join(home, "config.json"), {
      reviewer: "claude",
      implementer: "grok",
      maxRounds: 4,
      testCmd: "npm test",
    });
    await saveConfigFile(path.join(repo, "agent-loop.json"), {
      reviewer: "codex",
      maxRounds: 3,
    });
    const explicitPath = path.join(repo, "custom.json");
    await saveConfigFile(explicitPath, {
      maxRounds: 7,
      implementerModel: "grok-4.7",
    });

    const merged = await loadLayeredConfig(repo, explicitPath);
    assert.equal(merged.reviewer, "codex");
    assert.equal(merged.implementer, "grok");
    assert.equal(merged.testCmd, "npm test");
    assert.equal(merged.maxRounds, 7);
    assert.equal(merged.implementerModel, "grok-4.7");
  });

  it("supports shorthand `agent-loop <goal>` and `agent-loop inspect latest`", async () => {
    const { repo } = await makeTempRepo();
    process.chdir(repo);

    const code = await main([
      "Create app.txt containing fixed",
      "--reviewer",
      "mock",
      "--implementer",
      "mock",
      "--max-rounds",
      "3",
    ]);
    assert.equal(code, 0);

    const appText = await fs.readFile(path.join(repo, "app.txt"), "utf8");
    assert.equal(appText, "fixed\n");

    const runs = await listRuns();
    assert.equal(runs.length, 1);
    const inspection = formatRunInspection(runs[0]!);
    assert.match(inspection, /Round 0 \(Plan\)/);
    assert.match(inspection, /Round 1/);
    assert.match(inspection, /Round 2/);

    const inspectExit = await main(["inspect", "latest"]);
    assert.equal(inspectExit, 0);
  });

  it("runs `agent-loop demo` cleanly and exits 0", async () => {
    const exitCode = await main(["demo"]);
    assert.equal(exitCode, 0);
  });

  it("pauses before implementation rounds when pauseBetweenRounds is enabled", async () => {
    const { repo } = await makeTempRepo();

    const declinedPrompts: number[] = [];
    const stopped = await runOrchestrator(
      {
        repo,
        goal: "Test pause stop",
        reviewer: "mock",
        implementer: "mock",
        maxRounds: 3,
        maxImplementerTurns: 5,
        timeoutMin: 5,
        maxDiffBytes: 40_000,
        keepReviewerSession: false,
        allowDirty: false,
        noBranch: false,
        verbose: false,
        pauseBetweenRounds: true,
      },
      {
        reviewer: createMockReviewer("default"),
        implementer: createMockImplementer("default"),
        log: () => {},
        runId: "test-pause-stop",
        confirmNextRound: async (info) => {
          declinedPrompts.push(info.round);
          return false;
        },
      },
    );

    assert.equal(stopped.status, "blocked");
    assert.match(stopped.stopReason ?? "", /Paused and stopped by user/);
    assert.deepEqual(declinedPrompts, [1]);

    const { repo: repo2 } = await makeTempRepo();
    const approvedPrompts: number[] = [];
    const resumed = await runOrchestrator(
      {
        repo: repo2,
        goal: "Test pause proceed",
        reviewer: "mock",
        implementer: "mock",
        maxRounds: 3,
        maxImplementerTurns: 5,
        timeoutMin: 5,
        maxDiffBytes: 40_000,
        keepReviewerSession: false,
        allowDirty: false,
        noBranch: false,
        verbose: false,
        pauseBetweenRounds: true,
      },
      {
        reviewer: createMockReviewer("default"),
        implementer: createMockImplementer("default"),
        log: () => {},
        runId: "test-pause-go",
        confirmNextRound: async (info) => {
          approvedPrompts.push(info.round);
          return true;
        },
      },
    );

    assert.equal(resumed.status, "approved");
    assert.deepEqual(approvedPrompts, [1, 2]);
  });

  it("resumes a max_rounds_reached run via `agent-loop resume latest` with hint", async () => {
    const { repo } = await makeTempRepo();
    process.chdir(repo);

    // Run 1 stops after Round 1 with maxRounds=1
    const firstExit = await main([
      "Create app.txt containing fixed",
      "--reviewer",
      "mock",
      "--implementer",
      "mock",
      "--max-rounds",
      "1",
    ]);
    assert.equal(firstExit, 2);

    const runsBefore = await listRuns();
    assert.equal(runsBefore.length, 1);
    assert.equal(runsBefore[0]?.status, "max_rounds_reached");
    assert.equal(runsBefore[0]?.rounds.length, 2); // Round 0 + Round 1

    const resumeExit = await main([
      "resume",
      "latest",
      "--extra-rounds",
      "2",
      "--hint",
      "Apply final fix now",
    ]);
    assert.equal(resumeExit, 0);

    const runsAfter = await listRuns();
    assert.equal(runsAfter[0]?.status, "approved");
    assert.equal(runsAfter[0]?.rounds.length, 3); // Round 0 + Round 1 + Round 2
    assert.match(runsAfter[0]?.rounds[2]?.promptSent ?? "", /Apply final fix now/);
  });
});
