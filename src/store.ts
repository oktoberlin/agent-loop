import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RunManifest } from "./types.ts";
import { assertSafeRunId } from "./validate.ts";

export function getAgentLoopHome(): string {
  return process.env.AGENT_LOOP_HOME || path.join(os.homedir(), ".agent-loop");
}

export function getRunsDir(): string {
  return path.join(getAgentLoopHome(), "runs");
}

function resolveContainedRunPath(runId: string): string {
  const safeId = assertSafeRunId(runId);
  const runsRoot = path.resolve(getRunsDir());
  const runDir = path.resolve(runsRoot, safeId);
  if (!runDir.startsWith(runsRoot + path.sep)) {
    throw new Error(`Invalid run ID "${runId}": path escapes runs directory.`);
  }
  return runDir;
}

export function generateRunId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");
  const suffix = crypto.randomBytes(2).toString("hex");
  return `${stamp}-${suffix}`;
}

export async function createRunDir(runId: string): Promise<string> {
  const homeDir = getAgentLoopHome();
  const runsDir = getRunsDir();
  const runDir = resolveContainedRunPath(runId);

  await fs.mkdir(homeDir, { recursive: true, mode: 0o700 });
  await fs.chmod(homeDir, 0o700).catch(() => {});
  await fs.mkdir(runsDir, { recursive: true, mode: 0o700 });
  await fs.chmod(runsDir, 0o700).catch(() => {});
  await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
  await fs.chmod(runDir, 0o700).catch(() => {});
  return runDir;
}

export async function saveManifest(
  runDir: string,
  manifest: RunManifest,
): Promise<void> {
  const target = path.join(runDir, "manifest.json");
  const tmp = path.join(runDir, `manifest.${process.pid}.tmp.json`);
  await fs.writeFile(tmp, JSON.stringify(manifest, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await fs.chmod(tmp, 0o600).catch(() => {});
  await fs.rename(tmp, target);
}

export async function loadManifest(runId: string): Promise<RunManifest> {
  const runDir = resolveContainedRunPath(runId);
  const target = path.join(runDir, "manifest.json");
  const raw = await fs.readFile(target, "utf8");
  return JSON.parse(raw) as RunManifest;
}

export async function listRuns(): Promise<RunManifest[]> {
  const runsDir = getRunsDir();
  let entries: string[];
  try {
    entries = await fs.readdir(runsDir);
  } catch {
    return [];
  }

  const manifests: RunManifest[] = [];
  for (const entry of entries) {
    try {
      const m = await loadManifest(entry);
      manifests.push(m);
    } catch {
      // Skip incomplete or non-manifest directories
    }
  }

  manifests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return manifests;
}

export async function writeRoundArtifact(
  runDir: string,
  filename: string,
  content: string,
): Promise<string> {
  const baseName = path.basename(filename);
  if (baseName !== filename) {
    throw new Error(`Invalid round artifact filename "${filename}".`);
  }
  const filePath = path.join(runDir, baseName);
  await fs.writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(filePath, 0o600).catch(() => {});
  return filePath;
}
