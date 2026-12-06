const API_KEY_ENV_VARS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "XAI_API_KEY",
  "CURSOR_API_KEY",
] as const;

export function assertSafeRunId(runId: string): string {
  const trimmed = runId.trim();
  if (
    !trimmed ||
    trimmed.length > 80 ||
    trimmed.startsWith(".") ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    !/^[a-zA-Z0-9._-]+$/.test(trimmed)
  ) {
    throw new Error(`Invalid run ID "${runId}".`);
  }
  return trimmed;
}

export function assertSafeRoundArg(round: string): string {
  const trimmed = round.trim();
  if (!/^(base|[1-9][0-9]{0,3})$/.test(trimmed)) {
    throw new Error(
      `Invalid --round "${round}". Expected "base" or a positive integer.`,
    );
  }
  return trimmed;
}

export function assertSafeSnapshotRef(refName: string): string {
  const trimmed = refName.trim();
  if (
    !trimmed.startsWith("refs/agent-loop/") ||
    trimmed.length > 160 ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    !/^refs\/agent-loop\/[a-zA-Z0-9._/-]+$/.test(trimmed)
  ) {
    throw new Error(`Invalid snapshot ref "${refName}".`);
  }
  return trimmed;
}

export function assertSafeCliValue(value: string, label: string): string {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed.startsWith("-") ||
    !/^[a-zA-Z0-9._:@/-]+$/.test(trimmed)
  ) {
    throw new Error(`Unsafe or invalid ${label} value "${value}".`);
  }
  return trimmed;
}

export function sanitizeSubscriptionEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  allowApiKeys = false,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (!allowApiKeys) {
    for (const key of API_KEY_ENV_VARS) {
      delete env[key];
    }
  }
  return env;
}
