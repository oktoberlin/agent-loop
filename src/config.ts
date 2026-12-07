import fs from "node:fs/promises";
import path from "node:path";
import { getAgentLoopHome } from "./store.ts";
import type { RunConfig } from "./types.ts";

export type UserDefaultsConfig = Partial<RunConfig>;

/**
 * Only non-executing preferences are allowed from an untrusted <repo>/agent-loop.json
 * unless --trust-project-config is explicitly passed.
 */
export const SAFE_PROJECT_CONFIG_KEYS = new Set<string>([
  "reviewer",
  "reviewerModel",
  "implementer",
  "implementerModel",
  "maxRounds",
  "maxImplementerTurns",
  "timeoutMin",
  "maxDiffBytes",
  "keepReviewerSession",
  "pauseBetweenRounds",
  "autoRollbackOnRegression",
]);

export function getGlobalConfigPath(): string {
  return path.join(getAgentLoopHome(), "config.json");
}

export function getProjectConfigPath(repoPath: string): string {
  return path.join(path.resolve(repoPath), "agent-loop.json");
}

async function readOptionalJsonConfig(
  filePath: string,
): Promise<UserDefaultsConfig> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Config file ${filePath} must contain a JSON object.`);
    }
    return parsed as UserDefaultsConfig;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {};
    }
    throw err;
  }
}

export interface LayeredConfigResult {
  config: UserDefaultsConfig;
  ignoredProjectKeys: string[];
  projectConfigPath: string;
}

/**
 * Merges config layers in precedence order and strips dangerous keys from
 * <repoPath>/agent-loop.json unless trustProjectConfig is true.
 */
export async function loadLayeredConfigDetails(
  repoPath: string,
  explicitConfigPath?: string,
  opts?: { trustProjectConfig?: boolean },
): Promise<LayeredConfigResult> {
  const globalCfg = await readOptionalJsonConfig(getGlobalConfigPath());
  const projectConfigPath = getProjectConfigPath(repoPath);
  const rawProjectCfg = await readOptionalJsonConfig(projectConfigPath);

  let projectCfg: UserDefaultsConfig = rawProjectCfg;
  const ignoredProjectKeys: string[] = [];

  if (!opts?.trustProjectConfig) {
    const filtered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawProjectCfg)) {
      if (SAFE_PROJECT_CONFIG_KEYS.has(key)) {
        filtered[key] = value;
      } else {
        ignoredProjectKeys.push(key);
      }
    }
    projectCfg = filtered as UserDefaultsConfig;
  }

  let explicitCfg: UserDefaultsConfig = {};
  if (explicitConfigPath) {
    const resolved = path.resolve(explicitConfigPath);
    const raw = await fs.readFile(resolved, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Config file ${resolved} must contain a JSON object.`);
    }
    explicitCfg = parsed as UserDefaultsConfig;
  }

  return {
    config: {
      ...globalCfg,
      ...projectCfg,
      ...explicitCfg,
    },
    ignoredProjectKeys,
    projectConfigPath,
  };
}

/**
 * Merges config layers in precedence order:
 *   1. ~/.agent-loop/config.json (global defaults)
 *   2. <repoPath>/agent-loop.json (filtered project defaults)
 *   3. explicitConfigPath (if passed via --config)
 */
export async function loadLayeredConfig(
  repoPath: string,
  explicitConfigPath?: string,
  opts?: { trustProjectConfig?: boolean },
): Promise<UserDefaultsConfig> {
  const res = await loadLayeredConfigDetails(repoPath, explicitConfigPath, opts);
  return res.config;
}

/**
 * Saves a configuration JSON file with private permissions (0700 dir, 0600 file).
 */
export async function saveConfigFile(
  targetPath: string,
  data: UserDefaultsConfig,
): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700).catch(() => {});
  await fs.writeFile(targetPath, JSON.stringify(data, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await fs.chmod(targetPath, 0o600).catch(() => {});
}
