import crypto from "node:crypto";
import path from "node:path";
import {
  createWorkingBranch,
  ensureGitRepo,
  getBoundedDiff,
  getRepoOverview,
  restoreSnapshot,
  snapshotWorkingTree,
} from "./git.ts";
import { runProc, runShellCommand, tailLines } from "./proc.ts";
import { buildInitialPlanPrompt, buildReviewPrompt } from "./prompts.ts";
import {
  createRunDir,
  generateRunId,
  getRunsDir,
  loadManifest,
  saveManifest,
  writeRoundArtifact,
} from "./store.ts";
import type {
  GitSnapshot,
  ImplementerAdapter,
  OrchestratorEvent,
  ReviewDecision,
  ReviewerAdapter,
  ReviewerProvider,
  ImplementerProvider,
  RoundRecord,
  RunConfig,
  RunManifest,
  TestRunResult,
} from "./types.ts";
import { assertSafeRunId } from "./validate.ts";

export interface OrchestratorDeps {
  reviewer: ReviewerAdapter;
  implementer: ImplementerAdapter;
  log?: (line: string) => void;
  onEvent?: (event: OrchestratorEvent) => void;
  confirmNextRound?: (info: {
    round: number;
    nextPrompt: string;
    decision: ReviewDecision;
  }) => Promise<boolean>;
  runId?: string;
}

export interface ResumeOptions {
  runId: string;
  extraRounds: number;
  fromRound?: number;
  hint?: string;
  autoRollbackOnRegression?: boolean;
  pauseBetweenRounds?: boolean;
  verbose?: boolean;
  testCmd?: string;
  reviewer?: ReviewerProvider;
  reviewerModel?: string;
  implementer?: ImplementerProvider;
  implementerModel?: string;
  mockScenario?: string;
}

interface LoopRuntimeState {
  startRound: number;
  initialPrompt: string;
  pendingDecision: ReviewDecision;
  prevSnapshot: GitSnapshot;
  seenTreeHashes: Map<string, number>;
  lastPassingSnapshot?: { round: number; snapshot: GitSnapshot };
  hasPassingTestBest: boolean;
  bestFindingCount: number;
}

function padRound(n: number): string {
  return String(n).padStart(2, "0");
}

function countSevereFindings(decision: ReviewDecision): number {
  return decision.findings.filter(
    (f) => f.severity === "critical" || f.severity === "major",
  ).length;
}

/**
 * Produces a normalized fingerprint for failing test output by stripping ANSI codes,
 * timestamps, durations, hex addresses, and temporary directory paths.
 */
