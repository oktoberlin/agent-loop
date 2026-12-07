import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { buildAdapters } from "./adapters/index.ts";
import { loadLayeredConfigDetails } from "./config.ts";
import { runDemo } from "./demo.ts";
import { formatDoctorReport, runDoctorChecks } from "./doctor.ts";
import { restoreSnapshot } from "./git.ts";
import { runInitWizard } from "./init.ts";
import { handleInspect } from "./inspect.ts";
import { resumeOrchestrator, runOrchestrator } from "./orchestrator.ts";
import { listRuns, loadManifest } from "./store.ts";
import type {
  ImplementerProvider,
  ReviewDecision,
  ReviewerProvider,
  RunConfig,
} from "./types.ts";
import { c, createCliEventRenderer, renderRunSummary } from "./ui.ts";
import {
  assertSafeCliValue,
  assertSafeRoundArg,
  assertSafeRunId,
} from "./validate.ts";

const KNOWN_COMMANDS = new Set([
  "init",
  "doctor",
  "demo",
  "run",
  "resume",
  "runs",
  "inspect",
  "rollback",
]);

const HELP_TEXT = `agent-loop — Turn your AI coding subscriptions into an adversarial Reviewer ⇄ Implementer loop

Quickstart:
  agent-loop doctor                       Check installed CLIs & subscription auth
  agent-loop demo                         Run a safe 2-second playground in /tmp
  agent-loop init                         Configure your default Reviewer & Implementer
  agent-loop "Add unit tests for auth"    Run in the current git repo using saved defaults

Commands:
  init                                    Interactive setup wizard
  doctor                                  Check CLIs & login status
  demo [--live]                           Run a sandboxed demo loop in /tmp
  run [<goal>] [options]                  Run Reviewer <-> Implementer loop
  resume [<run-id>|latest] [options]      Continue a stalled/stopped run with extra rounds
  runs                                    List recorded runs
  inspect [<run-id>|latest] [--round N]   Show round-by-round prompts, diffs & verdicts
  rollback <run-id> [--round <n|base>]    Restore repo to any round snapshot

Run Options:
  --config <path>                 JSON config file (overrides global/project config)
  --repo <path>                   Target git repository path (default: current directory)
  --goal <text>                   Goal / task description (or pass as positional arg)
  --goal-file <path>              Read goal text from a file
  --reviewer <provider>           codex | claude | grok | cursor-agent | mock (default: codex)
  --reviewer-model <model>        Model override for reviewer CLI
  --implementer <provider>        grok | cursor-agent | claude | codex | mock (default: grok)
  --implementer-model <model>     Model override for implementer CLI (e.g. grok-4.7)
  --max-rounds <n>                Maximum implement->review rounds (default: 5)
  --max-implementer-turns <n>     Max turns per round passed to grok (default: 25)
  --test-cmd <cmd>                Verification shell command run after each round
  --timeout-min <n>               Per-step timeout in minutes (default: 15)
  --max-diff-bytes <n>            Max diff bytes sent to reviewer (default: 40000)
  --keep-reviewer-session         Reuse reviewer session/thread ID across rounds
  --pause                         Confirm each prompt before running implementer
  --auto-rollback-regression      Restore last passing round automatically if tests regress
  --trust-project-config          Allow testCmd & extraArgs from <repo>/agent-loop.json
  --allow-api-keys                Keep OPENAI/ANTHROPIC/XAI/CURSOR API keys from env
  --unsafe-no-sandbox             Disable --sandbox enabled when running grok
  --allow-dirty                   Allow running on a repo with uncommitted changes
  --no-branch                     Stay on current branch instead of agent-loop/<run-id>
  --verbose                       Stream subprocess output lines
  --mock-scenario <name>          default | premature-approve | stall | blocked | oscillate | repeat-fail | regression
  -h, --help                      Show help
`;

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
): number {
  if (raw === undefined) return fallback;
  const val = Number(raw);
  if (!Number.isInteger(val) || val <= 0) {
    throw new Error(`${name} must be a positive integer (got "${raw}").`);
  }
  return val;
}

async function promptConfirmRound(info: {
  round: number;
  nextPrompt: string;
  decision: ReviewDecision;
}): Promise<boolean> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    process.stdout.write(
      [
        "",
        c.bold(c.yellow(`Pause before Round ${info.round}`)),
        c.dim("Prompt to send to Implementer:"),
        info.nextPrompt,
        "",
      ].join("\n"),
    );
    const ans = (
      await rl.question(`Proceed with Round ${info.round}? [Y/n]: `)
    )
      .trim()
      .toLowerCase();
    return ans === "" || ans === "y" || ans === "yes";
  } finally {
    rl.close();
  }
}

