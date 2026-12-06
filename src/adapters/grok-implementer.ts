import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveBinary, runProc } from "../proc.ts";
import type {
  ImplementerAdapter,
  ImplementerRequest,
  ImplementerResponse,
} from "../types.ts";
import { assertSafeCliValue, sanitizeSubscriptionEnv } from "../validate.ts";

export interface GrokImplementerOptions {
  provider: "grok" | "cursor-agent";
  binary?: string;
  model?: string;
  maxTurns?: number;
  extraArgs?: string[];
  allowApiKeys?: boolean;
  unsafeNoSandbox?: boolean;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

/**
 * Defensively extracts a summary and optional session ID from Grok / Cursor Agent CLI output.
 */
export function extractImplementerOutput(rawStdout: string): {
  summary: string;
  sessionId?: string;
} {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    return { summary: "" };
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainObject(parsed)) {
      const sessionId =
        typeof parsed.session_id === "string"
          ? parsed.session_id
          : typeof parsed.sessionId === "string"
            ? parsed.sessionId
            : typeof parsed.thread_id === "string"
              ? parsed.thread_id
              : undefined;

      const textCandidate =
        typeof parsed.result === "string"
          ? parsed.result
          : typeof parsed.text === "string"
            ? parsed.text
            : typeof parsed.output === "string"
              ? parsed.output
              : typeof parsed.message === "string"
                ? parsed.message
                : typeof parsed.summary === "string"
                  ? parsed.summary
                  : typeof parsed.response === "string"
                    ? parsed.response
                    : JSON.stringify(parsed, null, 2);

      return { summary: textCandidate, sessionId };
    }
  } catch {
    // Try JSONL lines below
  }

  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let sessionId: string | undefined;
  const messages: string[] = [];
  let parsedAnyJsonLine = false;

  for (const line of lines) {
    try {
      const obj: unknown = JSON.parse(line);
      if (!isPlainObject(obj)) continue;
      parsedAnyJsonLine = true;
      if (typeof obj.session_id === "string") sessionId = obj.session_id;
      if (typeof obj.sessionId === "string") sessionId = obj.sessionId;
      if (typeof obj.thread_id === "string") sessionId = obj.thread_id;

      if (typeof obj.result === "string") {
        messages.push(obj.result);
      } else if (typeof obj.text === "string") {
        messages.push(obj.text);
      } else if (typeof obj.content === "string") {
        messages.push(obj.content);
      } else if (isPlainObject(obj.message) && typeof obj.message.content === "string") {
        messages.push(obj.message.content);
      }
    } catch {
      // Ignore non-JSON lines when scanning JSONL
    }
  }

  if (parsedAnyJsonLine && messages.length > 0) {
    return { summary: messages.join("\n"), sessionId };
  }

  return { summary: trimmed, sessionId };
}

/**
 * Creates an Implementer adapter backed by Grok Build CLI (`grok`) or Cursor Agent (`cursor-agent`).
 */
export function createGrokImplementer(
  opts: GrokImplementerOptions,
): ImplementerAdapter {
  let cachedUnifiedGrok: boolean | undefined;

  async function isUnifiedGrokBinary(binary: string): Promise<boolean> {
    if (opts.provider === "grok") return true;
    if (cachedUnifiedGrok !== undefined) return cachedUnifiedGrok;
    try {
      const verRes = await runProc(binary, ["--version"], { timeoutMs: 5000 });
      const text = `${verRes.stdout}\n${verRes.stderr}`;
      cachedUnifiedGrok = /\bgrok\b|\[unified\]/i.test(text);
    } catch {
      cachedUnifiedGrok = false;
    }
    return cachedUnifiedGrok;
  }

  return {
    provider: opts.provider,
    async implement(req: ImplementerRequest): Promise<ImplementerResponse> {
      const defaultBin = opts.provider === "grok" ? "grok" : "cursor-agent";
      const binName = opts.binary || defaultBin;
      const binary = await resolveBinary(binName);
      if (!binary) {
        const installHint =
          opts.provider === "grok"
            ? "Install Grok Build CLI: curl -fsSL https://grok.com/product/build/install.sh | bash && grok login"
            : "Install Cursor Agent CLI: curl -sS https://cursor.com/install | bash && cursor-agent login";
        throw new Error(
          `Implementer CLI binary "${binName}" not found. ${installHint}`,
        );
      }

      const maxTurns = req.maxTurns || opts.maxTurns || 25;
      const args: string[] = [];
      const env = sanitizeSubscriptionEnv(process.env, opts.allowApiKeys);
      const useUnifiedGrok = await isUnifiedGrokBinary(binary);

      let promptTempDir: string | undefined;
      try {
        if (useUnifiedGrok) {
          env.GROK_DISABLE_AUTOUPDATER = "1";
          promptTempDir = await fs.mkdtemp(
            path.join(os.tmpdir(), "agent-loop-grok-"),
          );
          const promptFilePath = path.join(promptTempDir, "prompt.txt");
          await fs.writeFile(promptFilePath, req.prompt, {
            encoding: "utf8",
            mode: 0o600,
          });

          args.push(
            "--prompt-file",
            promptFilePath,
            "--cwd",
            req.repoPath,
            "--output-format",
            "json",
            "--always-approve",
            "--max-turns",
            String(maxTurns),
          );
          if (!opts.unsafeNoSandbox) {
            args.push("--sandbox", "enabled");
          }
          if (opts.model) {
            args.push(
              "--model",
              assertSafeCliValue(opts.model, "implementer model"),
            );
          }
          if (opts.extraArgs && opts.extraArgs.length > 0) {
            args.push(...opts.extraArgs);
          }
        } else {
          args.push("-p", "--output-format", "json", "--force", "--trust");
          if (opts.model) {
            args.push(
              "--model",
              assertSafeCliValue(opts.model, "implementer model"),
            );
          }
          if (opts.extraArgs && opts.extraArgs.length > 0) {
            args.push(...opts.extraArgs);
          }
          args.push(req.prompt);
        }

        const res = await runProc(binary, args, {
          cwd: req.repoPath,
          env,
          timeoutMs: req.timeoutMs,
          onStdoutChunk: req.onLog,
          onStderrChunk: req.onLog,
        });

        if (res.timedOut) {
          throw new Error(
            `Implementer (${opts.provider}) timed out after ${Math.round(req.timeoutMs / 1000)}s.`,
          );
        }

        const extracted = extractImplementerOutput(res.stdout);
        const summary =
          extracted.summary ||
          res.stderr.trim() ||
          `Implementer exited with code ${res.exitCode}.`;

        if (res.exitCode !== 0 && !extracted.summary) {
          throw new Error(
            `Implementer (${opts.provider}) exited with code ${res.exitCode}: ${res.stderr.trim() || res.stdout.trim()}`,
          );
        }

        return {
          summary,
          sessionId: extracted.sessionId,
          rawOutput: res.stdout || res.stderr,
          exitCode: res.exitCode,
          durationMs: res.durationMs,
        };
      } finally {
        if (promptTempDir) {
          await fs.rm(promptTempDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    },
  };
}
