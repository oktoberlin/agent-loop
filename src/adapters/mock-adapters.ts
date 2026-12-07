import fs from "node:fs/promises";
import path from "node:path";
import type {
  ImplementerAdapter,
  ImplementerRequest,
  ImplementerResponse,
  ReviewerAdapter,
  ReviewerRequest,
  ReviewerResponse,
} from "../types.ts";

export type MockScenario =
  | "default"
  | "premature-approve"
  | "stall"
  | "blocked"
  | "oscillate"
  | "repeat-fail"
  | "regression";

/**
 * Deterministic in-process mock Reviewer for offline testing.
 */
export function createMockReviewer(
  scenario: MockScenario = "default",
): ReviewerAdapter {
  return {
    provider: "mock",
    async review(req: ReviewerRequest): Promise<ReviewerResponse> {
      const sessionId = req.sessionId || "mock-reviewer-session-1";

      if (req.round === 0) {
        const decision = {
          verdict: "CHANGES_REQUESTED" as const,
          summary: "Mock Round 0 plan: implement app.txt and verify.",
          findings: [],
          next_prompt: "Create app.txt containing the expected implementation.",
        };
        return {
          decision,
          sessionId,
          rawOutput: JSON.stringify(decision),
          durationMs: 5,
        };
      }

      if (scenario === "blocked") {
        const decision = {
          verdict: "BLOCKED" as const,
          summary: "Mock reviewer detected a blocking external requirement.",
          findings: [
            {
              severity: "critical" as const,
              file: "app.txt",
              issue: "Missing external credential required to proceed.",
            },
          ],
          next_prompt: "",
        };
        return {
          decision,
          sessionId,
          rawOutput: JSON.stringify(decision),
          durationMs: 5,
        };
      }

      if (scenario === "premature-approve") {
        const decision = {
          verdict: "APPROVED" as const,
          summary: "Mock reviewer approves prematurely on Round " + req.round,
          findings: [],
          next_prompt: "",
        };
        return {
          decision,
          sessionId,
          rawOutput: JSON.stringify(decision),
          durationMs: 5,
        };
      }

      if (scenario === "stall") {
        const decision = {
          verdict: "CHANGES_REQUESTED" as const,
          summary: "Still waiting for changes in app.txt.",
          findings: [
            {
              severity: "major" as const,
              file: "app.txt",
              issue: "Expected file edits were not applied.",
            },
          ],
          next_prompt: "Please modify app.txt to include fixed.",
        };
        return {
          decision,
          sessionId,
          rawOutput: JSON.stringify(decision),
          durationMs: 5,
        };
      }

      if (scenario === "oscillate") {
        const decision = {
          verdict: "CHANGES_REQUESTED" as const,
          summary: `Round ${req.round} did not resolve both constraints simultaneously.`,
          findings: [
            {
              severity: "major" as const,
              file: "app.txt",
              issue: "Implementation keeps flipping between state-A and state-B.",
            },
          ],
          next_prompt:
            req.round % 2 === 1
              ? "Switch app.txt to state-B."
              : "Switch app.txt back to state-A.",
        };
        return {
          decision,
          sessionId,
          rawOutput: JSON.stringify(decision),
          durationMs: 5,
        };
      }

      if (scenario === "repeat-fail") {
        const decision = {
          verdict: "CHANGES_REQUESTED" as const,
          summary: `Tests still failing on round ${req.round}.`,
          findings: [
            {
              severity: "critical" as const,
              file: "app.txt",
              issue: "Test failure persists across rounds.",
            },
          ],
          next_prompt: `Try another fix for app.txt (attempt ${req.round + 1}).`,
        };
        return {
          decision,
          sessionId,
          rawOutput: JSON.stringify(decision),
          durationMs: 5,
        };
      }

      if (scenario === "regression") {
        if (req.round === 1) {
          const decision = {
            verdict: "CHANGES_REQUESTED" as const,
            summary: "Tests pass; polish formatting in app.txt.",
            findings: [
              {
                severity: "minor" as const,
                file: "app.txt",
                issue: "Normalize output string.",
              },
            ],
            next_prompt: "Refactor app.txt cleanly.",
          };
          return {
            decision,
            sessionId,
            rawOutput: JSON.stringify(decision),
            durationMs: 5,
          };
        }
        if (req.round === 2) {
          const decision = {
            verdict: "CHANGES_REQUESTED" as const,
            summary: "Round 2 regressed tests and was rolled back.",
            findings: [
              {
                severity: "critical" as const,
                file: "app.txt",
                issue: "Refactor broke verification.",
              },
            ],
            next_prompt: "Keep fixed in app.txt and finish cleanly.",
          };
          return {
            decision,
            sessionId,
            rawOutput: JSON.stringify(decision),
            durationMs: 5,
          };
        }
        const decision = {
          verdict: "APPROVED" as const,
          summary: "Recovered from regression and all tests pass.",
          findings: [],
          next_prompt: "",
        };
        return {
          decision,
          sessionId,
          rawOutput: JSON.stringify(decision),
          durationMs: 5,
        };
      }

      // Default scenario: Round 1 requests fix, Round >= 2 approves
      if (req.round === 1) {
        const decision = {
          verdict: "CHANGES_REQUESTED" as const,
          summary: "Round 1 implementation has a bug that needs fixing.",
          findings: [
            {
              severity: "major" as const,
              file: "app.txt",
              issue: "app.txt contains v1-buggy instead of fixed.",
            },
          ],
          next_prompt: 'Update app.txt so it contains "fixed".',
        };
        return {
          decision,
          sessionId,
          rawOutput: JSON.stringify(decision),
          durationMs: 5,
        };
      }

      const decision = {
        verdict: "APPROVED" as const,
        summary: "All requirements met and verified.",
        findings: [],
        next_prompt: "",
      };
      return {
        decision,
        sessionId,
        rawOutput: JSON.stringify(decision),
        durationMs: 5,
      };
    },
  };
}

