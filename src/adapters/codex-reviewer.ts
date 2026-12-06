import fs from "node:fs/promises";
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

export interface CodexReviewerOptions {
  binary?: string;
  model?: string;
  extraArgs?: string[];
  tempDir: string;
  allowApiKeys?: boolean;
}

/**
 * Creates a read-only Reviewer adapter backed by ChatGPT Codex CLI (`codex exec`).
 */
export function createCodexReviewer(
  opts: CodexReviewerOptions,
): ReviewerAdapter {
  let schemaPathPromise: Promise<string> | undefined;

  async function ensureSchemaFile(): Promise<string> {
    if (!schemaPathPromise) {
      schemaPathPromise = (async () => {
        await fs.mkdir(opts.tempDir, { recursive: true });
        const schemaPath = path.join(opts.tempDir, "review-decision.schema.json");
        await fs.writeFile(
          schemaPath,
          JSON.stringify(REVIEW_DECISION_SCHEMA, null, 2),
          "utf8",
        );
        return schemaPath;
      })();
    }
    return schemaPathPromise;
  }

  return {
    provider: "codex",
    async review(req: ReviewerRequest): Promise<ReviewerResponse> {
      const binName = opts.binary || "codex";
      const binary = await resolveBinary(binName);
      if (!binary) {
        throw new Error(
          `Codex CLI binary "${binName}" not found. Install Codex CLI or pass --reviewer claude.`,
        );
      }

      const schemaPath = await ensureSchemaFile();
      const lastMsgPath = path.join(
        opts.tempDir,
        `codex-round-${req.round}-${Date.now()}.json`,
      );

      const args: string[] = ["exec"];
      if (req.sessionId) {
        args.push(
          "resume",
          assertSafeCliValue(req.sessionId, "session ID"),
          "-c",
          'sandbox_mode="read-only"',
        );
      } else {
        args.push("-s", "read-only", "-C", req.repoPath);
      }

      args.push(
        "--ignore-rules",
        "--output-schema",
        schemaPath,
        "-o",
        lastMsgPath,
        "--json",
      );

      if (opts.model) {
        args.push("--model", assertSafeCliValue(opts.model, "reviewer model"));
      }
      if (opts.extraArgs && opts.extraArgs.length > 0) {
        args.push(...opts.extraArgs);
      }
      args.push("-");

      const res = await runProc(binary, args, {
        cwd: req.repoPath,
        env: sanitizeSubscriptionEnv(process.env, opts.allowApiKeys),
        stdin: req.prompt,
        timeoutMs: req.timeoutMs,
        onStderrChunk: req.onLog,
      });

      if (res.timedOut) {
        throw new Error(
          `Codex reviewer timed out after ${Math.round(req.timeoutMs / 1000)}s.`,
        );
      }
      if (res.exitCode !== 0) {
        throw new Error(
          `Codex reviewer exited with code ${res.exitCode}: ${res.stderr.trim() || res.stdout.trim()}`,
        );
      }

      let sessionId = req.sessionId;
      let fallbackPayload: unknown;
      if (res.stdout.trim()) {
        try {
          const env = extractJsonFromEnvelope(res.stdout);
          if (env.sessionId) sessionId = env.sessionId;
          fallbackPayload = env.payload;
        } catch {
          // Ignore envelope parse error if lastMsgPath contains the structured output
        }
      }

      let lastMsgRaw = "";
      try {
        lastMsgRaw = await fs.readFile(lastMsgPath, "utf8");
      } catch {
        // Fallback to stdout payload if -o file was not written
      } finally {
        await fs.rm(lastMsgPath, { force: true }).catch(() => {});
      }

      const rawToParse = lastMsgRaw.trim() ? lastMsgRaw : fallbackPayload;
      if (rawToParse === undefined) {
        throw new Error(
          `Codex reviewer produced neither an output file nor structured stdout.\nStderr: ${res.stderr}`,
        );
      }

      const decision = parseAndValidateReviewDecision(rawToParse);
      return {
        decision,
        sessionId,
        rawOutput: lastMsgRaw.trim() || res.stdout,
        durationMs: res.durationMs,
      };
    },
  };
}