async function handleRun(args: string[]): Promise<number> {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      repo: { type: "string" },
      goal: { type: "string" },
      "goal-file": { type: "string" },
      reviewer: { type: "string" },
      "reviewer-model": { type: "string" },
      implementer: { type: "string" },
      "implementer-model": { type: "string" },
      "max-rounds": { type: "string" },
      "max-implementer-turns": { type: "string" },
      "test-cmd": { type: "string" },
      "timeout-min": { type: "string" },
      "max-diff-bytes": { type: "string" },
      "keep-reviewer-session": { type: "boolean", default: false },
      pause: { type: "boolean", default: false },
      "auto-rollback-regression": { type: "boolean", default: false },
      "trust-project-config": { type: "boolean", default: false },
      "allow-api-keys": { type: "boolean", default: false },
      "unsafe-no-sandbox": { type: "boolean", default: false },
      "allow-dirty": { type: "boolean", default: false },
      "no-branch": { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
      "mock-scenario": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const trustProjectConfig = Boolean(parsed.values["trust-project-config"]);
  const initialRepo = parsed.values.repo || process.cwd();
  const { config: fileConfig, ignoredProjectKeys, projectConfigPath } =
    await loadLayeredConfigDetails(initialRepo, parsed.values.config, {
      trustProjectConfig,
    });

  if (ignoredProjectKeys.length > 0) {
    process.stderr.write(
      `${c.yellow("warning:")} Ignored restricted key(s) in ${projectConfigPath}: ${ignoredProjectKeys.join(", ")}. Pass --trust-project-config if you trust this repository.\n`,
    );
  }

  const resolvedRepo = path.resolve(
    parsed.values.repo ?? fileConfig.repo ?? process.cwd(),
  );

  const positionalGoal = parsed.positionals.join(" ").trim();
  let goal =
    parsed.values.goal ?? (positionalGoal || fileConfig.goal) ?? "";
  if (parsed.values["goal-file"]) {
    goal = await fs.readFile(path.resolve(parsed.values["goal-file"]), "utf8");
  }
  goal = goal.trim();
  if (!goal) {
    throw new Error(
      'Missing goal. Pass a goal like: agent-loop "Add tests" or use --goal / --goal-file.',
    );
  }

  const reviewerModel =
    parsed.values["reviewer-model"] ?? fileConfig.reviewerModel;
  const implementerModel =
    parsed.values["implementer-model"] ?? fileConfig.implementerModel;

  if (reviewerModel) {
    assertSafeCliValue(reviewerModel, "reviewer model");
  }
  if (implementerModel) {
    assertSafeCliValue(implementerModel, "implementer model");
  }

  const config: RunConfig = {
    repo: resolvedRepo,
    goal,
    reviewer: (parsed.values.reviewer ??
      fileConfig.reviewer ??
      "codex") as ReviewerProvider,
    reviewerModel,
    reviewerExtraArgs: fileConfig.reviewerExtraArgs,
    implementer: (parsed.values.implementer ??
      fileConfig.implementer ??
      "grok") as ImplementerProvider,
    implementerModel,
    implementerExtraArgs: fileConfig.implementerExtraArgs,
    maxRounds: parsePositiveInt(
      parsed.values["max-rounds"],
      fileConfig.maxRounds ?? 5,
      "--max-rounds",
    ),
    maxImplementerTurns: parsePositiveInt(
      parsed.values["max-implementer-turns"],
      fileConfig.maxImplementerTurns ?? 25,
      "--max-implementer-turns",
    ),
    testCmd: parsed.values["test-cmd"] ?? fileConfig.testCmd,
    timeoutMin: parsePositiveInt(
      parsed.values["timeout-min"],
      fileConfig.timeoutMin ?? 15,
      "--timeout-min",
    ),
    maxDiffBytes: parsePositiveInt(
      parsed.values["max-diff-bytes"],
      fileConfig.maxDiffBytes ?? 40_000,
      "--max-diff-bytes",
    ),
    keepReviewerSession:
      parsed.values["keep-reviewer-session"] ||
      Boolean(fileConfig.keepReviewerSession),
    pauseBetweenRounds:
      parsed.values.pause || Boolean(fileConfig.pauseBetweenRounds),
    autoRollbackOnRegression:
      parsed.values["auto-rollback-regression"] ||
      Boolean(fileConfig.autoRollbackOnRegression),
    trustProjectConfig,
    allowApiKeys:
      parsed.values["allow-api-keys"] || Boolean(fileConfig.allowApiKeys),
    unsafeNoSandbox:
      parsed.values["unsafe-no-sandbox"] || Boolean(fileConfig.unsafeNoSandbox),
    allowDirty: parsed.values["allow-dirty"] || Boolean(fileConfig.allowDirty),
    noBranch: parsed.values["no-branch"] || Boolean(fileConfig.noBranch),
    verbose: parsed.values.verbose || Boolean(fileConfig.verbose),
    mockScenario: parsed.values["mock-scenario"] ?? fileConfig.mockScenario,
  };

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-loop-run-"));
  const renderer = createCliEventRenderer(config.verbose);

  try {
    const adapters = buildAdapters(config, tempDir);
    const manifest = await runOrchestrator(config, {
      ...adapters,
      log: config.verbose ? undefined : () => {},
      onEvent: renderer.onEvent,
      confirmNextRound: config.pauseBetweenRounds ? promptConfirmRound : undefined,
    });
    process.stdout.write(renderRunSummary(manifest) + "\n");
    return manifest.status === "approved" ? 0 : 2;
  } finally {
    renderer.cleanup();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleRuns(): Promise<number> {
  const runs = await listRuns();
  if (runs.length === 0) {
    process.stdout.write("No recorded runs found.\n");
    return 0;
  }
  for (const r of runs) {
    const implRounds = r.rounds.filter((x) => x.round > 0).length;
    process.stdout.write(
      `${r.runId}  ${r.status.padEnd(18)}  rounds=${implRounds}/${r.config.maxRounds}  ${r.config.reviewer}<->${r.config.implementer}  ${r.repoRoot}\n`,
    );
  }
  return 0;
}

async function handleRollback(args: string[]): Promise<number> {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      round: { type: "string", default: "base" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(
      "Usage: agent-loop rollback <run-id> [--round <n|base>]\n",
    );
    return 0;
  }

  const rawRunId = parsed.positionals[0];
  if (!rawRunId) {
    throw new Error(
      "Missing <run-id>. Usage: agent-loop rollback <run-id> [--round <n|base>]",
    );
  }

  const runId = assertSafeRunId(rawRunId);
  const manifest = await loadManifest(runId);
  const roundArg = assertSafeRoundArg(parsed.values.round ?? "base");
  const targetRef =
    roundArg === "base"
      ? manifest.baseSnapshot.refName
      : `refs/agent-loop/${manifest.runId}/round-${roundArg}`;

  const result = await restoreSnapshot(manifest.repoRoot, targetRef);
  process.stdout.write(
    [
      `Restored ${manifest.repoRoot} to ${targetRef} (tree ${result.restoredTree.slice(0, 12)}).`,
      `Safety snapshot saved at ${result.safetyRef}.`,
    ].join("\n") + "\n",
  );
  return 0;
}

async function handleResume(args: string[]): Promise<number> {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "extra-rounds": { type: "string" },
      "from-round": { type: "string" },
      hint: { type: "string" },
      pause: { type: "boolean", default: false },
      "auto-rollback-regression": { type: "boolean", default: false },
      reviewer: { type: "string" },
      "reviewer-model": { type: "string" },
      implementer: { type: "string" },
      "implementer-model": { type: "string" },
      "test-cmd": { type: "string" },
      verbose: { type: "boolean", default: false },
      "mock-scenario": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(
      [
        "Usage: agent-loop resume [<run-id>|latest] [options]",
        "",
        "Options:",
        "  --extra-rounds <n>            Additional rounds to allow (default: 3)",
        "  --from-round <n>              Rewind to snapshot round N (0 = base) before resuming",
        "  --hint <text>                 Guidance injected into the resumed round prompt",
        "  --pause                       Confirm each prompt before running implementer",
        "  --auto-rollback-regression    Restore last passing round automatically if tests regress",
        "  --reviewer <provider>         Override reviewer provider",
        "  --reviewer-model <model>      Override reviewer model",
        "  --implementer <provider>      Override implementer provider",
        "  --implementer-model <model>   Override implementer model",
        "  --test-cmd <cmd>              Override verification command",
        "  --verbose                     Stream subprocess output lines",
        "  --mock-scenario <name>        Override mock scenario",
        "  -h, --help                    Show help",
        "",
      ].join("\n"),
    );
    return 0;
  }

  let runId = parsed.positionals[0] ?? "latest";
  if (runId === "latest") {
    const runs = await listRuns();
    if (runs.length === 0) {
      throw new Error("No recorded runs found to resume.");
    }
    runId = runs[0]!.runId;
  } else {
    runId = assertSafeRunId(runId);
  }

  const existing = await loadManifest(runId);
  const extraRounds = parsePositiveInt(
    parsed.values["extra-rounds"],
    3,
    "--extra-rounds",
  );

  let fromRound: number | undefined;
  if (parsed.values["from-round"] !== undefined) {
    fromRound = Number(parsed.values["from-round"]);
    if (!Number.isInteger(fromRound) || fromRound < 0) {
      throw new Error(
        `--from-round must be a non-negative integer (got "${parsed.values["from-round"]}").`,
      );
    }
  }

  const reviewerModel =
    parsed.values["reviewer-model"] ?? existing.config.reviewerModel;
  const implementerModel =
    parsed.values["implementer-model"] ?? existing.config.implementerModel;
  if (reviewerModel) assertSafeCliValue(reviewerModel, "reviewer model");
  if (implementerModel) assertSafeCliValue(implementerModel, "implementer model");

  const effectiveConfig: RunConfig = {
    ...existing.config,
    reviewer: (parsed.values.reviewer ?? existing.config.reviewer) as ReviewerProvider,
    reviewerModel,
    implementer: (parsed.values.implementer ?? existing.config.implementer) as ImplementerProvider,
    implementerModel,
    testCmd: parsed.values["test-cmd"] ?? existing.config.testCmd,
    pauseBetweenRounds:
      parsed.values.pause || Boolean(existing.config.pauseBetweenRounds),
    autoRollbackOnRegression:
      parsed.values["auto-rollback-regression"] ||
      Boolean(existing.config.autoRollbackOnRegression),
    verbose: parsed.values.verbose || Boolean(existing.config.verbose),
    mockScenario: parsed.values["mock-scenario"] ?? existing.config.mockScenario,
  };

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-loop-resume-"));
  const renderer = createCliEventRenderer(effectiveConfig.verbose);
  try {
    const adapters = buildAdapters(effectiveConfig, tempDir);
    const updated = await resumeOrchestrator(
      {
        runId,
        extraRounds,
        fromRound,
        hint: parsed.values.hint,
        autoRollbackOnRegression: effectiveConfig.autoRollbackOnRegression,
        pauseBetweenRounds: effectiveConfig.pauseBetweenRounds,
        verbose: effectiveConfig.verbose,
        testCmd: effectiveConfig.testCmd,
        reviewer: effectiveConfig.reviewer,
        reviewerModel: effectiveConfig.reviewerModel,
        implementer: effectiveConfig.implementer,
        implementerModel: effectiveConfig.implementerModel,
        mockScenario: effectiveConfig.mockScenario,
      },
      {
        ...adapters,
        log: effectiveConfig.verbose ? undefined : () => {},
        onEvent: renderer.onEvent,
        confirmNextRound: effectiveConfig.pauseBetweenRounds
          ? promptConfirmRound
          : undefined,
      },
    );
    process.stdout.write(renderRunSummary(updated) + "\n");
    return updated.status === "approved" ? 0 : 2;
  } finally {
    renderer.cleanup();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function main(argv: string[]): Promise<number> {
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const first = argv[0]!;
  if (!KNOWN_COMMANDS.has(first) && !first.startsWith("-")) {
    return handleRun(argv);
  }

  const [subcommand, ...rest] = argv;
  if (subcommand === "init") {
    return runInitWizard(process.cwd());
  }
  if (subcommand === "doctor") {
    const checks = await runDoctorChecks();
    process.stdout.write(formatDoctorReport(checks) + "\n");
    return 0;
  }
  if (subcommand === "demo") {
    return runDemo(rest);
  }
  if (subcommand === "run") {
    return handleRun(rest);
  }
  if (subcommand === "resume") {
    return handleResume(rest);
  }
  if (subcommand === "runs") {
    return handleRuns();
  }
  if (subcommand === "inspect") {
    return handleInspect(rest);
  }
  if (subcommand === "rollback") {
    return handleRollback(rest);
  }

  process.stderr.write(`Unknown command "${subcommand}".\n\n${HELP_TEXT}`);
  return 1;
}