/**
 * Deterministic in-process mock Implementer for offline testing.
 */
export function createMockImplementer(
  scenario: MockScenario = "default",
): ImplementerAdapter {
  return {
    provider: "mock",
    async implement(req: ImplementerRequest): Promise<ImplementerResponse> {
      const targetFile = path.join(req.repoPath, "app.txt");

      if (scenario === "stall") {
        return {
          summary: `Mock implementer (stall) made no edits on round ${req.round}.`,
          sessionId: "mock-impl-1",
          rawOutput: "no-op",
          exitCode: 0,
          durationMs: 5,
        };
      }

      if (scenario === "oscillate") {
        const stateVal = req.round % 2 === 1 ? "state-A\n" : "state-B\n";
        await fs.writeFile(targetFile, stateVal, "utf8");
        return {
          summary: `Wrote ${stateVal.trim()} on round ${req.round}.`,
          sessionId: "mock-impl-1",
          rawOutput: `wrote ${stateVal.trim()}`,
          exitCode: 0,
          durationMs: 5,
        };
      }

      if (scenario === "repeat-fail") {
        await fs.writeFile(
          targetFile,
          `// attempt ${req.round}\nv1-buggy\n`,
          "utf8",
        );
        return {
          summary: `Attempt ${req.round} wrote v1-buggy.`,
          sessionId: "mock-impl-1",
          rawOutput: `attempt ${req.round}`,
          exitCode: 0,
          durationMs: 5,
        };
      }

      if (scenario === "regression") {
        if (req.round === 1) {
          await fs.writeFile(targetFile, "fixed\n", "utf8");
          return {
            summary: "Round 1 wrote fixed.",
            sessionId: "mock-impl-1",
            rawOutput: "wrote fixed",
            exitCode: 0,
            durationMs: 5,
          };
        }
        if (req.round === 2) {
          await fs.writeFile(targetFile, "broken\n", "utf8");
          return {
            summary: "Round 2 accidentally broke app.txt.",
            sessionId: "mock-impl-1",
            rawOutput: "wrote broken",
            exitCode: 0,
            durationMs: 5,
          };
        }
        await fs.writeFile(targetFile, "fixed-clean\n", "utf8");
        return {
          summary: "Round 3 wrote fixed-clean.",
          sessionId: "mock-impl-1",
          rawOutput: "wrote fixed-clean",
          exitCode: 0,
          durationMs: 5,
        };
      }

      if (req.round === 1) {
        await fs.writeFile(targetFile, "v1-buggy\n", "utf8");
        return {
          summary: "Created app.txt with initial v1-buggy implementation.",
          sessionId: "mock-impl-1",
          rawOutput: "wrote app.txt (v1-buggy)",
          exitCode: 0,
          durationMs: 5,
        };
      }

      await fs.writeFile(targetFile, "fixed\n", "utf8");
      return {
        summary: "Updated app.txt to fixed.",
        sessionId: "mock-impl-1",
        rawOutput: "wrote app.txt (fixed)",
        exitCode: 0,
        durationMs: 5,
      };
    },
  };
}