export function fingerprintTestFailure(result: TestRunResult): string {
  const normalized = result.outputTail
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<TS>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, "<DUR>")
    .replace(/0x[0-9a-fA-F]+/g, "<HEX>")
    .replace(/\/(?:private\/)?tmp\/[^\s:)'"]+/g, "<TMP>")
    .replace(/\/var\/folders\/[^\s:)'"]+/g, "<TMP>")
    .replace(/\s+/g, " ")
    .trim();

  return crypto
    .createHash("sha256")
    .update(`${result.exitCode}:${normalized}`)
    .digest("hex")
    .slice(0, 16);
}

async function executeRoundsLoop(
  manifest: RunManifest,
  runDir: string,
  repoRoot: string,
  deps: OrchestratorDeps,
  state: LoopRuntimeState,
): Promise<RunManifest> {
  const config = manifest.config;
  const emit = deps.onEvent ?? (() => {});
  const log = deps.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const timeoutMs = config.timeoutMin * 60 * 1000;
  const streamLog = config.verbose
    ? (chunk: string) => {
        for (const line of chunk.split(/\r?\n/)) {
          if (line.trim()) log(`  | ${line}`);
        }
      }
    : undefined;

  let currentPrompt = state.initialPrompt;
  let pendingDecision = state.pendingDecision;
  let prevSnapshot = state.prevSnapshot;
  const seenTreeHashes = state.seenTreeHashes;
  let lastPassingSnapshot = state.lastPassingSnapshot;
  let hasPassingTestBest = state.hasPassingTestBest;
  let bestFindingCount = state.bestFindingCount;

  let consecutiveEmptyRounds = 0;
  let lastTestFailureHash: string | undefined;
  let consecutiveIdenticalTestFailures = 0;

  for (let round = state.startRound; round <= config.maxRounds; round++) {
    if (config.pauseBetweenRounds && deps.confirmNextRound) {
      const proceed = await deps.confirmNextRound({
        round,
        nextPrompt: currentPrompt,
        decision: pendingDecision,
      });
      if (!proceed) {
        manifest.status = "blocked";
        manifest.stopReason = "Paused and stopped by user.";
        break;
      }
    }

    const rp = padRound(round);
    log(
      `[round ${round}/${config.maxRounds}] Implementing via ${deps.implementer.provider}...`,
    );
    emit({
      type: "step_start",
      round,
      maxRounds: config.maxRounds,
      step: "implement",
      provider: deps.implementer.provider,
      model: config.implementerModel,
      label: `[Round ${round}/${config.maxRounds}] Implementing via ${deps.implementer.provider}${config.implementerModel ? ` (${config.implementerModel})` : ""}...`,
    });
    await writeRoundArtifact(
      runDir,
      `round-${rp}-implementer-prompt.txt`,
      currentPrompt,
    );

    const implResp = await deps.implementer.implement({
      repoPath: repoRoot,
      prompt: currentPrompt,
      timeoutMs,
      maxTurns: config.maxImplementerTurns,
      sessionId: manifest.implementerSessionId,
      round,
      onLog: streamLog,
    });
    if (implResp.sessionId) {
      manifest.implementerSessionId = implResp.sessionId;
    }
    await writeRoundArtifact(
      runDir,
      `round-${rp}-implementer.log`,
      implResp.rawOutput || implResp.summary,
    );
    emit({
      type: "step_end",
      round,
      step: "implement",
      ok: implResp.exitCode === 0,
      durationMs: implResp.durationMs,
      summary: `Implementer (${deps.implementer.provider}) finished`,
    });
    log(
      `[round ${round}] Implementer finished in ${(implResp.durationMs / 1000).toFixed(1)}s (exit ${implResp.exitCode}).`,
    );

    let testResult: TestRunResult | undefined;
    if (config.testCmd) {
      log(`[round ${round}] Running test command: ${config.testCmd}`);
      emit({
        type: "step_start",
        round,
        maxRounds: config.maxRounds,
        step: "test",
        label: `[Round ${round}/${config.maxRounds}] Running verification: ${config.testCmd}`,
      });
      const testProc = await runShellCommand(config.testCmd, {
        cwd: repoRoot,
        timeoutMs,
      });
      const combined = [testProc.stdout, testProc.stderr]
        .filter(Boolean)
        .join("\n");
      const outputTail = tailLines(combined, 120);
      testResult = {
        command: config.testCmd,
        exitCode: testProc.exitCode,
        passed: !testProc.timedOut && testProc.exitCode === 0,
        outputTail,
        durationMs: testProc.durationMs,
      };
      await writeRoundArtifact(
        runDir,
        `round-${rp}-test.log`,
        `Command: ${config.testCmd}\nExit: ${testProc.exitCode} (timedOut=${testProc.timedOut})\n\n${combined}`,
      );
      emit({
        type: "step_end",
        round,
        step: "test",
        ok: testResult.passed,
        durationMs: testResult.durationMs,
        summary: `Tests ${testResult.passed ? "PASSED" : "FAILED"} (exit ${testResult.exitCode})`,
      });
      log(
        `[round ${round}] Tests ${testResult.passed ? "PASSED" : "FAILED"} (exit ${testResult.exitCode}).`,
      );

      if (testResult.passed) {
        lastTestFailureHash = undefined;
        consecutiveIdenticalTestFailures = 0;
      } else {
        const failureFp = fingerprintTestFailure(testResult);
        if (failureFp === lastTestFailureHash) {
          consecutiveIdenticalTestFailures += 1;
        } else {
          lastTestFailureHash = failureFp;
          consecutiveIdenticalTestFailures = 1;
        }
      }
    }

    const snapshot = await snapshotWorkingTree(
      repoRoot,
      `refs/agent-loop/${manifest.runId}/round-${round}`,
      `agent-loop ${manifest.runId} round ${round} snapshot`,
      prevSnapshot.commitHash,
    );

    const roundDeltaDiff = await getBoundedDiff(
      repoRoot,
      prevSnapshot.treeHash,
      snapshot.treeHash,
      config.maxDiffBytes,
    );
    const cumulativeDiff = await getBoundedDiff(
      repoRoot,
      manifest.baseSnapshot.treeHash,
      snapshot.treeHash,
      config.maxDiffBytes,
    );
    await writeRoundArtifact(
      runDir,
      `round-${rp}.diff`,
      roundDeltaDiff.isEmpty
        ? "(no changes in this round)\n"
        : `${roundDeltaDiff.stat}\n\n${roundDeltaDiff.diff}\n`,
    );

    if (roundDeltaDiff.isEmpty) {
      consecutiveEmptyRounds += 1;
    } else {
      consecutiveEmptyRounds = 0;
    }

    // Oscillation check: non-empty edit returning to an earlier round's exact git tree
    let oscillatedToRound: number | undefined;
    if (!roundDeltaDiff.isEmpty) {
      const priorRound = seenTreeHashes.get(snapshot.treeHash);
      if (priorRound !== undefined && priorRound < round - 1) {
        oscillatedToRound = priorRound;
      } else if (priorRound === undefined) {
        seenTreeHashes.set(snapshot.treeHash, round);
      }
    }

    // Optional auto-rollback on regression (after snapshot & diffs were captured)
    let rolledBackToRound: number | undefined;
    if (
      config.autoRollbackOnRegression &&
      lastPassingSnapshot &&
      testResult &&
      !testResult.passed
    ) {
      await restoreSnapshot(repoRoot, lastPassingSnapshot.snapshot.refName);
      rolledBackToRound = lastPassingSnapshot.round;
      log(
        `[round ${round}] Tests regressed; auto-rolled back working tree to Round ${rolledBackToRound} (${lastPassingSnapshot.snapshot.refName}).`,
      );
    }

    const reviewPrompt = buildReviewPrompt({
      goal: config.goal,
      round,
      maxRounds: config.maxRounds,
      implementerSummary: implResp.summary,
      testResult,
      cumulativeDiff,
      roundDeltaDiff,
      consecutiveEmptyRounds,
      consecutiveIdenticalTestFailures,
      rolledBackToRound,
    });
    await writeRoundArtifact(
      runDir,
      `round-${rp}-review-prompt.txt`,
      reviewPrompt,
    );

    log(`[round ${round}] Reviewing via ${deps.reviewer.provider}...`);
    emit({
      type: "step_start",
      round,
      maxRounds: config.maxRounds,
      step: "review",
      provider: deps.reviewer.provider,
      model: config.reviewerModel,
      label: `[Round ${round}/${config.maxRounds}] Reviewing via ${deps.reviewer.provider}${config.reviewerModel ? ` (${config.reviewerModel})` : ""}...`,
    });
    const reviewResp = await deps.reviewer.review({
      repoPath: repoRoot,
      prompt: reviewPrompt,
      timeoutMs,
      sessionId: config.keepReviewerSession
        ? manifest.reviewerSessionId
        : undefined,
      round,
      onLog: streamLog,
    });
    emit({
      type: "step_end",
      round,
      step: "review",
      ok: true,
      durationMs: reviewResp.durationMs,
      summary: `Review completed via ${deps.reviewer.provider}`,
    });
    if (config.keepReviewerSession && reviewResp.sessionId) {
      manifest.reviewerSessionId = reviewResp.sessionId;
    }

    let finalDecision: ReviewDecision = reviewResp.decision;
    let overriddenByTestGate = false;

    if (
      finalDecision.verdict === "APPROVED" &&
      testResult &&
      !testResult.passed
    ) {
      overriddenByTestGate = true;
      finalDecision = {
        verdict: "CHANGES_REQUESTED",
        summary: `Reviewer approved, but test gate failed (${testResult.command}, exit ${testResult.exitCode}).`,
        findings: [
          ...finalDecision.findings,
          {
            severity: "critical",
            file: "(tests)",
            issue: `Verification command "${testResult.command}" failed with exit code ${testResult.exitCode}.`,
          },
        ],
        next_prompt: [
          `The automated verification command \`${testResult.command}\` failed with exit code ${testResult.exitCode}.`,
          "Fix the code or tests so the command exits with 0.",
          "",
          "Recent test output:",
          "```",
          testResult.outputTail || "(no output)",
          "```",
        ].join("\n"),
      };
    }

    await writeRoundArtifact(
      runDir,
      `round-${rp}-review.json`,
      JSON.stringify(finalDecision, null, 2) + "\n",
    );

    // Update bestSnapshot & lastPassingSnapshot tracking
    if (testResult?.passed) {
      lastPassingSnapshot = { round, snapshot };
      hasPassingTestBest = true;
      bestFindingCount = countSevereFindings(finalDecision);
      manifest.bestSnapshot = {
        round,
        ...snapshot,
        reason: "Tests passed",
      };
    } else if (!testResult && !hasPassingTestBest && !roundDeltaDiff.isEmpty) {
      const severe = countSevereFindings(finalDecision);
      if (finalDecision.verdict === "APPROVED" || severe <= bestFindingCount) {
        bestFindingCount = severe;
        manifest.bestSnapshot = {
          round,
          ...snapshot,
          reason:
            finalDecision.verdict === "APPROVED"
              ? "Reviewer approved"
              : `${severe} severe finding(s)`,
        };
      }
    }

    const roundRecord: RoundRecord = {
      round,
      promptSent: currentPrompt,
      implementer: {
        summary: implResp.summary,
        exitCode: implResp.exitCode,
        durationMs: implResp.durationMs,
        sessionId: implResp.sessionId,
      },
      testResult,
      snapshot,
      rolledBackRegressionToRound: rolledBackToRound,
      diffSummary: {
        isEmpty: roundDeltaDiff.isEmpty,
        totalBytes: roundDeltaDiff.totalBytes,
        truncated: roundDeltaDiff.truncated,
        changedFiles: roundDeltaDiff.changedFiles,
      },
      review: {
        decision: finalDecision,
        overriddenByTestGate: overriddenByTestGate || undefined,
        durationMs: reviewResp.durationMs,
        sessionId: reviewResp.sessionId,
      },
    };
    manifest.rounds.push(roundRecord);
    manifest.updatedAt = new Date().toISOString();
    await saveManifest(runDir, manifest);

    emit({
      type: "round_summary",
      round,
      maxRounds: config.maxRounds,
      decision: finalDecision,
      overriddenByTestGate: overriddenByTestGate || undefined,
      changedFiles: roundDeltaDiff.changedFiles,
      testPassed: testResult?.passed,
    });
    log(
      `[round ${round}] Verdict: ${finalDecision.verdict}${overriddenByTestGate ? " (overridden by test gate)" : ""} — ${finalDecision.summary}`,
    );

    prevSnapshot =
      rolledBackToRound !== undefined && lastPassingSnapshot
        ? lastPassingSnapshot.snapshot
        : snapshot;
    pendingDecision = finalDecision;

    if (finalDecision.verdict === "APPROVED") {
      manifest.status = "approved";
      manifest.stopReason = "Reviewer approved and verification passed.";
      break;
    }

    if (finalDecision.verdict === "BLOCKED") {
      manifest.status = "blocked";
      manifest.stopReason = finalDecision.summary;
      break;
    }

    if (oscillatedToRound !== undefined) {
      manifest.status = "stalled";
      manifest.stopReason = `Oscillation detected: Round ${round} returned to the exact repository tree from Round ${oscillatedToRound}.`;
      break;
    }

    if (consecutiveIdenticalTestFailures >= 3) {
      manifest.status = "stalled";
      manifest.stopReason =
        "Aborted after 3 consecutive rounds with identical test failure output.";
      break;
    }

    if (consecutiveEmptyRounds >= 2) {
      manifest.status = "stalled";
      manifest.stopReason =
        "Aborted after 2 consecutive rounds with no repository changes.";
      break;
    }

    if (round === config.maxRounds) {
      manifest.status = "max_rounds_reached";
      manifest.stopReason = `Reached max rounds limit (${config.maxRounds}).`;
      break;
    }

    currentPrompt = finalDecision.next_prompt.trim();
    if (!currentPrompt) {
      manifest.status = "stalled";
      manifest.stopReason = `Reviewer requested changes on round ${round} without providing next_prompt.`;
      break;
    }
  }

  manifest.updatedAt = new Date().toISOString();
  await saveManifest(runDir, manifest);
  return manifest;
}

/**
 * Executes the full Reviewer <-> Implementer loop with git checkpoints and test gating.
 */
export async function runOrchestrator(
  config: RunConfig,
  deps: OrchestratorDeps,
): Promise<RunManifest> {
  const emit = deps.onEvent ?? (() => {});
  const log = deps.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const runId = deps.runId ?? generateRunId();
  const runDir = await createRunDir(runId);
  const timeoutMs = config.timeoutMin * 60 * 1000;

  const repoInfo = await ensureGitRepo(config.repo, config.allowDirty);
  const workingBranch = config.noBranch ? undefined : `agent-loop/${runId}`;

  if (workingBranch) {
    await createWorkingBranch(repoInfo.root, workingBranch);
    log(`[init] Created working branch: ${workingBranch}`);
  }

  const baseSnapshot = await snapshotWorkingTree(
    repoInfo.root,
    `refs/agent-loop/${runId}/base`,
    `agent-loop ${runId} base snapshot`,
  );

  const nowIso = new Date().toISOString();
  const manifest: RunManifest = {
    runId,
    createdAt: nowIso,
    updatedAt: nowIso,
    status: "running",
    repoRoot: repoInfo.root,
    originalBranch: repoInfo.currentBranch,
    workingBranch,
    baseSnapshot,
    config,
    rounds: [],
  };
  await saveManifest(runDir, manifest);
  emit({
    type: "run_start",
    runId,
    repoRoot: repoInfo.root,
    workingBranch,
    baseRef: baseSnapshot.refName,
    config,
  });
  log(`[init] Run ID: ${runId} | Repo: ${repoInfo.root}`);
  log(`[init] Base snapshot: ${baseSnapshot.refName}`);

  const streamLog = config.verbose
    ? (chunk: string) => {
        for (const line of chunk.split(/\r?\n/)) {
          if (line.trim()) log(`  | ${line}`);
        }
      }
    : undefined;

  try {
    // Round 0: Initial Plan from Reviewer
    log(`[round 0] Planning via ${deps.reviewer.provider}...`);
    emit({
      type: "step_start",
      round: 0,
      maxRounds: config.maxRounds,
      step: "plan",
      provider: deps.reviewer.provider,
      model: config.reviewerModel,
      label: `[Round 0] Planning via ${deps.reviewer.provider}${config.reviewerModel ? ` (${config.reviewerModel})` : ""}...`,
    });
    const repoOverview = await getRepoOverview(repoInfo.root);
    const planPrompt = buildInitialPlanPrompt({
      goal: config.goal,
      repoOverview,
      testCmd: config.testCmd,
    });
    await writeRoundArtifact(runDir, "round-00-prompt.txt", planPrompt);

    const planResp = await deps.reviewer.review({
      repoPath: repoInfo.root,
      prompt: planPrompt,
      timeoutMs,
      round: 0,
      onLog: streamLog,
    });
    emit({
      type: "step_end",
      round: 0,
      step: "plan",
      ok: planResp.decision.verdict !== "BLOCKED",
      durationMs: planResp.durationMs,
      summary: `Plan ready via ${deps.reviewer.provider}`,
    });

    if (config.keepReviewerSession && planResp.sessionId) {
      manifest.reviewerSessionId = planResp.sessionId;
    }

    await writeRoundArtifact(
      runDir,
      "round-00-plan.json",
      JSON.stringify(planResp.decision, null, 2) + "\n",
    );

    const round0: RoundRecord = {
      round: 0,
      promptSent: planPrompt,
      review: {
        decision: planResp.decision,
        durationMs: planResp.durationMs,
        sessionId: planResp.sessionId,
      },
    };
    manifest.rounds.push(round0);
    manifest.updatedAt = new Date().toISOString();
    await saveManifest(runDir, manifest);

    emit({
      type: "round_summary",
      round: 0,
      maxRounds: config.maxRounds,
      decision: planResp.decision,
    });
    log(
      `[round 0] Verdict: ${planResp.decision.verdict} — ${planResp.decision.summary}`,
    );

    if (planResp.decision.verdict === "BLOCKED") {
      manifest.status = "blocked";
      manifest.stopReason = planResp.decision.summary;
      manifest.updatedAt = new Date().toISOString();
      await saveManifest(runDir, manifest);
      return manifest;
    }

    if (
      planResp.decision.verdict === "APPROVED" &&
      !planResp.decision.next_prompt.trim()
    ) {
      manifest.status = "approved";
      manifest.stopReason =
        "Reviewer approved at planning stage with no edits required.";
      manifest.updatedAt = new Date().toISOString();
      await saveManifest(runDir, manifest);
      return manifest;
    }

    const initialPrompt = planResp.decision.next_prompt.trim();
    if (!initialPrompt) {
      manifest.status = "failed";
      manifest.stopReason = "Round 0 planner returned an empty next_prompt.";
      manifest.updatedAt = new Date().toISOString();
      await saveManifest(runDir, manifest);
      return manifest;
    }

    const seenTreeHashes = new Map<string, number>([
      [baseSnapshot.treeHash, 0],
    ]);

    return await executeRoundsLoop(manifest, runDir, repoInfo.root, deps, {
      startRound: 1,
      initialPrompt,
      pendingDecision: planResp.decision,
      prevSnapshot: baseSnapshot,
      seenTreeHashes,
      hasPassingTestBest: false,
      bestFindingCount: Number.POSITIVE_INFINITY,
    });
  } catch (err) {
    manifest.status = "failed";
    manifest.stopReason = err instanceof Error ? err.message : String(err);
    manifest.updatedAt = new Date().toISOString();
    await saveManifest(runDir, manifest);
    throw err;
  }
}

/**
 * Resumes an existing stalled, blocked, or max_rounds_reached run from its
 * last checkpoint (or a specific --from-round) with additional rounds and an optional hint.
 */
export async function resumeOrchestrator(
  opts: ResumeOptions,
  deps: OrchestratorDeps,
): Promise<RunManifest> {
  const safeId = assertSafeRunId(opts.runId);
  const manifest = await loadManifest(safeId);
  const runDir = path.join(getRunsDir(), safeId);
  const emit = deps.onEvent ?? (() => {});
  const log = deps.log ?? ((line: string) => process.stdout.write(`${line}\n`));

  const repoInfo = await ensureGitRepo(manifest.repoRoot, true);
  if (
    manifest.workingBranch &&
    repoInfo.currentBranch !== manifest.workingBranch
  ) {
    const chk = await runProc("git", ["checkout", manifest.workingBranch], {
      cwd: repoInfo.root,
    });
    if (chk.exitCode !== 0) {
      log(
        `[resume] Note: staying on branch ${repoInfo.currentBranch} (could not switch to ${manifest.workingBranch}).`,
      );
    }
  }

  const lastRoundNum =
    manifest.rounds[manifest.rounds.length - 1]?.round ?? 0;
  const startRound = lastRoundNum + 1;

  // Apply option overrides for resumed run
  if (opts.testCmd !== undefined) manifest.config.testCmd = opts.testCmd;
  if (opts.autoRollbackOnRegression !== undefined) {
    manifest.config.autoRollbackOnRegression = opts.autoRollbackOnRegression;
  }
  if (opts.pauseBetweenRounds !== undefined) {
    manifest.config.pauseBetweenRounds = opts.pauseBetweenRounds;
  }
  if (opts.verbose !== undefined) manifest.config.verbose = opts.verbose;
  if (opts.reviewer !== undefined) manifest.config.reviewer = opts.reviewer;
  if (opts.reviewerModel !== undefined) {
    manifest.config.reviewerModel = opts.reviewerModel;
  }
  if (opts.implementer !== undefined) {
    manifest.config.implementer = opts.implementer;
  }
  if (opts.implementerModel !== undefined) {
    manifest.config.implementerModel = opts.implementerModel;
  }
  if (opts.mockScenario !== undefined) {
    manifest.config.mockScenario = opts.mockScenario;
  }
  manifest.config.maxRounds = Math.max(
    manifest.config.maxRounds,
    lastRoundNum + opts.extraRounds,
  );
  manifest.status = "running";
  manifest.stopReason = undefined;
  manifest.updatedAt = new Date().toISOString();

  let prevSnapshot = manifest.baseSnapshot;
  if (opts.fromRound !== undefined) {
    const targetRef =
      opts.fromRound === 0
        ? manifest.baseSnapshot.refName
        : `refs/agent-loop/${manifest.runId}/round-${opts.fromRound}`;
    await restoreSnapshot(repoInfo.root, targetRef);
    const matched = manifest.rounds.find((r) => r.round === opts.fromRound);
    prevSnapshot =
      opts.fromRound === 0
        ? manifest.baseSnapshot
        : matched?.snapshot ?? manifest.baseSnapshot;
    log(`[resume] Restored working tree to ${targetRef}.`);
  } else {
    for (let i = manifest.rounds.length - 1; i >= 0; i -= 1) {
      const snap = manifest.rounds[i]?.snapshot;
      if (snap) {
        prevSnapshot = snap;
        break;
      }
    }
  }

  const ceilingRound =
    opts.fromRound !== undefined ? opts.fromRound : lastRoundNum;
  const seenTreeHashes = new Map<string, number>([
    [manifest.baseSnapshot.treeHash, 0],
  ]);
  let lastPassingSnapshot: { round: number; snapshot: GitSnapshot } | undefined;
  let hasPassingTestBest = false;
  let bestFindingCount = Number.POSITIVE_INFINITY;

  for (const r of manifest.rounds) {
    if (r.round > ceilingRound) continue;
    if (r.snapshot && !seenTreeHashes.has(r.snapshot.treeHash)) {
      seenTreeHashes.set(r.snapshot.treeHash, r.round);
    }
    if (r.testResult?.passed && r.snapshot) {
      lastPassingSnapshot = { round: r.round, snapshot: r.snapshot };
      hasPassingTestBest = true;
      bestFindingCount = countSevereFindings(r.review.decision);
    } else if (
      !r.testResult &&
      !hasPassingTestBest &&
      r.snapshot &&
      !r.diffSummary?.isEmpty
    ) {
      const severe = countSevereFindings(r.review.decision);
      if (severe <= bestFindingCount) {
        bestFindingCount = severe;
      }
    }
  }

  const sourceRound =
    opts.fromRound !== undefined
      ? manifest.rounds.find((r) => r.round === opts.fromRound)
      : manifest.rounds[manifest.rounds.length - 1];
  const fallbackDecision: ReviewDecision = sourceRound?.review.decision ?? {
    verdict: "CHANGES_REQUESTED",
    summary: "Resuming stalled/stopped run.",
    findings: [],
    next_prompt: "",
  };

  let basePrompt = fallbackDecision.next_prompt.trim();
  if (!basePrompt) {
    const findingsSummary = fallbackDecision.findings
      .map((f) => `- [${f.severity}] ${f.file}: ${f.issue}`)
      .join("\n");
    basePrompt = [
      `Continue implementing the goal: ${manifest.config.goal}`,
      findingsSummary ? `Remaining findings:\n${findingsSummary}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  const initialPrompt = opts.hint?.trim()
    ? `## Human Guidance / Hint\n${opts.hint.trim()}\n\n${basePrompt}`
    : basePrompt;

  await saveManifest(runDir, manifest);
  emit({
    type: "run_start",
    runId: manifest.runId,
    repoRoot: repoInfo.root,
    workingBranch: manifest.workingBranch,
    baseRef: manifest.baseSnapshot.refName,
    config: manifest.config,
  });
  log(
    `[resume] Resuming ${manifest.runId} from Round ${startRound} (new maxRounds=${manifest.config.maxRounds})`,
  );

  try {
    return await executeRoundsLoop(manifest, runDir, repoInfo.root, deps, {
      startRound,
      initialPrompt,
      pendingDecision: fallbackDecision,
      prevSnapshot,
      seenTreeHashes,
      lastPassingSnapshot,
      hasPassingTestBest,
      bestFindingCount,
    });
  } catch (err) {
    manifest.status = "failed";
    manifest.stopReason = err instanceof Error ? err.message : String(err);
    manifest.updatedAt = new Date().toISOString();
    await saveManifest(runDir, manifest);
    throw err;
  }
}
