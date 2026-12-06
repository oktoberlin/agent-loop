import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

export interface GrokReviewerOptions {
  provider: "grok" | "cursor-agent";
  binary?: string;
  model?: string;
  extraArgs?: string[];
  allowApiKeys?: boolean;
  unsafeNoSandbox?: boolean;
}

/**
 * Creates a read-only Reviewer adapter backed by Grok Build CLI (`grok` or unified `cursor-agent`).
 */
export function createGrokReviewer(
  opts: GrokReviewerOptions,
): ReviewerAdapter {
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
    async review(req: ReviewerRequest): Promise<ReviewerResponse> {
      const defaultBin = opts.provider === "grok" ? "grok" : "cursor-agent";
      const binName = opts.binary || defaultBin;
      const binary = await resolveBinary(binName);
      if (!binary) {
        const installHint =
          opts.provider === "grok"
            ? "Install Grok Build CLI: curl -fsSL https://grok.com/product/build/install.sh | bash && grok login"
            : "Install Cursor Agent CLI: curl -sS https://cursor.com/install | bash && cursor-agent login";
        throw new Error(
          `Reviewer CLI binary "${binName}" not found. ${installHint}`,
        );
      }

      const useUnifiedGrok = await isUnifiedGrokBinary(binary);
      const env = sanitizeSubscriptionEnv(process.env, opts.allowApiKeys);
      const args: string[] = [];
      let promptTempDir: string | undefined;

      try {
        if (useUnifiedGrok) {
          env.GROK_DISABLE_AUTOUPDATER = "1";
          promptTempDir = await fs.mkdtemp(
            path.join(os.tmpdir(), "agent-loop-grok-review-"),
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
            "--json-schema",
            JSON.stringify(REVIEW_DECISION_SCHEMA),
            "--permission-mode",
            "plan",
            "--tools",
            "Read,Glob,Grep",
          );
          if (!opts.unsafeNoSandbox) {
            args.push("--sandbox", "enabled");
          }
          if (opts.model) {
            args.push("--model", assertSafeCliValue(opts.model, "reviewer model"));
          }
          if (req.sessionId) {
            args.push("--resume", assertSafeCliValue(req.sessionId, "session ID"));
          }
          if (opts.extraArgs && opts.extraArgs.length > 0) {
            args.push(...opts.extraArgs);
          }
        } else {
          args.push("-p", "--output-format", "json", "--mode=plan", "--trust");
          if (opts.model) {
            args.push("--model", assertSafeCliValue(opts.model, "reviewer model"));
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
          onStderrChunk: req.onLog,
        });

        if (res.timedOut) {
          throw new Error(
            `Reviewer (${opts.provider}) timed out after ${Math.round(req.timeoutMs / 1000)}s.`,
          );
        }
        if (res.exitCode !== 0) {
          throw new Error(
            `Reviewer (${opts.provider}) exited with code ${res.exitCode}: ${res.stderr.trim() || res.stdout.trim()}`,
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
      } finally {
        if (promptTempDir) {
          await fs.rm(promptTempDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    },
  };
}
