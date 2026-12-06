import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildAdapters } from "./adapters/index.ts";
import { runOrchestrator } from "./orchestrator.ts";
import { runProc } from "./proc.ts";
import type {
  ImplementerProvider,
  ReviewerProvider,
  RunConfig,
} from "./types.ts";
import { c, createCliEventRenderer, renderRunSummary } from "./ui.ts";

/**
 * Runs an isolated sandbox demo (`agent-loop demo`) in /tmp so first-time users
 * can see the full Plan -> Implement -> Test -> Review -> Approved loop safely.
 */
export async function runDemo(args: string[]): Promise<number> {
  const parsed = parseArgs({
    args,
    allowPositionals: false,
    options: {
      live: { type: "boolean", default: false },
      reviewer: { type: "string" },
      implementer: { type: "string" },
      "implementer-model": { type: "string" },
      keep: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(
      [
        "Usage: agent-loop demo [options]",
        "",
        "Options:",
        "  --live                       Use real CLIs instead of fast offline mock",
        "  --reviewer <provider>        Reviewer for --live mode (default: codex)",
        "  --implementer <provider>     Implementer for --live mode (default: grok)",
        "  --implementer-model <model>  Model override for --live mode (default: grok-4.7)",
        "  --keep                       Keep temporary /tmp demo directory after exit",
        "  -h, --help                   Show help",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const isLive = Boolean(parsed.values.live);
  const demoRepo = await fs.mkdtemp(path.join(os.tmpdir(), "agent-loop-demo-repo-"));
  const demoHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-loop-demo-home-"));
  const tempWork = await fs.mkdtemp(path.join(os.tmpdir(), "agent-loop-demo-work-"));
  const prevHome = process.env.AGENT_LOOP_HOME;

  process.env.AGENT_LOOP_HOME = demoHome;

  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Demo",
    GIT_AUTHOR_EMAIL: "demo@agent-loop.local",
    GIT_COMMITTER_NAME: "Demo",
    GIT_COMMITTER_EMAIL: "demo@agent-loop.local",
  };

  const renderer = createCliEventRenderer(false);

  try {
    await runProc("git", ["init"], { cwd: demoRepo, env: gitEnv });

    const testFileContent = isLive
      ? [
          'import assert from "node:assert/strict";',
          'import { greet } from "./greet.mjs";',
          'assert.equal(greet("World"), "Hello, World!");',
          'console.log("PASS");',
          "",
        ].join("\n")
      : [
          'import assert from "node:assert/strict";',
          'import fs from "node:fs";',
          'const text = fs.existsSync("app.txt") ? fs.readFileSync("app.txt", "utf8") : "";',
          'assert.ok(text.includes("fixed"), "Expected app.txt to contain fixed");',
          'console.log("PASS");',
          "",
        ].join("\n");

    await fs.writeFile(path.join(demoRepo, "test.mjs"), testFileContent, "utf8");
    await runProc("git", ["add", "test.mjs"], { cwd: demoRepo, env: gitEnv });
    await runProc("git", ["commit", "-m", "initial demo test"], {
      cwd: demoRepo,
      env: gitEnv,
    });

    const reviewer = (
      isLive ? parsed.values.reviewer ?? "codex" : "mock"
    ) as ReviewerProvider;
    const implementer = (
      isLive ? parsed.values.implementer ?? "grok" : "mock"
    ) as ImplementerProvider;
    const implementerModel = isLive
      ? parsed.values["implementer-model"] ??
        (implementer === "grok" ? "grok-4.7" : undefined)
      : undefined;

    const goal = isLive
      ? "Create greet.mjs exporting greet(name) returning 'Hello, <name>!' so node test.mjs passes."
      : "Create app.txt containing 'fixed' so node test.mjs passes.";

    const config: RunConfig = {
      repo: demoRepo,
      goal,
      reviewer,
      implementer,
      implementerModel,
      maxRounds: 3,
      maxImplementerTurns: 15,
      testCmd: "node test.mjs",
      timeoutMin: 10,
      maxDiffBytes: 40_000,
      keepReviewerSession: false,
      allowDirty: false,
      noBranch: false,
      verbose: false,
      mockScenario: isLive ? undefined : "default",
    };

    process.stdout.write(
      c.dim(
        `\nRunning ${isLive ? "LIVE" : "offline mock"} playground in ${demoRepo}...\n`,
      ),
    );

    const adapters = buildAdapters(config, tempWork);
    const manifest = await runOrchestrator(config, {
      ...adapters,
      log: () => {},
      onEvent: renderer.onEvent,
    });

    process.stdout.write(renderRunSummary(manifest) + "\n");
    if (parsed.values.keep) {
      process.stdout.write(
        `${c.cyan("Demo preserved:")} repo=${demoRepo} store=${demoHome}\n`,
      );
    }
    return manifest.status === "approved" ? 0 : 2;
  } finally {
    renderer.cleanup();
    if (prevHome === undefined) {
      delete process.env.AGENT_LOOP_HOME;
    } else {
      process.env.AGENT_LOOP_HOME = prevHome;
    }
    await fs.rm(tempWork, { recursive: true, force: true }).catch(() => {});
    if (!parsed.values.keep) {
      await fs.rm(demoRepo, { recursive: true, force: true }).catch(() => {});
      await fs.rm(demoHome, { recursive: true, force: true }).catch(() => {});
    }
  }
}
