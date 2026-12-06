import { resolveBinary, runProc } from "./proc.ts";

export interface DoctorCheckResult {
  name: string;
  role: string;
  installed: boolean;
  binaryPath?: string;
  version?: string;
  authenticated?: boolean;
  authDetails: string;
  hint?: string;
}

async function getVersionLine(binary: string, args = ["--version"]): Promise<string> {
  const res = await runProc(binary, args, { timeoutMs: 8000 });
  const text = (res.stdout || res.stderr).trim();
  return text.split(/\r?\n/)[0]?.trim() || "(unknown version)";
}

export async function runDoctorChecks(): Promise<DoctorCheckResult[]> {
  const results: DoctorCheckResult[] = [];

  // 1. Node.js
  results.push({
    name: "node",
    role: "Runtime",
    installed: true,
    binaryPath: process.execPath,
    version: process.version,
    authenticated: true,
    authDetails: "ready",
  });

  // 2. Git
  const gitBin = await resolveBinary("git");
  results.push({
    name: "git",
    role: "Checkpoints",
    installed: Boolean(gitBin),
    binaryPath: gitBin ?? undefined,
    version: gitBin ? await getVersionLine(gitBin) : undefined,
    authenticated: Boolean(gitBin),
    authDetails: gitBin ? "ready" : "missing",
    hint: gitBin ? undefined : "Install Git (xcode-select --install).",
  });

  // 3. Codex CLI (ChatGPT subscription Reviewer)
  const codexBin = await resolveBinary("codex");
  if (codexBin) {
    const version = await getVersionLine(codexBin);
    const authRes = await runProc(codexBin, ["login", "status"], { timeoutMs: 8000 });
    const authText = (authRes.stdout || authRes.stderr).trim();
    const loggedIn =
      authRes.exitCode === 0 && /logged in/i.test(authText);
    results.push({
      name: "codex",
      role: "Reviewer (ChatGPT)",
      installed: true,
      binaryPath: codexBin,
      version,
      authenticated: loggedIn,
      authDetails: authText || (loggedIn ? "logged in" : "not logged in"),
      hint: loggedIn ? undefined : "Run: codex login",
    });
  } else {
    results.push({
      name: "codex",
      role: "Reviewer (ChatGPT)",
      installed: false,
      authenticated: false,
      authDetails: "not installed",
      hint: "Install Codex CLI and run: codex login",
    });
  }

  // 4. Claude CLI (Claude subscription Reviewer)
  const claudeBin = await resolveBinary("claude");
  if (claudeBin) {
    const version = await getVersionLine(claudeBin);
    const authRes = await runProc(claudeBin, ["auth", "status"], { timeoutMs: 8000 });
    const authText = (authRes.stdout || authRes.stderr).trim();
    let loggedIn = false;
    let authDetails = authText;
    try {
      const parsed = JSON.parse(authText) as { loggedIn?: boolean; authMethod?: string };
      loggedIn = Boolean(parsed.loggedIn);
      authDetails = loggedIn
        ? `logged in (${parsed.authMethod || "oauth"})`
        : "not logged in";
    } catch {
      loggedIn = authRes.exitCode === 0 && !/false|not logged/i.test(authText);
    }
    results.push({
      name: "claude",
      role: "Reviewer (Claude)",
      installed: true,
      binaryPath: claudeBin,
      version,
      authenticated: loggedIn,
      authDetails,
      hint: loggedIn ? undefined : "Run: claude auth login",
    });
  } else {
    results.push({
      name: "claude",
      role: "Reviewer (Claude)",
      installed: false,
      authenticated: false,
      authDetails: "not installed",
      hint: "Install Claude Code CLI and run: claude auth login",
    });
  }

  // 5. Grok Build CLI
  const grokBin = await resolveBinary("grok");
  if (grokBin) {
    const version = await getVersionLine(grokBin);
    const statusRes = await runProc(grokBin, ["status"], { timeoutMs: 8000 });
    const statusText = (statusRes.stdout || statusRes.stderr).trim();
    const loggedIn = statusRes.exitCode === 0 && /logged in/i.test(statusText);
    results.push({
      name: "grok",
      role: "Implementer (Grok Build)",
      installed: true,
      binaryPath: grokBin,
      version,
      authenticated: loggedIn,
      authDetails: statusText || (loggedIn ? "logged in" : "not logged in"),
      hint: loggedIn ? undefined : "Run: grok login",
    });
  } else {
    results.push({
      name: "grok",
      role: "Implementer (Grok Build)",
      installed: false,
      authenticated: false,
      authDetails: "not installed",
      hint: "Install & sign in: curl -fsSL https://grok.com/product/build/install.sh | bash && grok login",
    });
  }

  // 6. Cursor Agent CLI
  const cursorAgentBin = await resolveBinary("cursor-agent");
  if (cursorAgentBin) {
    const version = await getVersionLine(cursorAgentBin);
    const statusRes = await runProc(cursorAgentBin, ["status"], { timeoutMs: 8000 });
    const statusText = (statusRes.stdout || statusRes.stderr).trim();
    const loggedIn = statusRes.exitCode === 0 && /logged in/i.test(statusText);
    results.push({
      name: "cursor-agent",
      role: "Implementer (Cursor / Grok Build Agent)",
      installed: true,
      binaryPath: cursorAgentBin,
      version,
      authenticated: loggedIn,
      authDetails: statusText || (loggedIn ? "logged in" : "not logged in"),
      hint: loggedIn ? undefined : "Run: cursor-agent login",
    });
  } else {
    results.push({
      name: "cursor-agent",
      role: "Implementer (Cursor / Grok Build Agent)",
      installed: false,
      authenticated: false,
      authDetails: "not installed",
      hint: "Install & sign in: curl -sS https://cursor.com/install | bash && cursor-agent login",
    });
  }

  return results;
}

export function formatDoctorReport(checks: DoctorCheckResult[]): string {
  const lines: string[] = ["agent-loop environment check", "=".repeat(32)];

  for (const c of checks) {
    const badge = !c.installed
      ? "[MISSING]"
      : c.authenticated === false
        ? "[AUTH]"
        : "[OK]";
    const meta = c.installed
      ? `${c.version ?? ""} (${c.binaryPath}) — ${c.authDetails}`
      : c.authDetails;
    lines.push(`${badge.padEnd(9)} ${c.name.padEnd(13)} ${c.role.padEnd(34)} ${meta}`);
    if (c.hint) {
      lines.push(`          -> ${c.hint}`);
    }
  }

  return lines.join("\n");
}
