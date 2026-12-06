import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RunManifest } from "./types.ts";

export function getAgentLoopHome(): string {
  return process.env.AGENT_LOOP_HOME || path.join(os.homedir(), ".agent-loop");
}

export function getRunsDir(): string {
  return path.join(getAgentLoopHome(), "runs");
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
  const runDir = path.join(getRunsDir(), runId);
  await fs.mkdir(runDir, { recursive: true });
  return runDir;
}

export async function saveManifest(
  runDir: string,
  manifest: RunManifest,
): Promise<void> {
  const target = path.join(runDir, "manifest.json");
  const tmp = path.join(runDir, `manifest.${process.pid}.tmp.json`);
  await fs.writeFile(tmp, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  await fs.rename(tmp, target);
}

export async function loadManifest(runId: string): Promise<RunManifest> {
  const target = path.join(getRunsDir(), runId, "manifest.json");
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
  const filePath = path.join(runDir, filename);
  await fs.writeFile(filePath, content, "utf8");
  return filePath;
}
