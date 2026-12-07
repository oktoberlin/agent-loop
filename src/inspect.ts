import { parseArgs } from "node:util";
import { listRuns, loadManifest } from "./store.ts";
import type { RunManifest } from "./types.ts";
import { badge, c, formatDuration, verdictBadge } from "./ui.ts";

function truncateBlock(text: string, maxChars = 280): string {
  const clean = text.trim().replace(/\s+/g, " ");
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, maxChars - 3) + "...";
}

/**
 * Formats a detailed round-by-round inspection report for a recorded run.
 */
export function formatRunInspection(
  manifest: RunManifest,
  roundFilter?: number,
): string {
  const rule = c.dim("─".repeat(68));
  const lines: string[] = [
    rule,
    `${c.bold(c.cyan("Run Inspection"))} ${c.bold(manifest.runId)}`,
    `${c.dim("Status:")}      ${manifest.status.toUpperCase()}${manifest.stopReason ? ` — ${manifest.stopReason}` : ""}`,
    `${c.dim("Pair:")}        ${manifest.config.reviewer} (Reviewer) ⇄ ${manifest.config.implementer} (Implementer)`,
    `${c.dim("Repo:")}        ${manifest.repoRoot} (${manifest.workingBranch ?? manifest.originalBranch})`,
    `${c.dim("Goal:")}        ${manifest.config.goal}`,
    `${c.dim("Base Ref:")}    ${manifest.baseSnapshot.refName}`,
    ...(manifest.bestSnapshot
      ? [
          `${c.dim("Best Ref:")}    ${manifest.bestSnapshot.refName} (round ${manifest.bestSnapshot.round}, ${manifest.bestSnapshot.reason})`,
        ]
      : []),
    rule,
  ];

  const roundsToShow =
    roundFilter !== undefined
      ? manifest.rounds.filter((r) => r.round === roundFilter)
      : manifest.rounds;

  if (roundsToShow.length === 0) {
    lines.push(`No matching round found (filter=${String(roundFilter)}).`);
    return lines.join("\n");
  }

  for (const r of roundsToShow) {
    const title = r.round === 0 ? "Round 0 (Plan)" : `Round ${r.round}`;
    lines.push("");
    lines.push(
      `${c.bold(title)}  ${verdictBadge(r.review.decision.verdict)}${r.review.overriddenByTestGate ? ` ${badge("TEST GATE OVERRIDE", "error")}` : ""}`,
    );

    if (r.round > 0) {
      lines.push(
        `  ${c.dim("Prompt sent:")}  ${truncateBlock(r.promptSent)}`,
      );
    }

    if (r.implementer) {
      lines.push(
        `  ${c.dim("Implementer:")}  exit=${r.implementer.exitCode} (${formatDuration(r.implementer.durationMs)}) — ${truncateBlock(r.implementer.summary)}`,
      );
    }

    if (r.testResult) {
      const testBadge = r.testResult.passed
        ? badge("TESTS PASS", "success")
        : badge("TESTS FAIL", "error");
      lines.push(
        `  ${c.dim("Verification:")} ${testBadge} ${c.dim(`(${r.testResult.command}, ${formatDuration(r.testResult.durationMs)})`)}`,
      );
    }

    if (r.diffSummary) {
      const diffText = r.diffSummary.isEmpty
        ? "no file changes"
        : `${r.diffSummary.changedFiles.length} file(s): ${r.diffSummary.changedFiles.join(", ")} (${r.diffSummary.totalBytes} bytes${r.diffSummary.truncated ? ", truncated" : ""})`;
      lines.push(`  ${c.dim("Diff:")}         ${diffText}`);
    }

    if (r.snapshot) {
      lines.push(`  ${c.dim("Snapshot:")}     ${r.snapshot.refName}`);
    }
    if (r.rolledBackRegressionToRound !== undefined) {
      lines.push(
        `  ${c.dim("Rollback:")}     ${badge("REGRESSION ROLLBACK", "warn")} Restored working tree to Round ${r.rolledBackRegressionToRound}`,
      );
    }

    lines.push(
      `  ${c.dim("Review:")}       ${r.review.decision.summary} ${c.dim(`(${formatDuration(r.review.durationMs)})`)}`,
    );

    if (r.review.decision.findings.length > 0) {
      for (const f of r.review.decision.findings) {
        lines.push(`    - ${c.yellow(`[${f.severity}]`)} ${f.file}: ${f.issue}`);
      }
    }

    if (r.round === 0 && r.review.decision.next_prompt) {
      lines.push(
        `  ${c.dim("Initial plan:")} ${truncateBlock(r.review.decision.next_prompt)}`,
      );
    }
  }

  lines.push("");
  lines.push(rule);
  return lines.join("\n");
}

export async function handleInspect(args: string[]): Promise<number> {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      round: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (parsed.values.help) {
    process.stdout.write("Usage: agent-loop inspect [<run-id>|latest] [--round <n>]\n");
    return 0;
  }

  let runId = parsed.positionals[0];
  let manifest: RunManifest;

  if (!runId || runId === "latest") {
    const runs = await listRuns();
    if (runs.length === 0) {
      throw new Error("No recorded runs found to inspect.");
    }
    manifest = runs[0]!;
  } else {
    manifest = await loadManifest(runId);
  }

  let roundFilter: number | undefined;
  if (parsed.values.round !== undefined) {
    roundFilter = Number(parsed.values.round);
    if (!Number.isInteger(roundFilter) || roundFilter < 0) {
      throw new Error(`--round must be a non-negative integer (got "${parsed.values.round}").`);
    }
  }

  process.stdout.write(formatRunInspection(manifest, roundFilter) + "\n");
  return 0;
}
