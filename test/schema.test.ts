import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractImplementerOutput } from "../src/adapters/grok-implementer.ts";
import {
  extractJsonFromEnvelope,
  parseAndValidateReviewDecision,
} from "../src/schema.ts";

describe("schema & envelope parsing", () => {
  it("parses valid ReviewDecision JSON and markdown code-fenced JSON", () => {
    const valid = {
      verdict: "CHANGES_REQUESTED",
      summary: "Needs error handling",
      findings: [
        { severity: "major", file: "src/app.ts", issue: "Missing try/catch" },
      ],
      next_prompt: "Wrap handler in try/catch",
    };

    const direct = parseAndValidateReviewDecision(JSON.stringify(valid));
    assert.deepEqual(direct, valid);

    const fenced = parseAndValidateReviewDecision(
      "```json\n" + JSON.stringify(valid) + "\n```",
    );
    assert.deepEqual(fenced, valid);
  });

  it("rejects invalid verdicts, severities, and missing fields", () => {
    assert.throws(
      () =>
        parseAndValidateReviewDecision({
          verdict: "MAYBE",
          summary: "ok",
          findings: [],
          next_prompt: "",
        }),
      /Invalid verdict/,
    );

    assert.throws(
      () =>
        parseAndValidateReviewDecision({
          verdict: "APPROVED",
          summary: "ok",
          findings: [{ severity: "blocker", file: "a.ts", issue: "bad" }],
          next_prompt: "",
        }),
      /severity/,
    );

    assert.throws(
      () =>
        parseAndValidateReviewDecision({
          verdict: "APPROVED",
          summary: "ok",
          findings: [],
        }),
      /next_prompt/,
    );
  });

  it("extracts structured_output and session_id from Claude JSON envelope", () => {
    const claudeEnvelope = JSON.stringify({
      type: "result",
      session_id: "claude-sess-123",
      structured_output: {
        verdict: "APPROVED",
        summary: "Looks good",
        findings: [],
        next_prompt: "",
      },
    });

    const env = extractJsonFromEnvelope(claudeEnvelope);
    assert.equal(env.sessionId, "claude-sess-123");
    const decision = parseAndValidateReviewDecision(env.payload);
    assert.equal(decision.verdict, "APPROVED");
  });

  it("extracts thread_id and agent_message from Codex JSONL stream", () => {
    const codexStream = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-abc-99" }),
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "agent_message",
          text: JSON.stringify({
            verdict: "CHANGES_REQUESTED",
            summary: "Fix test",
            findings: [],
            next_prompt: "Fix unit test",
          }),
        },
      }),
    ].join("\n");

    const env = extractJsonFromEnvelope(codexStream);
    assert.equal(env.sessionId, "thread-abc-99");
    const decision = parseAndValidateReviewDecision(env.payload);
    assert.equal(decision.verdict, "CHANGES_REQUESTED");
    assert.equal(decision.next_prompt, "Fix unit test");
  });

  it("extracts implementer output defensively from JSON, JSONL, or plain text", () => {
    const jsonOut = extractImplementerOutput(
      JSON.stringify({ session_id: "grok-1", result: "Implemented middleware" }),
    );
    assert.equal(jsonOut.sessionId, "grok-1");
    assert.equal(jsonOut.summary, "Implemented middleware");

    const plainOut = extractImplementerOutput("Done editing files.");
    assert.equal(plainOut.summary, "Done editing files.");
  });
});
