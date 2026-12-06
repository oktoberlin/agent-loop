import { createClaudeImplementer } from "./claude-implementer.ts";
import { createClaudeReviewer } from "./claude-reviewer.ts";
import { createCodexImplementer } from "./codex-implementer.ts";
import { createCodexReviewer } from "./codex-reviewer.ts";
import { createGrokImplementer } from "./grok-implementer.ts";
import { createGrokReviewer } from "./grok-reviewer.ts";
import {
  createMockImplementer,
  createMockReviewer,
  type MockScenario,
} from "./mock-adapters.ts";
import type {
  ImplementerAdapter,
  ReviewerAdapter,
  RunConfig,
} from "../types.ts";

/**
 * Instantiates any supported Reviewer <-> Implementer adapter pair.
 */
export function buildAdapters(
  config: RunConfig,
  tempDir: string,
): { reviewer: ReviewerAdapter; implementer: ImplementerAdapter } {
  const scenario = (config.mockScenario || "default") as MockScenario;

  let reviewer: ReviewerAdapter;
  switch (config.reviewer) {
    case "codex":
      reviewer = createCodexReviewer({
        model: config.reviewerModel,
        extraArgs: config.reviewerExtraArgs,
        tempDir,
        allowApiKeys: config.allowApiKeys,
      });
      break;
    case "claude":
      reviewer = createClaudeReviewer({
        model: config.reviewerModel,
        extraArgs: config.reviewerExtraArgs,
        allowApiKeys: config.allowApiKeys,
      });
      break;
    case "grok":
    case "cursor-agent":
      reviewer = createGrokReviewer({
        provider: config.reviewer,
        model: config.reviewerModel,
        extraArgs: config.reviewerExtraArgs,
        allowApiKeys: config.allowApiKeys,
        unsafeNoSandbox: config.unsafeNoSandbox,
      });
      break;
    case "mock":
      reviewer = createMockReviewer(scenario);
      break;
    default:
      throw new Error(`Unsupported reviewer "${String(config.reviewer)}".`);
  }

  let implementer: ImplementerAdapter;
  switch (config.implementer) {
    case "grok":
    case "cursor-agent":
      implementer = createGrokImplementer({
        provider: config.implementer,
        model: config.implementerModel,
        maxTurns: config.maxImplementerTurns,
        extraArgs: config.implementerExtraArgs,
        allowApiKeys: config.allowApiKeys,
        unsafeNoSandbox: config.unsafeNoSandbox,
      });
      break;
    case "claude":
      implementer = createClaudeImplementer({
        model: config.implementerModel,
        extraArgs: config.implementerExtraArgs,
        allowApiKeys: config.allowApiKeys,
      });
      break;
    case "codex":
      implementer = createCodexImplementer({
        model: config.implementerModel,
        extraArgs: config.implementerExtraArgs,
        tempDir,
        allowApiKeys: config.allowApiKeys,
      });
      break;
    case "mock":
      implementer = createMockImplementer(scenario);
      break;
    default:
      throw new Error(
        `Unsupported implementer "${String(config.implementer)}".`,
      );
  }

  return { reviewer, implementer };
}
