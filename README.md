# `agent-loop`

**Make your existing ChatGPT, Claude, and Grok Build subscriptions review each other — zero API token bills.**

[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](#requirements)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-blue)](#architecture)
[![License: MIT](https://img.shields.io/badge/license-MIT-lightgrey)](./LICENSE)

Most developers already pay for two AI subscriptions (e.g. **ChatGPT Plus/Pro**, **Claude Pro/Max**, or **Grok Build / Cursor**), yet multi-agent orchestrators usually force you onto pay-per-token API keys. `agent-loop` wires the official subscription-backed CLIs (`codex`, `claude`, `grok`, `cursor-agent`) into an automated **Plan → Implement → Test → Review → Fix** loop with git checkpoints and deterministic test gating.

---

## Why `agent-loop`?

| Approach | Billing Model | Blind-Spot Catching | Safety & Rollback |
| --- | --- | --- | --- |
| **Single Coding Agent** | Subscription | Self-review only (misses own mistakes) | Manual git reset |
| **API Multi-Agent Frameworks** | Extra per-token API fees | Dual-model | Varies |
| **`agent-loop`** | **Uses your existing subscriptions** | **Cross-family adversarial review** | **Per-round git snapshots + test gate** |

---

## How It Works

```mermaid
flowchart TD
    Goal["agent-loop &quot;Add JWT refresh middleware&quot;"] --> Plan["Round 0 — Read-only Reviewer (codex / claude / grok)"]
    Plan -->|"Structured JSON: next_prompt"| Impl["Round K — Implementer edits repo"]
    Impl --> Test{"--test-cmd configured?"}
    Test -->|yes| RunTest["Run tests & capture output tail"]
    Test -->|no| Snap["Git snapshot ref: refs/agent-loop/run-id/round-K"]
    RunTest --> Snap
    Snap --> Diff["Compute bounded diff + stall check"]
    Diff --> Review["Read-only Reviewer evaluates diff & tests"]
    Review -->|"APPROVED + tests pass"| Done["Complete ✔"]
    Review -->|"APPROVED but tests fail"| Override["Test Gate Override -> CHANGES_REQUESTED"]
    Review -->|"CHANGES_REQUESTED"| Loop{"round < maxRounds?"}
    Override --> Loop
    Loop -->|yes| Impl
    Loop -->|no| Stop["Stop cleanly + rollback command"]
```

---

## 30-Second Quickstart

### 1. Try it instantly or install globally (requires Node.js `>=20.0.0` and Git)

Run the 2-second safe playground with zero installation:

```bash
npx @oktoberlin/agent-loop demo
```

Or install globally from npm (or GitHub):

```bash
npm install -g @oktoberlin/agent-loop
# or: npm install -g github:oktoberlin/agent-loop
```

### 2. Check your CLIs & run the safe 2-second playground

```bash
agent-loop doctor   # Checks codex, claude, grok, cursor-agent & login status
agent-loop demo     # Runs a safe offline sandbox loop in /tmp (add --live for real CLIs)
```

### 3. Save your default pair & run in any git repo

```bash
agent-loop init     # Interactive wizard: picks Reviewer, Implementer & test command
cd /path/to/your/project
agent-loop "Implement rate limiting middleware with unit tests"
```

---

## Supported Subscription Pairings

Any installed CLI can act as either **Reviewer** (read-only sandbox/plan mode) or **Implementer**:

| Pairing | Reviewer (`--reviewer`) | Implementer (`--implementer`) | Great For |
| --- | --- | --- | --- |
| **ChatGPT ⇄ Grok Build** | `codex` | `grok` (`--implementer-model grok-4.7`) | Deep architecture review + fast Grok 4.7 implementation |
| **Claude ⇄ Grok Build** | `claude` | `grok` (`--implementer-model grok-4.7`) | Claude code taste + Grok 4.7 execution |
| **Claude ⇄ ChatGPT** | `claude` | `codex` | Cross-checking between Anthropic & OpenAI subscriptions |
| **Grok Build ⇄ Claude** | `grok` | `claude` | Using Grok as planner/reviewer for Claude Code |

Explicit pairing example:

```bash
agent-loop run \
  --repo ./my-app \
  --reviewer codex \
  --implementer grok \
  --implementer-model grok-4.7 \
  --test-cmd "npm test" \
  --max-rounds 5 \
  --goal "Add pagination to GET /users with tests"
```

---

## Safety Guardrails

- **Untrusted Repo Protection:** Project-local `./agent-loop.json` files can only set non-executing preferences (`reviewer`, `implementer`, `maxRounds`, etc.). Shell commands (`testCmd`) and CLI flag overrides (`*ExtraArgs`) are ignored unless you explicitly pass `--trust-project-config`.
- **Isolated Read-Only Reviewers:** Reviewers run in read-only sandbox/plan mode with repo-local hooks, `.mcp.json`, and project `.rules` disabled (`--setting-sources user --strict-mcp-config` for Claude; `--ignore-rules` for Codex).
- **Subscription Billing Protection:** Ambient API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `XAI_API_KEY`, `CURSOR_API_KEY`) are stripped from child CLIs by default so runs stay on your flat-rate subscriptions (pass `--allow-api-keys` to opt in).
- **Test Gate Override:** If `--test-cmd` fails, `agent-loop` automatically overrides a premature `APPROVED` verdict back to `CHANGES_REQUESTED` with the failing test output attached.
- **Dedicated Branch + Non-Destructive Snapshots:** Creates `agent-loop/<run-id>` (opt out with `--no-branch`), snapshots every round into `refs/agent-loop/<run-id>/round-N` using a private temporary `GIT_INDEX_FILE`, tracks your **best green snapshot**, and optionally auto-restores it on regression (`--auto-rollback-regression`).
- **Smart Stall & Oscillation Protection:**
  - Stops after 2 consecutive empty-diff rounds.
  - Detects **A → B → A oscillation** when a round returns to an earlier round's exact git `treeHash`.
  - Fingerprints failing `--test-cmd` output (ignoring timestamps/durations): injects a **Strategy Reset** prompt after 2 identical failures and stops cleanly after 3.
- **Resume Stalled / Maxed-Out Runs:** Continue any stopped run from its last checkpoint (or rewind with `--from-round N`) with `--hint "..."` instead of starting over.
- **Human-in-the-Loop:** Pass `--pause` to confirm each prompt before sending it to the Implementer (recommended on untrusted repositories).
- **Private External Store:** All manifests, prompts, diffs, and logs live outside your repo in `~/.agent-loop/runs/<run-id>/` with `0700`/`0600` permissions (override via `AGENT_LOOP_HOME`).

---

## CLI Reference

```text
agent-loop init                                    Interactive setup wizard
agent-loop doctor                                  Verify installed CLIs & subscription login
agent-loop demo [--live]                           Run an isolated sandbox demo in /tmp
agent-loop "<goal>"                                Shorthand run in current repo using saved config
agent-loop run [<goal>] [options]                  Run with explicit flags
agent-loop resume [<run-id>|latest] [options]      Continue a stopped run (--extra-rounds, --from-round, --hint)
agent-loop runs                                    List recorded runs
agent-loop inspect [<run-id>|latest] [--round N]   Inspect prompts, diffs, tests & findings
agent-loop rollback <run-id> [--round <n|base>]    Restore repo cleanly to any snapshot
```

### Layered Configuration

Defaults merge automatically in this order (CLI flags always win):
1. `~/.agent-loop/config.json` (global defaults, created by `agent-loop init`)
2. `./agent-loop.json` (project-specific defaults)
3. `--config <path>` (explicit JSON config file)

Example `agent-loop.json`:

```json
{
  "reviewer": "codex",
  "implementer": "grok",
  "implementerModel": "grok-4.7",
  "testCmd": "npm test",
  "maxRounds": 5,
  "maxImplementerTurns": 25,
  "keepReviewerSession": true
}
```

---

## FAQ

**Does this use API keys?**  
No. It invokes the official subscription-authenticated CLIs (`codex`, `claude`, `grok`, `cursor-agent`) directly. Be mindful of your plan's rolling usage limits — `--max-rounds 5` and stall detection keep runs bounded.

**How do I undo everything a run did?**  
Run `agent-loop rollback <run-id> --round base` (a pre-rollback safety snapshot is also saved automatically).

**How do I run tests on `agent-loop` itself?**  
```bash
npm test
```
