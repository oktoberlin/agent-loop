import { resolveBinary, runProc } from "../proc.ts";
import {
  REVIEW_DECISION_SCHEMA,
  extractJsonFromEnvelope,
  parseAndValidateReviewDecision,
} from "../schema.ts";
import type {
  ReviewerAdapter,
  ReviewerRequest,
  ReviewerResponse,
} from "../types.ts";
import { assertSafeCliValue, sanitizeSubscriptionEnv } from "../validate.ts";

export interface ClaudeReviewerOptions {
  binary?: string;
  model?: string;
  extraArgs?: string[];
  allowApiKeys?: boolean;
}

/**
 * Creates a read-only Reviewer adapter backed by Claude Code CLI (`claude -p`).
 * Intentionally avoids `--bare` so Claude subscription OAuth authentication is used.
 */
export function createClaudeReviewer(
  opts: ClaudeReviewerOptions = {},
): ReviewerAdapter {
  return {
    provider: "claude",
    async review(req: ReviewerRequest): Promise<ReviewerResponse> {
      const binName = opts.binary || "claude";
      const binary = await resolveBinary(binName);
      if (!binary) {
        throw new Error(
          `Claude CLI binary "${binName}" not found. Install Claude Code CLI or pass --reviewer codex.`,
        );
      }

      const args: string[] = [
        "-p",
        "--output-format",
        "json",
        "--json-schema",
        JSON.stringify(REVIEW_DECISION_SCHEMA),
        "--permission-mode",
        "plan",
        "--tools",
        "Read,Glob,Grep",
        "--setting-sources",
        "user",
        "--strict-mcp-config",
      ];

      if (opts.model) {
        args.push("--model", assertSafeCliValue(opts.model, "reviewer model"));
      }
      if (req.sessionId) {
        args.push("--resume", assertSafeCliValue(req.sessionId, "session ID"));
      }
      if (opts.extraArgs && opts.extraArgs.length > 0) {
        args.push(...opts.extraArgs);
      }

      const res = await runProc(binary, args, {
        cwd: req.repoPath,
        env: sanitizeSubscriptionEnv(process.env, opts.allowApiKeys),
        stdin: req.prompt,
        timeoutMs: req.timeoutMs,
        onStderrChunk: req.onLog,
      });

      if (res.timedOut) {
        throw new Error(
          `Claude reviewer timed out after ${Math.round(req.timeoutMs / 1000)}s.`,
        );
      }
      if (res.exitCode !== 0) {
        throw new Error(
          `Claude reviewer exited with code ${res.exitCode}: ${res.stderr.trim() || res.stdout.trim()}`,
        );
      }

      const { payload, sessionId } = extractJsonFromEnvelope(res.stdout);
      const decision = parseAndValidateReviewDecision(payload);

      return {
        decision,
        sessionId: sessionId ?? req.sessionId,
        rawOutput: res.stdout,
        durationMs: res.durationMs,
      };
    },
  };
}
