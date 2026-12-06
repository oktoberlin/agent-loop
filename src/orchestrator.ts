import {
  createWorkingBranch,
  ensureGitRepo,
  getBoundedDiff,
  getRepoOverview,
  snapshotWorkingTree,
} from "./git.ts";
import { runShellCommand, tailLines } from "./proc.ts";
import { buildInitialPlanPrompt, buildReviewPrompt } from "./prompts.ts";
import {
  createRunDir,
  generateRunId,
  saveManifest,
  writeRoundArtifact,
} from "./store.ts";
import type {
  GitSnapshot,
  ImplementerAdapter,
  OrchestratorEvent,
  ReviewDecision,
  ReviewerAdapter,
  RoundRecord,
  RunConfig,
  RunManifest,
  TestRunResult,
} from "./types.ts";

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

function padRound(n: number): string {
  return String(n).padStart(2, "0");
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
  const workingBranch = config.noBranch
    ? undefined
    : `agent-loop/${runId}`;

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
      manifest.stopReason = "Reviewer approved at planning stage with no edits required.";
      manifest.updatedAt = new Date().toISOString();
      await saveManifest(runDir, manifest);
      return manifest;
    }

    let currentPrompt = planResp.decision.next_prompt.trim();
    if (!currentPrompt) {
      manifest.status = "failed";
      manifest.stopReason = "Round 0 planner returned an empty next_prompt.";
      manifest.updatedAt = new Date().toISOString();
      await saveManifest(runDir, manifest);
      return manifest;
    }

    let prevSnapshot: GitSnapshot = baseSnapshot;
    let consecutiveEmptyRounds = 0;
    let pendingDecision: ReviewDecision = planResp.decision;

    // Rounds 1..maxRounds
    for (let round = 1; round <= config.maxRounds; round++) {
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
        repoPath: repoInfo.root,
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
          cwd: repoInfo.root,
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
      }

      const snapshot = await snapshotWorkingTree(
        repoInfo.root,
        `refs/agent-loop/${runId}/round-${round}`,
        `agent-loop ${runId} round ${round} snapshot`,
        prevSnapshot.commitHash,
      );

      const roundDeltaDiff = await getBoundedDiff(
        repoInfo.root,
        prevSnapshot.treeHash,
        snapshot.treeHash,
        config.maxDiffBytes,
      );
      const cumulativeDiff = await getBoundedDiff(
        repoInfo.root,
        baseSnapshot.treeHash,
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

      const reviewPrompt = buildReviewPrompt({
        goal: config.goal,
        round,
        maxRounds: config.maxRounds,
        implementerSummary: implResp.summary,
        testResult,
        cumulativeDiff,
        roundDeltaDiff,
        consecutiveEmptyRounds,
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
        repoPath: repoInfo.root,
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

      prevSnapshot = snapshot;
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
  } catch (err) {
    manifest.status = "failed";
    manifest.stopReason = err instanceof Error ? err.message : String(err);
    manifest.updatedAt = new Date().toISOString();
    await saveManifest(runDir, manifest);
    throw err;
  }
}
