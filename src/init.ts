import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import {
  getGlobalConfigPath,
  getProjectConfigPath,
  saveConfigFile,
  type UserDefaultsConfig,
} from "./config.ts";
import { formatDoctorReport, runDoctorChecks } from "./doctor.ts";
import type { ProviderName } from "./types.ts";
import { c } from "./ui.ts";

const SUPPORTED_PROVIDERS: readonly ProviderName[] = [
  "codex",
  "claude",
  "grok",
  "cursor-agent",
];

async function detectDefaultTestCommand(cwd: string): Promise<string> {
  try {
    const raw = await fs.readFile(path.join(cwd, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
    const testScript = pkg.scripts?.test;
    if (
      typeof testScript === "string" &&
      testScript.trim() &&
      !/no test specified/i.test(testScript)
    ) {
      return "npm test";
    }
  } catch {
    // Ignore if no package.json
  }
  return "";
}

/**
 * Interactive setup wizard (`agent-loop init`) using built-in node:readline/promises.
 */
export async function runInitWizard(cwd: string): Promise<number> {
  const checks = await runDoctorChecks();
  process.stdout.write("\n" + formatDoctorReport(checks) + "\n\n");

  const readyProviders = checks
    .filter(
      (item) =>
        SUPPORTED_PROVIDERS.includes(item.name as ProviderName) &&
        item.installed &&
        item.authenticated !== false,
    )
    .map((item) => item.name as ProviderName);

  const defaultReviewer: ProviderName =
    readyProviders.find((p) => p === "codex" || p === "claude") ??
    readyProviders[0] ??
    "codex";
  const defaultImplementer: ProviderName =
    readyProviders.find((p) => p !== defaultReviewer && (p === "grok" || p === "cursor-agent")) ??
    readyProviders.find((p) => p !== defaultReviewer) ??
    "grok";

  const detectedTestCmd = await detectDefaultTestCommand(cwd);

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    process.stdout.write(
      c.bold("Configure default Reviewer <-> Implementer pairing\n"),
    );
    process.stdout.write(
      c.dim(`Detected ready providers: ${readyProviders.join(", ") || "none yet"}\n\n`),
    );

    const reviewerRaw = (
      await rl.question(
        `Default Reviewer (${SUPPORTED_PROVIDERS.join("/")}) [${defaultReviewer}]: `,
      )
    ).trim();
    const reviewer = (reviewerRaw || defaultReviewer) as ProviderName;
    if (!SUPPORTED_PROVIDERS.includes(reviewer)) {
      throw new Error(`Unsupported provider "${reviewer}".`);
    }

    const reviewerModel = (
      await rl.question("Reviewer model override (leave blank for CLI default): ")
    ).trim();

    const implRaw = (
      await rl.question(
        `Default Implementer (${SUPPORTED_PROVIDERS.join("/")}) [${defaultImplementer}]: `,
      )
    ).trim();
    const implementer = (implRaw || defaultImplementer) as ProviderName;
    if (!SUPPORTED_PROVIDERS.includes(implementer)) {
      throw new Error(`Unsupported provider "${implementer}".`);
    }

    const suggestedImplModel = implementer === "grok" ? "grok-4.7" : "";
    const implModelPrompt = suggestedImplModel
      ? `Implementer model override [${suggestedImplModel}]: `
      : "Implementer model override (leave blank for CLI default): ";
    const implModelRaw = (await rl.question(implModelPrompt)).trim();
    const implementerModel = implModelRaw || suggestedImplModel;

    const testPrompt = detectedTestCmd
      ? `Default test command [${detectedTestCmd}] (type 'none' to skip): `
      : "Default test command (e.g. npm test, or leave blank): ";
    const testRaw = (await rl.question(testPrompt)).trim();
    const testCmd =
      testRaw.toLowerCase() === "none"
        ? ""
        : testRaw || detectedTestCmd;

    const scopeRaw = (
      await rl.question("Save scope — (g)lobal ~/.agent-loop/config.json or (p)roject ./agent-loop.json [g]: ")
    )
      .trim()
      .toLowerCase();

    const targetPath =
      scopeRaw === "p" || scopeRaw === "project"
        ? getProjectConfigPath(cwd)
        : getGlobalConfigPath();

    const configToSave: UserDefaultsConfig = {
      reviewer,
      ...(reviewerModel ? { reviewerModel } : {}),
      implementer,
      ...(implementerModel ? { implementerModel } : {}),
      ...(testCmd ? { testCmd } : {}),
      maxRounds: 5,
      maxImplementerTurns: 25,
    };

    await saveConfigFile(targetPath, configToSave);

    process.stdout.write(
      [
        "",
        `${c.green("✔")} Saved defaults to ${c.bold(targetPath)}`,
        "",
        "Try it out:",
        `  ${c.cyan("agent-loop demo")}                        ${c.dim("# 2-second safe playground")}`,
        `  ${c.cyan('agent-loop "Add tests for auth module"')}  ${c.dim("# run in current git repo")}`,
        "",
      ].join("\n"),
    );
    return 0;
  } finally {
    rl.close();
  }
}
