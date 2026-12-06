import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface RunProcOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
}

export interface RunProcResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

/**
 * Executes a subprocess directly without invoking a shell.
 */
export function runProc(
  cmd: string,
  args: string[],
  options: RunProcOptions = {},
): Promise<RunProcResult> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const timeoutMs = options.timeoutMs ?? 0;
    const timeoutTimer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            killTimer = setTimeout(() => {
              child.kill("SIGKILL");
            }, 5000);
          }, timeoutMs)
        : undefined;

    const cleanupTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      if (options.onStdoutChunk) {
        options.onStdoutChunk(chunk.toString("utf8"));
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
      if (options.onStderrChunk) {
        options.onStderrChunk(chunk.toString("utf8"));
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin, "utf8");
    }
    child.stdin.end();
  });
}

/**
 * Executes a user-configured shell command (such as --test-cmd).
 */
export function runShellCommand(
  command: string,
  options: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<RunProcResult> {
  const shell = process.env.SHELL || "/bin/zsh";
  return runProc(shell, ["-lc", command], {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs ?? 10 * 60 * 1000,
    env: options.env,
  });
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return false;
    await fs.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a binary name or path across PATH and optional extra directories.
 */
export async function resolveBinary(
  nameOrPath: string,
  extraSearchPaths: string[] = [],
): Promise<string | null> {
  if (nameOrPath.includes(path.sep)) {
    return (await isExecutable(nameOrPath)) ? nameOrPath : null;
  }

  const pathDirs = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  const home = os.homedir();
  const defaults = [
    path.join(home, ".local", "bin"),
    path.join(home, ".grok", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const searchDirs = [...new Set([...pathDirs, ...extraSearchPaths, ...defaults])];

  for (const dir of searchDirs) {
    const candidate = path.join(dir, nameOrPath);
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Returns the last N lines of text, normalized cleanly.
 */
export function tailLines(text: string, maxLines = 120): string {
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.length <= maxLines) {
    return lines.join("\n");
  }
  const omitted = lines.length - maxLines;
  return `[... ${omitted} earlier lines omitted ...]\n` + lines.slice(-maxLines).join("\n");
}
