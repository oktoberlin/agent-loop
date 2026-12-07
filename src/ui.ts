import type {
  OrchestratorEvent,
  ReviewVerdict,
  RunConfig,
  RunManifest,
} from "./types.ts";

export type BadgeTone = "info" | "success" | "warn" | "error" | "accent" | "muted";

export function useColor(): boolean {
  return Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
}

function wrap(code: string, text: string): string {
  return useColor() ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export const c = {
  bold: (s: string) => wrap("1", s),
  dim: (s: string) => wrap("2", s),
  cyan: (s: string) => wrap("36", s),
  green: (s: string) => wrap("32", s),
  yellow: (s: string) => wrap("33", s),
  red: (s: string) => wrap("31", s),
  magenta: (s: string) => wrap("35", s),
  gray: (s: string) => wrap("90", s),
} as const;

export function badge(text: string, tone: BadgeTone): string {
  const label = `[${text}]`;
  switch (tone) {
    case "info":
      return c.cyan(c.bold(label));
    case "success":
      return c.green(c.bold(label));
    case "warn":
      return c.yellow(c.bold(label));
    case "error":
      return c.red(c.bold(label));
    case "accent":
      return c.magenta(c.bold(label));
    case "muted":
      return c.gray(label);
  }
}

export function verdictBadge(verdict: ReviewVerdict): string {
  if (verdict === "APPROVED") return badge("APPROVED", "success");
  if (verdict === "CHANGES_REQUESTED") return badge("CHANGES REQUESTED", "warn");
  return badge("BLOCKED", "error");
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export interface Spinner {
  update(label: string): void;
  succeed(message: string): void;
  fail(message: string): void;
  warn(message: string): void;
  stop(): void;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Creates a zero-dependency terminal spinner with elapsed timer on TTYs,
 * and clean static lines on non-TTY streams.
 */
export function createSpinner(initialLabel: string): Spinner {
  const isTty = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  let label = initialLabel;
  let frameIdx = 0;
  const startedAt = Date.now();
  let stopped = false;

  const renderFrame = () => {
    if (!isTty || stopped) return;
    const elapsed = Math.floor((Date.now() - startedAt) / 1000);
    const frame = c.cyan(SPINNER_FRAMES[frameIdx % SPINNER_FRAMES.length]!);
    frameIdx += 1;
    process.stdout.write(`\r\x1b[2K${frame} ${label} ${c.dim(`${elapsed}s`)}`);
  };

  let timer: NodeJS.Timeout | undefined;
  if (isTty) {
    renderFrame();
    timer = setInterval(renderFrame, 100);
  } else {
    process.stdout.write(`... ${label}\n`);
  }

  const clearLine = () => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    if (isTty) {
      process.stdout.write("\r\x1b[2K");
    }
  };

  return {
    update(nextLabel: string) {
      label = nextLabel;
      if (isTty && !stopped) renderFrame();
    },
    succeed(message: string) {
      if (stopped) return;
      stopped = true;
      clearLine();
      process.stdout.write(`${c.green("✔")} ${message}\n`);
    },
    fail(message: string) {
      if (stopped) return;
      stopped = true;
      clearLine();
      process.stdout.write(`${c.red("✖")} ${message}\n`);
    },
    warn(message: string) {
      if (stopped) return;
      stopped = true;
      clearLine();
      process.stdout.write(`${c.yellow("▲")} ${message}\n`);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearLine();
    },
  };
}

export function renderRunHeader(
  config: RunConfig,
  runId: string,
  branch: string,
): string {
  const reviewerLabel = config.reviewerModel
    ? `${config.reviewer} (${config.reviewerModel})`
    : config.reviewer;
  const implLabel = config.implementerModel
    ? `${config.implementer} (${config.implementerModel})`
    : config.implementer;
  const goalLine =
    config.goal.length > 72 ? `${config.goal.slice(0, 69)}...` : config.goal;

  const rows = [
    `${c.bold(c.cyan("agent-loop"))} ${c.dim(`run ${runId}`)}`,
    `${c.dim("Pair:")}   ${c.bold(reviewerLabel)} ${c.dim("(Reviewer)")} ${c.cyan("⇄")} ${c.bold(implLabel)} ${c.dim("(Implementer)")}`,
    `${c.dim("Repo:")}   ${config.repo} ${c.dim(`(${branch})`)}`,
    `${c.dim("Goal:")}   ${goalLine}`,
    `${c.dim("Budget:")} max ${config.maxRounds} rounds${config.testCmd ? `  ${c.dim("|")}  test: ${c.cyan(config.testCmd)}` : ""}`,
  ];
  const rule = c.dim("─".repeat(68));
  return `\n${rule}\n${rows.join("\n")}\n${rule}`;
}

export function renderRunSummary(m: RunManifest): string {
  const implRounds = m.rounds.filter((r) => r.round > 0).length;
  const lastRound = m.rounds[m.rounds.length - 1];
  const statusTone: BadgeTone =
    m.status === "approved"
      ? "success"
      : m.status === "blocked" || m.status === "failed"
        ? "error"
        : "warn";

  const rule = c.dim("─".repeat(68));
  const lines = [
    "",
    rule,
    `${badge(m.status.toUpperCase(), statusTone)} ${c.bold(m.stopReason ?? "")}`,
    `${c.dim("Run ID:")}       ${m.runId}`,
    `${c.dim("Rounds:")}       ${implRounds} / ${m.config.maxRounds}`,
    `${c.dim("Branch:")}       ${m.workingBranch ?? m.originalBranch}`,
    `${c.dim("Base Ref:")}     ${m.baseSnapshot.refName}`,
  ];
  if (lastRound?.snapshot) {
    lines.push(`${c.dim("Last Ref:")}     ${lastRound.snapshot.refName}`);
  }
  if (m.bestSnapshot) {
    lines.push(
      `${c.dim("Best Ref:")}     ${m.bestSnapshot.refName} ${c.dim(`(round ${m.bestSnapshot.round}, ${m.bestSnapshot.reason})`)}`,
    );
  }
  if (lastRound?.review.decision.findings.length) {
    lines.push(c.bold("Remaining Findings:"));
    for (const f of lastRound.review.decision.findings) {
      lines.push(`  - ${c.yellow(`[${f.severity}]`)} ${f.file}: ${f.issue}`);
    }
  }
  lines.push(`${c.dim("Inspect:")}      agent-loop inspect ${m.runId}`);
  if (m.status !== "approved") {
    lines.push(
      `${c.dim("Resume:")}       agent-loop resume ${m.runId} --extra-rounds 3 --hint "..."`,
    );
  }
  if (m.bestSnapshot && m.bestSnapshot.round > 0 && m.status !== "approved") {
    lines.push(
      `${c.dim("Rollback best:")} agent-loop rollback ${m.runId} --round ${m.bestSnapshot.round}`,
    );
  }
  lines.push(`${c.dim("Rollback:")}     agent-loop rollback ${m.runId} --round base`);
  lines.push(rule);
  return lines.join("\n");
}

/**
 * Creates an OrchestratorEvent handler that renders live spinners and status badges.
 */
export function createCliEventRenderer(verbose: boolean): {
  onEvent: (ev: OrchestratorEvent) => void;
  cleanup: () => void;
} {
  let activeSpinner: Spinner | undefined;

  const stopSpinner = () => {
    if (activeSpinner) {
      activeSpinner.stop();
      activeSpinner = undefined;
    }
  };

  const onEvent = (ev: OrchestratorEvent) => {
    if (ev.type === "run_start") {
      process.stdout.write(
        renderRunHeader(ev.config, ev.runId, ev.workingBranch ?? "(current)") + "\n",
      );
      return;
    }

    if (ev.type === "step_start") {
      stopSpinner();
      if (verbose) {
        process.stdout.write(`${badge(ev.step.toUpperCase(), "info")} ${ev.label}\n`);
      } else {
        activeSpinner = createSpinner(ev.label);
      }
      return;
    }

    if (ev.type === "step_end") {
      const msg = `${ev.summary} ${c.dim(`(${formatDuration(ev.durationMs)})`)}`;
      if (activeSpinner) {
        if (ev.ok) {
          activeSpinner.succeed(msg);
        } else {
          activeSpinner.warn(msg);
        }
        activeSpinner = undefined;
      } else {
        const icon = ev.ok ? c.green("✔") : c.yellow("▲");
        process.stdout.write(`${icon} ${msg}\n`);
      }
      return;
    }

    if (ev.type === "round_summary") {
      stopSpinner();
      const gateTag = ev.overriddenByTestGate
        ? ` ${badge("TEST GATE OVERRIDE", "error")}`
        : "";
      const filesTag =
        ev.changedFiles && ev.changedFiles.length > 0
          ? c.dim(` (${ev.changedFiles.length} file${ev.changedFiles.length === 1 ? "" : "s"} changed)`)
          : "";
      const prefix = ev.round === 0 ? "Round 0 Plan" : `Round ${ev.round}/${ev.maxRounds}`;
      process.stdout.write(
        `${c.bold(prefix)} ${verdictBadge(ev.decision.verdict)}${gateTag}${filesTag} ${ev.decision.summary}\n`,
      );
    }
  };

  return {
    onEvent,
    cleanup: stopSpinner,
  };
}
