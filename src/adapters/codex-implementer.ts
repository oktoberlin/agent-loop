import fs from "node:fs/promises";
import path from "node:path";
import { resolveBinary, runProc } from "../proc.ts";
import { extractJsonFromEnvelope } from "../schema.ts";
import type {
  ImplementerAdapter,
  ImplementerRequest,
  ImplementerResponse,
} from "../types.ts";
import { assertSafeCliValue, sanitizeSubscriptionEnv } from "../validate.ts";
import { extractImplementerOutput } from "./grok-implementer.ts";

export interface CodexImplementerOptions {
  binary?: string;
  model?: string;
  extraArgs?: string[];
  tempDir: string;
  allowApiKeys?: boolean;
}

/**
 * Creates an Implementer adapter backed by ChatGPT Codex CLI (`codex exec`).
 */
export function createCodexImplementer(
  opts: CodexImplementerOptions,
): ImplementerAdapter {
  return {
    provider: "codex",
    async implement(req: ImplementerRequest): Promise<ImplementerResponse> {
      const binName = opts.binary || "codex";
      const binary = await resolveBinary(binName);
      if (!binary) {
        throw new Error(
          `Codex CLI binary "${binName}" not found. Install Codex CLI and run: codex login`,
        );
      }

      await fs.mkdir(opts.tempDir, { recursive: true });
      const lastMsgPath = path.join(
        opts.tempDir,
        `codex-impl-${req.round}-${Date.now()}.txt`,
      );

      const args: string[] = [
        "exec",
        "-s",
        "workspace-write",
        "--approve-for-me",
        "--ignore-rules",
        "-C",
        req.repoPath,
        "-o",
        lastMsgPath,
        "--json",
      ];

      if (opts.model) {
        args.push("--model", assertSafeCliValue(opts.model, "implementer model"));
      }
      if (opts.extraArgs && opts.extraArgs.length > 0) {
        args.push(...opts.extraArgs);
      }
      args.push("-");

      try {
        const res = await runProc(binary, args, {
          cwd: req.repoPath,
          env: sanitizeSubscriptionEnv(process.env, opts.allowApiKeys),
          stdin: req.prompt,
          timeoutMs: req.timeoutMs,
          onStdoutChunk: req.onLog,
          onStderrChunk: req.onLog,
        });

        if (res.timedOut) {
          throw new Error(
            `Codex implementer timed out after ${Math.round(req.timeoutMs / 1000)}s.`,
          );
        }

        let lastMsg = "";
        try {
          lastMsg = (await fs.readFile(lastMsgPath, "utf8")).trim();
        } catch {
          // Fallback to stdout parsing below
        }

        let sessionId: string | undefined;
        let stdoutSummary = "";
        if (res.stdout.trim()) {
          try {
            const env = extractJsonFromEnvelope(res.stdout);
            sessionId = env.sessionId;
            if (typeof env.payload === "string") {
              stdoutSummary = env.payload;
            }
          } catch {
            stdoutSummary = extractImplementerOutput(res.stdout).summary;
          }
        }

        const summary =
          lastMsg ||
          stdoutSummary ||
          res.stderr.trim() ||
          `Codex implementer exited with code ${res.exitCode}.`;

        if (res.exitCode !== 0 && !lastMsg && !stdoutSummary) {
          throw new Error(
            `Codex implementer exited with code ${res.exitCode}: ${res.stderr.trim() || res.stdout.trim()}`,
          );
        }

        return {
          summary,
          sessionId,
          rawOutput: res.stdout || res.stderr,
          exitCode: res.exitCode,
          durationMs: res.durationMs,
        };
      } finally {
        await fs.rm(lastMsgPath, { force: true }).catch(() => {});
      }
    },
  };
}
