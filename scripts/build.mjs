import fs from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(rootDir, "src");
const distDir = path.join(rootDir, "dist");

function rewriteRelativeTsImports(code) {
  return code
    .replace(
      /(from\s+["'])(\.\.?\/[^"']+)\.ts(["'])/g,
      "$1$2.js$3",
    )
    .replace(
      /(import\s*\(\s*["'])(\.\.?\/[^"']+)\.ts(["']\s*\))/g,
      "$1$2.js$3",
    )
    .replace(
      /(import\s+["'])(\.\.?\/[^"']+)\.ts(["'])/g,
      "$1$2.js$3",
    );
}

async function compileDir(fromDir, toDir) {
  await fs.mkdir(toDir, { recursive: true });
  const entries = await fs.readdir(fromDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(fromDir, entry.name);
    if (entry.isDirectory()) {
      await compileDir(srcPath, path.join(toDir, entry.name));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".ts")) {
      continue;
    }
    const tsCode = await fs.readFile(srcPath, "utf8");
    const stripped = stripTypeScriptTypes(tsCode, { mode: "strip" });
    const jsCode = rewriteRelativeTsImports(stripped);
    const outPath = path.join(toDir, entry.name.replace(/\.ts$/, ".js"));
    await fs.writeFile(outPath, jsCode, "utf8");
  }
}

await fs.rm(distDir, { recursive: true, force: true });
await compileDir(srcDir, distDir);
