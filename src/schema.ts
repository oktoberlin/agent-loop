import type {
  FindingSeverity,
  ReviewDecision,
  ReviewFinding,
  ReviewVerdict,
} from "./types.ts";

const VALID_VERDICTS = new Set<string>([
  "APPROVED",
  "CHANGES_REQUESTED",
  "BLOCKED",
]);

const VALID_SEVERITIES = new Set<string>(["critical", "major", "minor"]);

export const REVIEW_DECISION_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary", "findings", "next_prompt"],
  properties: {
    verdict: {
      type: "string",
      enum: ["APPROVED", "CHANGES_REQUESTED", "BLOCKED"],
    },
    summary: {
      type: "string",
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "file", "issue"],
        properties: {
          severity: {
            type: "string",
            enum: ["critical", "major", "minor"],
          },
          file: {
            type: "string",
          },
          issue: {
            type: "string",
          },
        },
      },
    },
    next_prompt: {
      type: "string",
    },
  },
} as const;

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }
  return trimmed;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

/**
 * Parses and validates a ReviewDecision from raw JSON text or an already-parsed object.
 */
export function parseAndValidateReviewDecision(input: unknown): ReviewDecision {
  let parsed: unknown = input;
  if (typeof input === "string") {
    const cleaned = stripCodeFences(input);
    if (!cleaned) {
      throw new Error("Review decision response is empty.");
    }
    try {
      parsed = JSON.parse(cleaned);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSON in review decision: ${msg}`);
    }
  }

  if (!isPlainObject(parsed)) {
    throw new Error("Review decision must be a JSON object.");
  }

  const verdict = parsed.verdict;
  if (typeof verdict !== "string" || !VALID_VERDICTS.has(verdict)) {
    throw new Error(
      `Invalid verdict "${String(verdict)}". Expected APPROVED, CHANGES_REQUESTED, or BLOCKED.`,
    );
  }

  const summary = parsed.summary;
  if (typeof summary !== "string") {
    throw new Error('Review decision "summary" must be a string.');
  }

  const rawFindings = parsed.findings;
  if (!Array.isArray(rawFindings)) {
    throw new Error('Review decision "findings" must be an array.');
  }

  const findings: ReviewFinding[] = rawFindings.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new Error(`findings[${idx}] must be an object.`);
    }
    const severity = item.severity;
    if (typeof severity !== "string" || !VALID_SEVERITIES.has(severity)) {
      throw new Error(
        `findings[${idx}].severity "${String(severity)}" must be critical, major, or minor.`,
      );
    }
    if (typeof item.file !== "string") {
      throw new Error(`findings[${idx}].file must be a string.`);
    }
    if (typeof item.issue !== "string") {
      throw new Error(`findings[${idx}].issue must be a string.`);
    }
    return {
      severity: severity as FindingSeverity,
      file: item.file,
      issue: item.issue,
    };
  });

  const nextPrompt = parsed.next_prompt;
  if (typeof nextPrompt !== "string") {
    throw new Error('Review decision "next_prompt" must be a string.');
  }

  return {
    verdict: verdict as ReviewVerdict,
    summary,
    findings,
    next_prompt: nextPrompt,
  };
}

function extractCodexTextFromItem(item: Record<string, unknown>): string | undefined {
  if (typeof item.text === "string") {
    return item.text;
  }
  if (Array.isArray(item.content)) {
    const texts: string[] = [];
    for (const part of item.content) {
      if (isPlainObject(part) && typeof part.text === "string") {
        texts.push(part.text);
      }
    }
    if (texts.length > 0) {
      return texts.join("\n");
    }
  }
  return undefined;
}

/**
 * Extracts structured payload and optional session ID from Claude JSON or Codex JSONL CLI output.
 */
export function extractJsonFromEnvelope(rawStdout: string): {
  payload: unknown;
  sessionId?: string;
} {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    throw new Error("CLI produced empty stdout.");
  }

  // Try single JSON document first (e.g., Claude --output-format json)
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

      if (parsed.structured_output !== undefined) {
        return { payload: parsed.structured_output, sessionId };
      }
      if (parsed.result !== undefined) {
        return { payload: parsed.result, sessionId };
      }
      if (typeof parsed.text === "string" && parsed.verdict === undefined) {
        return { payload: parsed.text, sessionId };
      }
      return { payload: parsed, sessionId };
    }
    if (Array.isArray(parsed)) {
      let sessionId: string | undefined;
      let resultPayload: unknown;
      for (const entry of parsed) {
        if (isPlainObject(entry)) {
          if (typeof entry.session_id === "string") {
            sessionId = entry.session_id;
          }
          if (entry.structured_output !== undefined) {
            resultPayload = entry.structured_output;
          } else if (entry.result !== undefined) {
            resultPayload = entry.result;
          }
        }
      }
      if (resultPayload !== undefined) {
        return { payload: resultPayload, sessionId };
      }
    }
  } catch {
    // Fall through to JSONL line-by-line parsing (e.g., Codex --json)
  }

  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let sessionId: string | undefined;
  let lastMessagePayload: unknown;

  for (const line of lines) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(event)) {
      continue;
    }
    if (typeof event.thread_id === "string") {
      sessionId = event.thread_id;
    }
    if (typeof event.session_id === "string") {
      sessionId = event.session_id;
    }
    if (typeof event.sessionId === "string") {
      sessionId = event.sessionId;
    }
    if (event.structured_output !== undefined) {
      lastMessagePayload = event.structured_output;
      continue;
    }
    if (event.result !== undefined) {
      lastMessagePayload = event.result;
      continue;
    }
    if (event.type === "item.completed" && isPlainObject(event.item)) {
      const item = event.item;
      if (item.type === "agent_message" || item.type === "message") {
        const text = extractCodexTextFromItem(item);
        if (text !== undefined) {
          lastMessagePayload = text;
        }
      }
    }
  }

  if (lastMessagePayload !== undefined) {
    return { payload: lastMessagePayload, sessionId };
  }

  return { payload: trimmed, sessionId };
}
