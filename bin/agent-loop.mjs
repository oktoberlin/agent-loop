#!/usr/bin/env node
import { main } from "../dist/cli.js";

try {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`agent-loop error: ${message}\n`);
  process.exitCode = 1;
}
