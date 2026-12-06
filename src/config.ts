import fs from "node:fs/promises";
import path from "node:path";
import { getAgentLoopHome } from "./store.ts";
import type { RunConfig } from "./types.ts";

export type UserDefaultsConfig = Partial<RunConfig>;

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

/**
 * Merges config layers in precedence order:
 *   1. ~/.agent-loop/config.json (global defaults)
 *   2. <repoPath>/agent-loop.json (project defaults)
 *   3. explicitConfigPath (if passed via --config)
 */
export async function loadLayeredConfig(
  repoPath: string,
  explicitConfigPath?: string,
): Promise<UserDefaultsConfig> {
  const globalCfg = await readOptionalJsonConfig(getGlobalConfigPath());
  const projectCfg = await readOptionalJsonConfig(
    getProjectConfigPath(repoPath),
  );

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
    ...globalCfg,
    ...projectCfg,
    ...explicitCfg,
  };
}

/**
 * Saves a configuration JSON file, creating parent directories if needed.
 */
export async function saveConfigFile(
  targetPath: string,
  data: UserDefaultsConfig,
): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(
    targetPath,
    JSON.stringify(data, null, 2) + "\n",
    "utf8",
  );
}
