import { resolveBinary, runProc } from "../proc.ts";
import type {
  ImplementerAdapter,
  ImplementerRequest,
  ImplementerResponse,
} from "../types.ts";
import { assertSafeCliValue, sanitizeSubscriptionEnv } from "../validate.ts";
import { extractImplementerOutput } from "./grok-implementer.ts";

export interface ClaudeImplementerOptions {
  binary?: string;
  model?: string;
  extraArgs?: string[];
  allowApiKeys?: boolean;
}

/**
 * Creates an Implementer adapter backed by Claude Code CLI (`claude -p`).
 * Intentionally avoids `--bare` so Claude subscription OAuth authentication is used.
 */
export function createClaudeImplementer(
  opts: ClaudeImplementerOptions = {},
): ImplementerAdapter {
  return {
    provider: "claude",
    async implement(req: ImplementerRequest): Promise<ImplementerResponse> {
      const binName = opts.binary || "claude";
      const binary = await resolveBinary(binName);
      if (!binary) {
        throw new Error(
          `Claude CLI binary "${binName}" not found. Install Claude Code CLI and run: claude auth login`,
        );
      }

      const args: string[] = [
        "-p",
        "--output-format",
        "json",
        "--permission-mode",
        "acceptEdits",
        "--allowedTools",
        "Edit,Write,Read,Glob,Grep,Bash",
        "--setting-sources",
        "user",
        "--strict-mcp-config",
      ];

      if (opts.model) {
        args.push("--model", assertSafeCliValue(opts.model, "implementer model"));
      }
      if (opts.extraArgs && opts.extraArgs.length > 0) {
        args.push(...opts.extraArgs);
      }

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
          `Claude implementer timed out after ${Math.round(req.timeoutMs / 1000)}s.`,
        );
      }

      const extracted = extractImplementerOutput(res.stdout);
      const summary =
        extracted.summary ||
        res.stderr.trim() ||
        `Claude implementer exited with code ${res.exitCode}.`;

      if (res.exitCode !== 0 && !extracted.summary) {
        throw new Error(
          `Claude implementer exited with code ${res.exitCode}: ${res.stderr.trim() || res.stdout.trim()}`,
        );
      }

      return {
        summary,
        sessionId: extracted.sessionId,
        rawOutput: res.stdout || res.stderr,
        exitCode: res.exitCode,
        durationMs: res.durationMs,
      };
    },
  };
}
