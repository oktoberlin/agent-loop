export type ProviderName =
  | "codex"
  | "claude"
  | "grok"
  | "cursor-agent"
  | "mock";
export type ReviewerProvider = ProviderName;
export type ImplementerProvider = ProviderName;
export type ReviewVerdict = "APPROVED" | "CHANGES_REQUESTED" | "BLOCKED";
export type FindingSeverity = "critical" | "major" | "minor";

export interface ReviewFinding {
  severity: FindingSeverity;
  file: string;
  issue: string;
}

export interface ReviewDecision {
  verdict: ReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
  next_prompt: string;
}

export interface ReviewerResponse {
  decision: ReviewDecision;
  sessionId?: string;
  rawOutput: string;
  durationMs: number;
}

export interface ImplementerResponse {
  summary: string;
  sessionId?: string;
  rawOutput: string;
  exitCode: number;
  durationMs: number;
}

export interface TestRunResult {
  command: string;
  exitCode: number;
  passed: boolean;
  outputTail: string;
  durationMs: number;
}

export interface GitSnapshot {
  refName: string;
  commitHash: string;
  treeHash: string;
}

export interface BoundedDiff {
  stat: string;
  diff: string;
  truncated: boolean;
  totalBytes: number;
  isEmpty: boolean;
  changedFiles: string[];
}

export interface RoundRecord {
  round: number;
  promptSent: string;
  implementer?: {
    summary: string;
    exitCode: number;
    durationMs: number;
    sessionId?: string;
  };
  testResult?: TestRunResult;
  snapshot?: GitSnapshot;
  rolledBackRegressionToRound?: number;
  diffSummary?: {
    isEmpty: boolean;
    totalBytes: number;
    truncated: boolean;
    changedFiles: string[];
  };
  review: {
    decision: ReviewDecision;
    overriddenByTestGate?: boolean;
    durationMs: number;
    sessionId?: string;
  };
}

export type RunStatus =
  | "running"
  | "approved"
  | "blocked"
  | "stalled"
  | "max_rounds_reached"
  | "failed";

export interface RunConfig {
  repo: string;
  goal: string;
  reviewer: ReviewerProvider;
  reviewerModel?: string;
  reviewerExtraArgs?: string[];
  implementer: ImplementerProvider;
  implementerModel?: string;
  implementerExtraArgs?: string[];
  maxRounds: number;
  maxImplementerTurns: number;
  testCmd?: string;
  timeoutMin: number;
  maxDiffBytes: number;
  keepReviewerSession: boolean;
  allowDirty: boolean;
  noBranch: boolean;
  verbose: boolean;
  pauseBetweenRounds?: boolean;
  autoRollbackOnRegression?: boolean;
  trustProjectConfig?: boolean;
  allowApiKeys?: boolean;
  unsafeNoSandbox?: boolean;
  mockScenario?: string;
}

export interface RunManifest {
  runId: string;
  createdAt: string;
  updatedAt: string;
  status: RunStatus;
  stopReason?: string;
  repoRoot: string;
  originalBranch: string;
  workingBranch?: string;
  baseSnapshot: GitSnapshot;
  bestSnapshot?: {
    round: number;
    refName: string;
    commitHash: string;
    treeHash: string;
    reason: string;
  };
  reviewerSessionId?: string;
  implementerSessionId?: string;
  config: RunConfig;
  rounds: RoundRecord[];
}

export interface ReviewerRequest {
  repoPath: string;
  prompt: string;
  timeoutMs: number;
  sessionId?: string;
  round: number;
  onLog?: (line: string) => void;
}

export interface ReviewerAdapter {
  readonly provider: ReviewerProvider;
  review(req: ReviewerRequest): Promise<ReviewerResponse>;
}

export interface ImplementerRequest {
  repoPath: string;
  prompt: string;
  timeoutMs: number;
  maxTurns: number;
  sessionId?: string;
  round: number;
  onLog?: (line: string) => void;
}

export interface ImplementerAdapter {
  readonly provider: ImplementerProvider;
  implement(req: ImplementerRequest): Promise<ImplementerResponse>;
}

export type OrchestratorStepKind =
  | "plan"
  | "implement"
  | "test"
  | "snapshot"
  | "review";

export type OrchestratorEvent =
  | {
      type: "run_start";
      runId: string;
      repoRoot: string;
      workingBranch?: string;
      baseRef: string;
      config: RunConfig;
    }
  | {
      type: "step_start";
      round: number;
      maxRounds: number;
      step: OrchestratorStepKind;
      provider?: ProviderName;
      model?: string;
      label: string;
    }
  | {
      type: "step_end";
      round: number;
      step: OrchestratorStepKind;
      ok: boolean;
      durationMs: number;
      summary: string;
    }
  | {
      type: "round_summary";
      round: number;
      maxRounds: number;
      decision: ReviewDecision;
      overriddenByTestGate?: boolean;
      changedFiles?: string[];
      testPassed?: boolean;
    };
